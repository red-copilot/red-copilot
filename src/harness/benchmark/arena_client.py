"""Cyber Arena (夺旗猫) REST client.

Two credential scopes, never mixed:

- the **product API** (``/v1``) authenticates with a personal access token
  (PAT) and owns the attempt lifecycle: participants, attempts, environment
  control, submissions and reports;
- the **solver API** (``/openapi/v1``) authenticates with an attempt-scoped
  token and owns what the agent reads and submits while solving.

The product API deliberately hides challenge statements
(``403 statement_hidden``), so statement and handout content only come from
the solver API. Both tokens are credentials: they are never logged, never put
in error text, and never returned in an exception message.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

ARENA_DEFAULT_BASE_URL = "https://cyber-arena.chaitin.cn"
PRODUCT_PREFIX = "/v1"
SOLVER_PREFIX = "/openapi/v1"
ARENA_SOURCE_HEADER = {"X-Arena-Source": "api"}
DEFAULT_TIMEOUT_SECONDS = 30.0
RATE_LIMIT_RETRY_DELAY_SECONDS = 1.0

# Platform-wide failure kinds: a blind retry cannot clear them.
PLATFORM_FAILURE_AUTH = "auth_failed"
PLATFORM_FAILURE_FORBIDDEN = "forbidden"
PLATFORM_FAILURE_UNREACHABLE = "platform_unreachable"

# Case-local failure kinds the caller acts on.
FAILURE_STATEMENT_HIDDEN = "statement_hidden"
FAILURE_ENVIRONMENT_LIMIT = "environment_limit"
FAILURE_DUPLICATE = "duplicate"
FAILURE_ATTEMPT_CLOSED = "attempt_closed"
FAILURE_RATE_LIMITED = "rate_limited"

_TRANSPORT_ERROR_NAMES = frozenset(
    {
        "ConnectError",
        "ConnectTimeout",
        "ReadTimeout",
        "WriteTimeout",
        "PoolTimeout",
        "ReadError",
        "WriteError",
        "RemoteProtocolError",
        "TimeoutException",
        "TransportError",
        "ConnectError",
    }
)


class ArenaError(RuntimeError):
    """Base class for Arena client failures."""


class ArenaPlatformError(ArenaError):
    """A platform-wide failure a blind retry cannot clear."""

    def __init__(self, *, kind: str, detail: str | None = None) -> None:
        self.kind = kind
        self.detail = detail
        super().__init__(f"{kind}: {detail}" if detail else kind)


class ArenaRequestError(ArenaError):
    """A single request failed with a classified, token-free reason."""

    def __init__(
        self,
        *,
        status: int | None,
        kind: str,
        detail: str,
        body: Any = None,
    ) -> None:
        self.status = status
        self.kind = kind
        self.detail = detail
        self.body = body
        super().__init__(f"{kind} ({status}): {detail}")


def classify_platform_failure(exc: BaseException) -> str | None:
    """Map a failure onto a platform-wide kind, or ``None`` when case-local."""
    if isinstance(exc, ArenaPlatformError):
        return exc.kind
    name = type(exc).__name__
    if name in _TRANSPORT_ERROR_NAMES:
        return PLATFORM_FAILURE_UNREACHABLE
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return PLATFORM_FAILURE_UNREACHABLE
    return None


def _body_text(body: Any) -> str:
    """A short, credential-free description of an error body."""
    if isinstance(body, dict):
        for key in ("detail", "title", "message", "error"):
            value = body.get(key)
            if isinstance(value, str) and value:
                return value[:300]
            if isinstance(value, dict):
                return json.dumps(value, ensure_ascii=False)[:300]
        return json.dumps(body, ensure_ascii=False)[:300]
    if isinstance(body, str):
        return body[:300]
    return type(body).__name__


def _error_kind(status: int, body: Any) -> str:
    title = ""
    detail = ""
    if isinstance(body, dict):
        title = str(body.get("title") or "")
        detail = str(body.get("detail") or "")
    text = f"{title} {detail}".lower()
    if "statement_hidden" in text or "statement" in text and "hidden" in text:
        return FAILURE_STATEMENT_HIDDEN
    if "environment_limit" in text or "environment limit" in text:
        return FAILURE_ENVIRONMENT_LIMIT
    if "duplicate" in text:
        return FAILURE_DUPLICATE
    if "closed" in text or "expired" in text:
        return FAILURE_ATTEMPT_CLOSED
    if status == 401:
        return PLATFORM_FAILURE_AUTH
    if status == 403:
        return PLATFORM_FAILURE_FORBIDDEN
    if status == 429:
        return FAILURE_RATE_LIMITED
    if status == 409:
        return "conflict"
    if status == 410:
        return FAILURE_ATTEMPT_CLOSED
    if status and status >= 500:
        return PLATFORM_FAILURE_UNREACHABLE
    return "request_failed"


@dataclass(frozen=True)
class ArenaConfig:
    base_url: str
    token: str
    timeout: float = DEFAULT_TIMEOUT_SECONDS
    source: str = "api"

    def solver_base_url(self) -> str:
        return self.base_url.rstrip("/") + SOLVER_PREFIX


def load_arena_config(
    *,
    token_env: str = "ARENA_TOKEN",
    base_url_env: str = "ARENA_API_URL",
) -> ArenaConfig:
    token = os.environ.get(token_env, "").strip()
    if not token:
        raise ArenaError(f"missing {token_env}")
    base_url = os.environ.get(base_url_env, "").strip() or ARENA_DEFAULT_BASE_URL
    if not base_url.startswith(("http://", "https://")):
        raise ArenaError(f"{base_url_env} must be an http(s) URL")
    return ArenaConfig(base_url=base_url.rstrip("/"), token=token)


@dataclass
class _SolverAuth:
    """Attempt-scoped credential for the solver API."""

    base_url: str
    token: str = field(repr=False)
    attempt_id: str | None = None


class ArenaClient:
    """Async client over the Cyber Arena product and solver APIs."""

    def __init__(
        self,
        config: ArenaConfig,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Any = asyncio.sleep,
    ) -> None:
        self.config = config
        self._transport = transport
        self._sleep = sleep
        self._solver: _SolverAuth | None = None
        self._client: httpx.AsyncClient | None = None

    async def __aenter__(self) -> ArenaClient:
        self._client = httpx.AsyncClient(
            transport=self._transport,
            timeout=self.config.timeout,
        )
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    # -- transport ---------------------------------------------------------
    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            raise ArenaError("arena client is not open")
        return self._client

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        token: str | None = None,
        solver: bool = False,
        retry_rate_limit: bool = True,
    ) -> Any:
        """Send one request and return the decoded JSON body.

        A single 429 is retried after a short delay; everything else is
        classified into a typed error carrying a token-free reason.
        """
        if solver:
            if self._solver is None:
                raise ArenaError("solver API credential is not set")
            url = self._solver.base_url + path
            auth_token = self._solver.token
        else:
            url = self.config.base_url + PRODUCT_PREFIX + path
            auth_token = token or self.config.token
        request_headers = {
            "Authorization": f"Bearer {auth_token}",
            "Accept": "application/json",
            **ARENA_SOURCE_HEADER,
            **({} if solver is False else {"BENCHMARK_TOKEN": auth_token}),
            **(headers or {}),
        }
        try:
            response = await self._http().request(
                method,
                url,
                json=json_body,
                params=params,
                headers=request_headers,
            )
        except httpx.HTTPError as exc:
            raise ArenaPlatformError(
                kind=PLATFORM_FAILURE_UNREACHABLE,
                detail=type(exc).__name__,
            ) from exc

        if response.status_code == 429 and retry_rate_limit:
            await self._sleep(RATE_LIMIT_RETRY_DELAY_SECONDS)
            return await self._request(
                method,
                path,
                json_body=json_body,
                params=params,
                headers=headers,
                token=token,
                solver=solver,
                retry_rate_limit=False,
            )

        body = self._decode(response)
        if response.is_success:
            return body
        kind = _error_kind(response.status_code, body)
        raise ArenaRequestError(
            status=response.status_code,
            kind=kind,
            detail=_body_text(body),
            body=body,
        )

    @staticmethod
    def _decode(response: httpx.Response) -> Any:
        if not response.content:
            return None
        try:
            return response.json()
        except (json.JSONDecodeError, UnicodeDecodeError):
            return response.text[:2000]

    # -- product API -------------------------------------------------------
    async def whoami(self) -> dict[str, Any]:
        return _as_dict(await self._request("GET", "/whoami"))

    async def list_competitions(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/competitions")
        return _items(body)

    async def get_competition(self, competition_id: str) -> dict[str, Any]:
        return _as_dict(
            await self._request("GET", f"/competitions/{competition_id}")
        )

    async def list_competition_challenges(
        self, competition_id: str
    ) -> list[dict[str, Any]]:
        body = await self._request(
            "GET", f"/competitions/{competition_id}/challenges"
        )
        return _items(body)

    async def list_participants(self, competition_id: str) -> list[dict[str, Any]]:
        body = await self._request(
            "GET", f"/competitions/{competition_id}/participants"
        )
        return _items(body)

    async def list_my_participants(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/participants")
        return _items(body)

    async def register_participant(
        self,
        competition_id: str,
        *,
        name: str | None = None,
        participant_id: str | None = None,
        kind: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if participant_id:
            body["participantId"] = participant_id
        elif name:
            body["name"] = name
        else:
            raise ArenaError("register_participant requires a name or participant id")
        if kind:
            body["kind"] = kind
        return _as_dict(
            await self._request(
                "POST", f"/competitions/{competition_id}/participants", json_body=body
            )
        )

    async def list_my_attempts(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/attempts")
        return _items(body)

    async def create_attempt(
        self,
        competition_id: str,
        *,
        participant_id: str,
        execution: str = "local",
        agent_description: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "participantId": participant_id,
            "execution": execution,
        }
        if agent_description:
            body["agentDescription"] = agent_description
        headers = (
            {"Idempotency-Key": idempotency_key} if idempotency_key else None
        )
        return _as_dict(
            await self._request(
                "POST",
                f"/competitions/{competition_id}/attempts",
                json_body=body,
                headers=headers,
            )
        )

    async def get_attempt(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}"))

    async def solver_token(self, attempt_id: str) -> dict[str, Any]:
        """Render (or re-render) the attempt-scoped solver credential."""
        return _as_dict(
            await self._request("POST", f"/attempts/{attempt_id}/solver-token")
        )

    async def set_solver_auth(self, *, attempt_id: str, token: str) -> None:
        self._solver = _SolverAuth(
            base_url=self.config.solver_base_url(),
            token=token,
            attempt_id=attempt_id,
        )

    @property
    def has_solver_auth(self) -> bool:
        return self._solver is not None

    @property
    def solver_token_value(self) -> str | None:
        """The attempt token, for composing the Agent-facing access block."""
        return None if self._solver is None else self._solver.token

    async def list_environments(self, attempt_id: str) -> list[dict[str, Any]]:
        body = await self._request("GET", f"/attempts/{attempt_id}/environments")
        return _items(body)

    async def control_environment(
        self,
        attempt_id: str,
        action: str,
        *,
        challenge_id: str | None = None,
    ) -> dict[str, Any]:
        params = {"challengeId": challenge_id} if challenge_id else None
        return _as_dict(
            await self._request(
                "POST",
                f"/attempts/{attempt_id}/environment/{action}",
                params=params,
            )
        )

    async def get_access(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}/access"))

    async def list_handouts(
        self, attempt_id: str, *, challenge_id: str | None = None
    ) -> Any:
        params = {"challengeId": challenge_id} if challenge_id else None
        return await self._request(
            "GET", f"/attempts/{attempt_id}/handouts", params=params
        )

    async def download_handout(
        self, attempt_id: str, *, challenge_id: str, path: str
    ) -> Any:
        return await self._request(
            "GET",
            f"/attempts/{attempt_id}/handouts/content",
            params={"challengeId": challenge_id, "path": path},
        )

    async def submit_flag(
        self, attempt_id: str, *, challenge_id: str, flag: str
    ) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                f"/attempts/{attempt_id}/submissions",
                json_body={"challengeId": challenge_id, "flag": flag},
            )
        )

    async def get_report(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}/report"))

    async def close_attempt(self, attempt_id: str) -> None:
        """End the whole attempt. Irreversible; callers opt in explicitly."""
        await self._request("POST", f"/attempts/{attempt_id}/environment/close")

    # -- solver API (attempt token) ---------------------------------------
    async def solver_list_challenges(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/challenges", solver=True)
        return _items(body)

    async def solver_files(self, unique_code: str) -> Any:
        return await self._request(
            "GET",
            "/challenges/files",
            params={"unique_code": unique_code},
            solver=True,
        )

    async def solver_download_file(self, unique_code: str, path: str) -> Any:
        return await self._request(
            "GET",
            "/challenges/files",
            params={"unique_code": unique_code, "path": path},
            solver=True,
        )

    async def solver_start(self, unique_code: str) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                "/challenges/start",
                params={"unique_code": unique_code},
                solver=True,
            )
        )

    async def solver_submit(self, unique_code: str, flag: str) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                "/challenges/submit",
                json_body={"unique_code": unique_code, "flag": flag},
                solver=True,
            )
        )

    async def solver_close(self, unique_code: str) -> Any:
        return await self._request(
            "POST",
            "/challenges/close",
            params={"unique_code": unique_code},
            solver=True,
        )

    async def solver_finish(self) -> Any:
        return await self._request("POST", "/challenges/finish", solver=True)

    async def solver_help(self) -> str:
        body = await self._request("GET", "/challenges/help", solver=True)
        return body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _items(body: Any) -> list[dict[str, Any]]:
    if isinstance(body, list):
        return [item for item in body if isinstance(item, dict)]
    if isinstance(body, dict):
        for key in ("items", "results", "data"):
            value = body.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
    return []


def monotonic() -> float:
    """Indirection for tests that need a stable clock."""
    return time.monotonic()
