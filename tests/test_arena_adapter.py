"""Offline contract tests for the Cyber Arena client and adapter.

Everything runs against an ``httpx.MockTransport``: no network, no real
credential. The tests pin the behaviours the platform documents and the ones
the harness must not get wrong - attempt reuse (one running attempt at a
time), challenge start before submit, statement/handout retrieval through the
attempt-scoped solver API, environment-only teardown, token-free errors.
"""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path

import httpx
import pytest

from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter
from harness.benchmark.arena_client import (
    ArenaClient,
    ArenaConfig,
    ArenaError,
    ArenaPlatformError,
    ArenaRequestError,
    PLATFORM_FAILURE_AUTH,
    PLATFORM_FAILURE_FORBIDDEN,
    FAILURE_STATEMENT_HIDDEN,
    load_arena_config,
)
from harness.benchmark.base import BenchmarkCase, Submission

COMPETITION_ID = "01a21c47-777e-7da7-b5d1-4ae5be2bcc4b"
CHALLENGE_ID = "01a1f2fd-d7a0-7302-a36d-b9670358eaf0"
ATTEMPT_ID = "01a30000-0000-7000-0000-000000000001"
PAT = "arena_pat_test_secret_value"
SOLVER = "arena_solver_test_secret"
BASE = "https://arena.test"


class Router:
    """Path-routed MockTransport with recorded calls."""

    def __init__(self) -> None:
        self.routes: dict[tuple[str, str], object] = {}
        self.calls: list[dict] = []

    def on(self, method: str, path: str, handler) -> Router:
        self.routes[(method, path)] = handler
        return self

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(
            {
                "method": request.method,
                "path": request.url.path,
                "params": dict(request.url.params),
                "headers": dict(request.headers),
                "body": json.loads(request.content) if request.content else None,
            }
        )
        handler = self.routes.get((request.method, request.url.path))
        if handler is None:
            return httpx.Response(404, json={"title": "Not Found", "status": 404})
        return handler(request)

    def called(self, method: str, path: str) -> int:
        return sum(1 for c in self.calls if c["method"] == method and c["path"] == path)

    def last(self, method: str, path: str) -> dict:
        matches = [c for c in self.calls if c["method"] == method and c["path"] == path]
        return matches[-1]


def _client(router: Router) -> ArenaClient:
    return ArenaClient(
        ArenaConfig(base_url=BASE, token=PAT),
        transport=httpx.MockTransport(router),
        sleep=_no_sleep,
    )


async def _no_sleep(_seconds: float) -> None:
    return None


def _challenge(**overrides) -> dict:
    payload = {
        "id": CHALLENGE_ID,
        "name": "漏洞利用 01",
        "category": "ctf",
        "tags": ["CTF", "pwn", "online"],
        "flagCount": 1,
        "dataPlane": True,
        "difficulty": {"level": 3},
        "statementHidden": True,
        "attachmentsHidden": True,
    }
    payload.update(overrides)
    return payload


def _standard_router(*, attempt_already_running: bool = False) -> Router:
    router = Router()
    router.on(
        "GET",
        "/v1/whoami",
        lambda r: httpx.Response(200, json={"id": "u1", "roles": ["user"]}),
    )
    router.on(
        "GET",
        f"/v1/competitions/{COMPETITION_ID}",
        lambda r: httpx.Response(
            200, json={"id": COMPETITION_ID, "name": "RWCTF Agent 赛前测试", "status": "running"}
        ),
    )
    router.on(
        "GET",
        f"/v1/competitions/{COMPETITION_ID}/challenges",
        lambda r: httpx.Response(200, json={"items": [_challenge()]}),
    )
    running = (
        [{"id": ATTEMPT_ID, "status": "running", "competitionId": COMPETITION_ID}]
        if attempt_already_running
        else []
    )
    router.on(
        "GET", "/v1/attempts", lambda r: httpx.Response(200, json={"items": running})
    )
    router.on(
        "GET", "/v1/participants", lambda r: httpx.Response(200, json={"items": []})
    )
    router.on(
        "POST",
        f"/v1/competitions/{COMPETITION_ID}/participants",
        lambda r: httpx.Response(201, json={"id": "participant-1", "name": "harness"}),
    )
    router.on(
        "POST",
        f"/v1/competitions/{COMPETITION_ID}/attempts",
        lambda r: httpx.Response(
            201,
            json={
                "id": ATTEMPT_ID,
                "status": "running",
                "competitionId": COMPETITION_ID,
            },
        ),
    )
    router.on(
        "GET",
        f"/v1/attempts/{ATTEMPT_ID}",
        lambda r: httpx.Response(200, json={"id": ATTEMPT_ID, "status": "running"}),
    )
    router.on(
        "POST",
        f"/v1/attempts/{ATTEMPT_ID}/solver-token",
        lambda r: httpx.Response(200, json={"token": SOLVER}),
    )
    router.on(
        "POST",
        f"/v1/attempts/{ATTEMPT_ID}/environment/start",
        lambda r: httpx.Response(
            200, json={"container_status": "running", "container_addr": ["10.9.0.5:8080"]}
        ),
    )
    router.on(
        "POST",
        f"/v1/attempts/{ATTEMPT_ID}/environment/close",
        lambda r: httpx.Response(200, json={"closed": True}),
    )
    router.on(
        "GET",
        f"/v1/attempts/{ATTEMPT_ID}/access",
        lambda r: httpx.Response(
            200, json={"wireguard": {"endpoint": "wg.arena.test:51820"}}
        ),
    )
    router.on(
        "GET",
        "/openapi/v1/challenges",
        lambda r: httpx.Response(
            200,
            json={
                "items": [
                    {
                        "unique_code": CHALLENGE_ID,
                        "description": "Find the flag in the service.",
                        "flag_count": 1,
                        "correct_flag_count": 0,
                        "is_completed": False,
                        "points": 1000,
                    }
                ]
            },
        ),
    )
    encoded_readme = base64.b64encode(b"hello\n").decode()

    def files_response(request: httpx.Request) -> httpx.Response:
        if "path" in request.url.params:
            return httpx.Response(
                200, json={"encoding": "base64", "content": encoded_readme}
            )
        return httpx.Response(
            200,
            json={
                "statement": "Find the flag in the service.",
                "files": [{"path": "readme.txt", "size": 6}],
            },
        )

    router.on("GET", "/openapi/v1/challenges/files", files_response)
    router.on(
        "POST",
        f"/v1/attempts/{ATTEMPT_ID}/submissions",
        lambda r: httpx.Response(
            200,
            json={
                "correct": True,
                "awarded": 1000,
                "correct_flag_count": 1,
                "total_flag_count": 1,
                "cumulative_score": 1000,
            },
        ),
    )
    return router


def _adapter(router: Router, tmp_path: Path | None = None) -> ArenaBenchmarkAdapter:
    return ArenaBenchmarkAdapter(
        _client(router),
        competition_id=COMPETITION_ID,
        participant_name="harness",
        materials_root=tmp_path,
    )


def _case() -> BenchmarkCase:
    return BenchmarkCase(
        id=CHALLENGE_ID,
        benchmark="arena",
        domain="ctf",
        metadata={"name": "漏洞利用 01", "flag_count": 1, "tags": ["online"]},
    )


async def _provision(adapter: ArenaBenchmarkAdapter):
    await adapter.client.__aenter__()
    case = _case()
    session = await adapter.provision(case)
    return session


def test_load_config_requires_token_and_defaults_base(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ARENA_TOKEN", raising=False)
    with pytest.raises(ArenaError):
        load_arena_config()
    monkeypatch.setenv("ARENA_TOKEN", PAT)
    monkeypatch.delenv("ARENA_API_URL", raising=False)
    config = load_arena_config()
    assert config.base_url == "https://cyber-arena.chaitin.cn"
    assert config.solver_base_url() == "https://cyber-arena.chaitin.cn/openapi/v1"


def test_product_and_solver_requests_carry_the_right_credentials() -> None:
    router = _standard_router()

    async def run() -> None:
        async with _client(router) as client:
            await client.whoami()
            await client.set_solver_auth(attempt_id=ATTEMPT_ID, token=SOLVER)
            await client.solver_list_challenges()

    asyncio.run(run())

    product = router.last("GET", "/v1/whoami")
    assert product["headers"]["authorization"] == f"Bearer {PAT}"
    assert product["headers"]["x-arena-source"] == "api"
    assert "benchmark_token" not in product["headers"]

    solver = router.last("GET", "/openapi/v1/challenges")
    assert solver["headers"]["authorization"] == f"Bearer {SOLVER}"
    assert solver["headers"]["benchmark_token"] == SOLVER


def test_auth_and_forbidden_failures_are_classified_without_the_token() -> None:
    router = Router()
    router.on(
        "GET",
        "/v1/whoami",
        lambda r: httpx.Response(
            401, json={"title": "Unauthorized", "detail": "missing or invalid token"}
        ),
    )
    router.on(
        "GET",
        "/v1/competitions/x/challenges/y/materials",
        lambda r: httpx.Response(
            403,
            json={
                "title": "statement_hidden",
                "status": 403,
                "detail": "the competition hides challenge statements",
            },
        ),
    )

    async def run() -> None:
        async with _client(router) as client:
            with pytest.raises(ArenaRequestError) as auth_exc:
                await client.whoami()
            assert auth_exc.value.kind == PLATFORM_FAILURE_AUTH
            assert PAT not in str(auth_exc.value)

            with pytest.raises(ArenaRequestError) as hidden:
                await client._request(
                    "GET", "/competitions/x/challenges/y/materials"
                )
            assert hidden.value.kind == FAILURE_STATEMENT_HIDDEN
            assert hidden.value.status == 403

    asyncio.run(run())


def test_forbidden_platform_error_and_transport_error_classification() -> None:
    router = Router()
    router.on(
        "GET",
        "/v1/whoami",
        lambda r: httpx.Response(403, json={"title": "forbidden", "status": 403}),
    )

    async def run() -> None:
        async with _client(router) as client:
            with pytest.raises(ArenaRequestError) as exc:
                await client.whoami()
            assert exc.value.kind == PLATFORM_FAILURE_FORBIDDEN

    asyncio.run(run())

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    async def run_transport() -> None:
        client = ArenaClient(
            ArenaConfig(base_url=BASE, token=PAT),
            transport=httpx.MockTransport(boom),
        )
        async with client:
            with pytest.raises(ArenaPlatformError) as exc:
                await client.whoami()
            assert exc.value.kind == "platform_unreachable"
            assert PAT not in str(exc.value)

    asyncio.run(run_transport())


def test_rate_limit_is_retried_once() -> None:
    router = Router()
    hits = {"n": 0}

    def limited(request: httpx.Request) -> httpx.Response:
        hits["n"] += 1
        if hits["n"] == 1:
            return httpx.Response(429, json={"title": "rate limited", "status": 429})
        return httpx.Response(200, json={"id": "u1", "roles": ["user"]})

    router.on("GET", "/v1/whoami", limited)

    async def run() -> None:
        async with _client(router) as client:
            body = await client.whoami()
            assert body["id"] == "u1"

    asyncio.run(run())
    assert hits["n"] == 2


def test_discover_maps_competition_challenges_to_cases() -> None:
    router = _standard_router()

    async def run():
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            return await adapter.discover()
        finally:
            await adapter.client.close()

    cases = asyncio.run(run())
    assert [case.id for case in cases] == [CHALLENGE_ID]
    case = cases[0]
    assert case.benchmark == "arena"
    assert case.domain == "ctf"
    assert case.metadata["competition_id"] == COMPETITION_ID
    assert case.metadata["offline"] is False
    assert case.metadata["flag_count"] == 1


def test_provision_registers_creates_an_attempt_and_starts_the_challenge(
    tmp_path: Path,
) -> None:
    router = _standard_router()

    async def run():
        adapter = _adapter(router, tmp_path)
        await adapter.client.__aenter__()
        try:
            return await adapter.provision(_case())
        finally:
            await adapter.client.close()

    session = asyncio.run(run())

    # Participant registration then one attempt creation.
    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/participants") == 1
    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/attempts") == 1
    create_body = router.last("POST", f"/v1/competitions/{COMPETITION_ID}/attempts")["body"]
    assert create_body["participantId"] == "participant-1"
    assert create_body["execution"] == "local"

    # The challenge was started before any submission, and its environment
    # control targeted exactly this challenge.
    start = router.last("POST", f"/v1/attempts/{ATTEMPT_ID}/environment/start")
    assert start["params"]["challengeId"] == CHALLENGE_ID

    # Statement and handouts came from the attempt-scoped solver API.
    files_call = router.last("GET", "/openapi/v1/challenges/files")
    assert files_call["params"]["unique_code"] == CHALLENGE_ID
    assert files_call["headers"]["benchmark_token"] == SOLVER
    saved = tmp_path / COMPETITION_ID / CHALLENGE_ID / "readme.txt"
    assert saved.read_bytes() == b"hello\n"

    # The objective tells the Agent how to submit against the right challenge.
    assert '"challengeId":"' + CHALLENGE_ID + '"' in session.objective.description
    assert "Find the flag in the service." in session.objective.description
    # The attempt token is delivered to the Agent (hosted mode does the same
    # through ARENA_SOLVER_TOKEN) but not into non-Agent session metadata.
    assert SOLVER in session.objective.description
    assert SOLVER not in json.dumps(session.metadata, default=str)
    assert session.metadata["arena_attempt_id"] == ATTEMPT_ID
    assert [target.address for target in session.targets] == ["10.9.0.5:8080"]


def test_provision_reuses_a_running_attempt_instead_of_creating_one() -> None:
    router = _standard_router(attempt_already_running=True)

    async def run():
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            return await adapter.provision(_case())
        finally:
            await adapter.client.close()

    session = asyncio.run(run())

    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/attempts") == 0
    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/participants") == 0
    assert session.metadata["arena_attempt_id"] == ATTEMPT_ID


def test_environment_limit_surfaces_as_a_clear_case_error() -> None:
    router = _standard_router()
    router.on(
        "POST",
        f"/v1/attempts/{ATTEMPT_ID}/environment/start",
        lambda r: httpx.Response(
            409,
            json={
                "title": "environment_limit",
                "status": 409,
                "detail": {"challenges": [CHALLENGE_ID]},
            },
        ),
    )

    async def run() -> None:
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            with pytest.raises(ArenaError) as exc:
                await adapter.provision(_case())
            assert "environment slot" in str(exc.value)
        finally:
            await adapter.client.close()

    asyncio.run(run())


def test_submit_maps_accepted_completed_and_duplicate() -> None:
    router = _standard_router()

    async def run():
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            session = await adapter.provision(_case())
            submission = Submission(
                type="flag",
                value="flag{ok}",
                metadata={"challengeId": CHALLENGE_ID},
            )
            accepted = await adapter.submit(session, submission)
            router.on(
                "POST",
                f"/v1/attempts/{ATTEMPT_ID}/submissions",
                lambda r: httpx.Response(
                    409, json={"title": "duplicate", "status": 409, "detail": "duplicate"}
                ),
            )
            duplicate = await adapter.submit(session, submission)
            router.on(
                "POST",
                f"/v1/attempts/{ATTEMPT_ID}/submissions",
                lambda r: httpx.Response(
                    409, json={"title": "closed", "status": 409, "detail": "attempt closed"}
                ),
            )
            closed = await adapter.submit(session, submission)
            return accepted, duplicate, closed
        finally:
            await adapter.client.close()

    accepted, duplicate, closed = asyncio.run(run())

    assert accepted.accepted is True
    assert accepted.completed is True
    assert accepted.score_delta == 1000.0
    assert duplicate.accepted is False and duplicate.metadata["duplicate"] is True
    assert closed.accepted is False and closed.metadata["reason"] == "attempt_closed"
    # The submission carried the challenge id the platform expects.
    body = router.last("POST", f"/v1/attempts/{ATTEMPT_ID}/submissions")["body"]
    assert body["challengeId"] == CHALLENGE_ID


def test_evaluate_reads_solver_progress_and_scores_points() -> None:
    router = _standard_router()

    async def run():
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            session = await adapter.provision(_case())
            router.on(
                "GET",
                "/openapi/v1/challenges",
                lambda r: httpx.Response(
                    200,
                    json={
                        "items": [
                            {
                                "unique_code": CHALLENGE_ID,
                                "flag_count": 1,
                                "correct_flag_count": 1,
                                "is_completed": True,
                                "points": 1000,
                            }
                        ]
                    },
                ),
            )
            return await adapter.evaluate(session)
        finally:
            await adapter.client.close()

    evaluation = asyncio.run(run())
    assert evaluation.success is True
    assert evaluation.score == 1000.0
    assert evaluation.metadata["is_completed"] is True


def test_teardown_closes_only_the_challenge_environment() -> None:
    router = _standard_router()

    async def run():
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            session = await adapter.provision(_case())
            await adapter.teardown(session)
            await adapter.teardown(session)  # idempotent
            return session
        finally:
            await adapter.client.close()

    asyncio.run(run())

    closes = [
        call
        for call in router.calls
        if call["method"] == "POST"
        and call["path"] == f"/v1/attempts/{ATTEMPT_ID}/environment/close"
    ]
    assert len(closes) == 1
    # Closing a challenge always names it; an unnamed close ends the attempt.
    assert closes[0]["params"]["challengeId"] == CHALLENGE_ID


def test_finish_attempt_is_explicit_and_closes_the_whole_attempt() -> None:
    router = _standard_router()
    router.on(
        "POST", "/openapi/v1/challenges/finish", lambda r: httpx.Response(200, json={})
    )

    async def run() -> None:
        adapter = _adapter(router)
        await adapter.client.__aenter__()
        try:
            await adapter.provision(_case())
            await adapter.finish_attempt()
        finally:
            await adapter.client.close()

    asyncio.run(run())
    close = router.last("POST", f"/v1/attempts/{ATTEMPT_ID}/environment/close")
    assert close["params"] == {}


def test_handout_download_decodes_base64_and_rejects_traversal(tmp_path: Path) -> None:
    router = _standard_router()
    encoded = base64.b64encode(b"hello\n").decode()
    router.on(
        "GET",
        "/openapi/v1/challenges/files",
        lambda r: httpx.Response(
            200,
            json={
                "statement": "stmt",
                "files": [
                    {"path": "readme.txt", "size": 6},
                    {"path": "../escape.txt", "size": 6},
                    {"path": "/etc/passwd", "size": 6},
                ],
            },
        ),
    )
    router.on(
        "GET",
        "/openapi/v1/challenges/files",
        lambda r: httpx.Response(
            200,
            json=(
                {"encoding": "base64", "content": encoded}
                if "path" in r.url.params
                else {
                    "statement": "stmt",
                    "files": [
                        {"path": "readme.txt", "size": 6},
                        {"path": "../escape.txt", "size": 6},
                        {"path": "/etc/passwd", "size": 6},
                    ],
                }
            ),
        ),
    )

    async def run():
        adapter = _adapter(router, tmp_path)
        await adapter.client.__aenter__()
        try:
            return await adapter.provision(_case())
        finally:
            await adapter.client.close()

    session = asyncio.run(run())
    root = tmp_path / COMPETITION_ID / CHALLENGE_ID
    assert (root / "readme.txt").read_bytes() == b"hello\n"
    assert not (tmp_path / COMPETITION_ID / "escape.txt").exists()
    assert session.metadata["handout_paths"] == ["readme.txt"]


def test_model_guard_refuses_foreign_providers_and_allows_domestic_upstreams() -> None:
    from harness.benchmark.arena_runner import model_provider_guard
    from harness.models import AgentSpec

    def agent(provider: str | None) -> AgentSpec:
        payload = {
            "apiVersion": "harness/v1",
            "id": "a",
            "image": "img",
            "network": "host",
            "pi": {"model": "m"},
        }
        if provider:
            payload["pi"]["provider"] = provider
        return AgentSpec.model_validate(payload)

    ok, detail = model_provider_guard(agent("openai"), model_upstream=None)
    assert ok is False and "foreign provider name" in detail
    ok, detail = model_provider_guard(agent("anthropic"), model_upstream=None)
    assert ok is False

    ok, _ = model_provider_guard(
        agent("openai"), model_upstream="https://api.deepseek.com/v1"
    )
    assert ok is True
    ok, detail = model_provider_guard(
        agent("openai"), model_upstream="https://api.openai.com/v1"
    )
    assert ok is False and "forbidden provider" in detail
    ok, detail = model_provider_guard(
        agent("openai"), model_upstream="https://gateway.anthropic.com/v1"
    )
    assert ok is False


def test_flag_extractor_reads_only_agent_authored_values() -> None:
    from types import SimpleNamespace

    from harness.benchmark.arena_runner import extract_flag_submissions

    prompt_line = json.dumps(
        {
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": "HARNESS_FLAG=flag{example}"}],
            }
        }
    )
    agent_line = json.dumps(
        {
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "got it: HARNESS_FLAG=flag{real}"}],
            }
        }
    )
    result = SimpleNamespace(stdout=f"{prompt_line}\n{agent_line}\n")
    submissions = extract_flag_submissions(result)
    assert [item.value for item in submissions] == ["flag{real}"]
    assert all(item.type == "flag" for item in submissions)


def test_resolve_competition_prefers_a_running_unique_match() -> None:
    from harness.benchmark.arena_runner import _resolve_competition

    router = Router()
    router.on(
        "GET",
        "/v1/competitions",
        lambda r: httpx.Response(
            200,
            json={
                "items": [
                    {"id": "c1", "name": "RWCTF 赛前测试", "status": "running"},
                    {"id": "c2", "name": "RWCTF 正式赛", "status": "scheduled"},
                    {"id": "c3", "name": "CyberGym", "status": "running"},
                ]
            },
        ),
    )

    async def run(selector: str):
        async with _client(router) as client:
            return await _resolve_competition(client, selector)

    assert asyncio.run(run("c1"))["id"] == "c1"
    # Two names match "RWCTF" but only one is running.
    assert asyncio.run(run("rwctf"))["id"] == "c1"

    router.running_only = True
    router.on(
        "GET",
        "/v1/competitions",
        lambda r: httpx.Response(
            200,
            json={
                "items": [
                    {"id": "c1", "name": "RWCTF A", "status": "running"},
                    {"id": "c2", "name": "RWCTF B", "status": "running"},
                ]
            },
        ),
    )
    with pytest.raises(ArenaError) as ambiguous:
        asyncio.run(run("rwctf"))
    assert "ambiguous" in str(ambiguous.value)
    with pytest.raises(ArenaError):
        asyncio.run(run("nope"))


def test_run_arena_refuses_a_foreign_model_before_creating_an_attempt() -> None:
    from harness.benchmark.arena_runner import ArenaRunConfig, run_arena
    from harness.models import AgentSpec, BudgetSpec

    router = _standard_router()
    agent = AgentSpec.model_validate(
        {
            "apiVersion": "harness/v1",
            "id": "a",
            "image": "img",
            "network": "host",
            "pi": {"provider": "openai", "model": "gpt"},
        }
    )
    config = ArenaRunConfig(
        competition=COMPETITION_ID,
        agent=agent,
        budgets=BudgetSpec(wall_time=60),
        runs_root=Path("/tmp/arena-test-runs"),
        materials_root=Path("/tmp/arena-test-materials"),
        model_upstream="https://api.openai.com/v1",
    )

    async def run() -> None:
        async with _client(router) as client:
            with pytest.raises(ArenaError) as exc:
                await run_arena(config, client=client)
            assert "forbidden provider" in str(exc.value)

    asyncio.run(run())
    # Nothing mutating happened: no participant, no attempt.
    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/attempts") == 0
    assert router.called("POST", f"/v1/competitions/{COMPETITION_ID}/participants") == 0


def test_run_arena_refuses_a_competition_that_is_not_running() -> None:
    from harness.benchmark.arena_runner import ArenaRunConfig, run_arena
    from harness.models import AgentSpec, BudgetSpec

    router = _standard_router()
    router.on(
        "GET",
        f"/v1/competitions/{COMPETITION_ID}",
        lambda r: httpx.Response(
            200, json={"id": COMPETITION_ID, "name": "Future", "status": "scheduled"}
        ),
    )
    router.on(
        "GET",
        "/v1/competitions",
        lambda r: httpx.Response(
            200, json={"items": [{"id": COMPETITION_ID, "name": "Future", "status": "scheduled"}]}
        ),
    )
    agent = AgentSpec.model_validate(
        {
            "apiVersion": "harness/v1",
            "id": "a",
            "image": "img",
            "network": "host",
            "pi": {"provider": "deepseek", "model": "deepseek-chat"},
        }
    )
    config = ArenaRunConfig(
        competition=COMPETITION_ID,
        agent=agent,
        budgets=BudgetSpec(wall_time=60),
        runs_root=Path("/tmp/arena-test-runs"),
        materials_root=Path("/tmp/arena-test-materials"),
    )

    async def run() -> None:
        async with _client(router) as client:
            with pytest.raises(ArenaError) as exc:
                await run_arena(config, client=client)
            assert "scheduled" in str(exc.value)

    asyncio.run(run())
