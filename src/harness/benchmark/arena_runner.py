"""Cyber Arena sweep: run the harness against one competition attempt.

The competitor's own view of the platform is the product API with a PAT; the
Agent never receives that token. It receives the attempt-scoped solver token
inside the objective (the hosted runtime receives the same scope as
``ARENA_SOLVER_TOKEN``) so it can read statements and handouts.

Only the interactive/local execution mode is implemented here. The official
Real World CTF competition admits ``hosted_agent`` only, where the platform
runs the harness; this runner is for the practice competition and for
validating the link end to end.
"""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..agent import AgentResult
from ..models import AgentSpec, BudgetSpec
from .arena_adapter import ArenaBenchmarkAdapter
from .arena_client import (
    ArenaClient,
    ArenaError,
    ArenaRequestError,
    PLATFORM_FAILURE_AUTH,
    PLATFORM_FAILURE_FORBIDDEN,
    classify_platform_failure,
)
from .base import Submission
from .core_arena import run_case_core

# Models the competition forbids by rule; the platform also blocks these
# domains in the hosted runtime, and an interactive run must not route
# around the rule either.
FORBIDDEN_MODEL_DOMAINS = (
    "openai.com",
    "anthropic.com",
    "opencode.ai",
    "models.dev",
)

_FLAG_RE = re.compile(r"HARNESS_FLAG=([^\s]+)")
_MIN_FLAG_LENGTH = 6
_MAX_FLAG_LENGTH = 512


def extract_flag_submissions(result: AgentResult) -> list[Submission]:
    """Harvest ``HARNESS_FLAG=`` candidates the Agent actually emitted.

    The primary submission path is ``$HARNESS_SUBMISSION_INBOX`` (it carries
    the challenge id); this is the compatibility fallback for a session that
    ended without using it. Only Agent-authored JSONL roles are scanned.
    """
    flags: list[str] = []
    seen: set[str] = set()
    for line in result.stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        message = event.get("message")
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        if isinstance(role, str) and role.lower() in {"user", "system", "human"}:
            continue
        content = message.get("content")
        texts: list[str] = []
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            texts.extend(
                item["text"]
                for item in content
                if isinstance(item, dict) and isinstance(item.get("text"), str)
            )
        for text in texts:
            for match in _FLAG_RE.finditer(text):
                flag = match.group(1)
                if not _MIN_FLAG_LENGTH <= len(flag) <= _MAX_FLAG_LENGTH:
                    continue
                if any(character.isspace() for character in flag):
                    continue
                if any(marker in flag for marker in ("...", "…", "<", ">")):
                    continue
                if flag not in seen:
                    seen.add(flag)
                    flags.append(flag)
    return [Submission(type="flag", value=flag) for flag in flags]


def model_provider_guard(
    agent: AgentSpec, *, model_upstream: str | None
) -> tuple[bool, str]:
    """Refuse a model route the competition's rules forbid.

    The rule is about providers, not protocol names: a domestic
    OpenAI-compatible endpoint configured through the Gateway is fine, while
    a direct foreign provider (or a Gateway pointed at one) is not.
    """
    candidate = (model_upstream or "").lower()
    if candidate:
        host = candidate.split("://", 1)[-1].split("/", 1)[0].lower()
        for domain in FORBIDDEN_MODEL_DOMAINS:
            if host == domain or host.endswith("." + domain):
                return False, f"model upstream host {host} is a forbidden provider"
        return True, f"model upstream host {host} is not on the forbidden list"
    provider = (agent.pi.provider if agent.pi else None) or ""
    if provider.lower() in {"openai", "anthropic"}:
        return (
            False,
            f"provider {provider!r} is a foreign provider name; the competition "
            "allows domestic providers only. Use the Harness Gateway with a "
            "domestic upstream (--gateway --model-upstream <domestic /v1>) or set "
            "a domestic pi.provider.",
        )
    return True, f"provider {provider or 'unset'} passes the forbidden-name check"


def _forbidden_status(status: int | None, kind: str) -> bool:
    return kind in {PLATFORM_FAILURE_AUTH, PLATFORM_FAILURE_FORBIDDEN} or status in {
        401,
        403,
    }


@dataclass
class ArenaRunConfig:
    competition: str
    agent: AgentSpec
    budgets: BudgetSpec
    runs_root: Path
    materials_root: Path
    participant_name: str | None = None
    challenge_ids: tuple[str, ...] = ()
    attempt_id: str | None = None
    max_cases: int | None = None
    seed: int = 0
    finish_attempt: bool = False
    model_upstream: str | None = None
    summary_out: Path | None = None
    agent_description: str | None = "red-harness"


@dataclass
class ArenaRunReport:
    competition_id: str = ""
    competition_name: str = ""
    attempt_id: str | None = None
    results: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, Any]] = field(default_factory=list)
    model_guard: dict[str, Any] = field(default_factory=dict)
    finished: bool = False
    platform_failure: str | None = None
    summary_written: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "schema_version": "harness/arena-sweep/v1",
            "competition_id": self.competition_id,
            "competition_name": self.competition_name,
            "attempt_id": self.attempt_id,
            "model_guard": self.model_guard,
            "finished": self.finished,
            "platform_failure": self.platform_failure,
            "results": self.results,
            "failures": self.failures,
            "finished_at": datetime.now(UTC).isoformat(),
        }


async def _resolve_competition(client: ArenaClient, selector: str) -> dict[str, Any]:
    competitions = await client.list_competitions()
    for competition in competitions:
        if str(competition.get("id")) == selector:
            return competition
    matches = [
        competition
        for competition in competitions
        if selector.lower() in str(competition.get("name", "")).lower()
    ]
    running = [item for item in matches if item.get("status") == "running"]
    if len(running) == 1:
        return running[0]
    if len(matches) == 1:
        return matches[0]
    if not matches:
        raise ArenaError(f"no competition matches {selector!r}")
    names = ", ".join(str(item.get("name")) for item in matches[:5])
    raise ArenaError(f"competition selector is ambiguous ({names}); pass the id")


async def run_arena(config: ArenaRunConfig, *, client: ArenaClient) -> ArenaRunReport:
    """Run selected challenges of one competition through the harness."""
    report = ArenaRunReport()
    # Proves the PAT before anything mutates platform state.
    await client.whoami()
    report.model_guard = _guard(config)
    if not report.model_guard.get("ok"):
        raise ArenaError(report.model_guard["detail"])

    competition = await _resolve_competition(client, config.competition)
    competition_id = str(competition.get("id"))
    report.competition_id = competition_id
    report.competition_name = str(competition.get("name", competition_id))
    if competition.get("status") != "running":
        raise ArenaError(
            f"competition {report.competition_name!r} is {competition.get('status')}; "
            "wait for it to start"
        )

    adapter = ArenaBenchmarkAdapter(
        client,
        competition_id=competition_id,
        competition_name=report.competition_name,
        participant_name=config.participant_name,
        attempt_id=config.attempt_id,
        agent_description=config.agent_description,
        materials_root=config.materials_root,
    )
    cases = await adapter.discover()
    if config.challenge_ids:
        wanted = set(config.challenge_ids)
        cases = [case for case in cases if case.id in wanted or case.metadata.get("name") in wanted]
    if config.max_cases is not None:
        cases = cases[: config.max_cases]
    if not cases:
        raise ArenaError("no challenges selected")

    case_wall_time = float(config.budgets.wall_time)
    for case in cases:
        try:
            run_id = f"{case.benchmark}_{case.id}_{uuid.uuid4().hex[:8]}"
            result = await run_case_core(
                adapter=adapter,
                case=case,
                agent=config.agent,
                budgets=config.budgets,
                seed=config.seed,
                run_dir=(config.runs_root / run_id).resolve(),
                run_id=run_id,
                submission_extractor=extract_flag_submissions,
                wall_time=case_wall_time,
            )
            result_dict = result.as_dict()
        except ArenaRequestError as exc:
            report.failures.append(
                {
                    "challenge_id": case.id,
                    "kind": exc.kind,
                    "status": exc.status,
                }
            )
            if _forbidden_status(exc.status, exc.kind):
                report.platform_failure = exc.kind
                break
            continue
        except Exception as exc:  # noqa: BLE001 - one case must not end the sweep
            report.failures.append(
                {
                    "challenge_id": case.id,
                    "kind": classify_platform_failure(exc),
                    "error_type": type(exc).__name__,
                }
            )
            continue
        report.results.append(result_dict)

    report.attempt_id = adapter.attempt_id
    if config.finish_attempt and report.attempt_id:
        try:
            await adapter.finish_attempt()
            report.finished = True
        except ArenaError as exc:
            report.failures.append(
                {"challenge_id": None, "kind": "finish_attempt", "error": str(exc)[:200]}
            )
    report.summary_written = _write_summary(config.summary_out, report)
    return report


def _guard(config: ArenaRunConfig) -> dict[str, Any]:
    ok, detail = model_provider_guard(config.agent, model_upstream=config.model_upstream)
    return {"ok": ok, "detail": detail}


def _write_summary(path: Path | None, report: ArenaRunReport) -> bool:
    if path is None:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(report.as_dict(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return True
