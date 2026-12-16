from __future__ import annotations
import asyncio
import hashlib
import json
import logging
import secrets
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NoReturn
import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from .policy import GatewayPolicy
from .secureio import open_beneath, open_regular_file
from .tool_adapter import (
    ToolAdapter,
    ToolCallRegistry,
    ToolEvidenceRef,
    ToolExecutionContext,
    execute_tool_adapter,
)
from .trace import sanitize_observability_data
from .ts_runtime import RpcClient  # noqa: E401, E402, E702

_logger = logging.getLogger(__name__)
_ENGINE = Path(__file__).resolve().with_name("gateway") / "engine.mjs"
_client = RpcClient(_ENGINE, label="gateway")  # noqa: E702


class ToolCallRequest(BaseModel):
    name: str = Field(min_length=1)
    args: dict[str, Any] = Field(default_factory=dict)
    tool_call_id: str | None = Field(default=None, min_length=1, max_length=256)  # noqa: E701, E702


@dataclass(frozen=True)
class ModelPricing:
    input_per_million_usd: float = 0.0
    output_per_million_usd: float = 0.0  # noqa: E702

    def cost(self, input_tokens: int, output_tokens: int) -> float:
        return float(
            _client.call(
                "pricing_cost",
                {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "pricing": _pricing(self),
                },
            )
        )


class GatewayEventWriter:
    def __init__(self, path: Path, *, trusted_path: Path | None = None) -> None:
        self.path, self.trusted_path = path, trusted_path
        self._lock = threading.Lock()
        path.parent.mkdir(parents=True, exist_ok=True)
        trusted_path is not None and trusted_path.parent.mkdir(parents=True, exist_ok=True)  # noqa: E702, E704

    def emit(self, event_type: str, **data: Any) -> None:
        line = json.dumps(
            {"type": event_type, "data": data}, ensure_ascii=False, separators=(",", ":")
        )
        with self._lock:
            if self.trusted_path is not None and self.trusted_path != self.path:
                with open_regular_file(self.trusted_path, "a") as trusted:
                    trusted.write(line + "\n")
                    trusted.flush()  # noqa: E701, E702
            with open_regular_file(self.path, "a") as handle:
                handle.write(line + "\n")
                handle.flush()  # noqa: E701, E702


def _pricing(pricing: ModelPricing) -> dict[str, float]:
    return {"input": pricing.input_per_million_usd, "output": pricing.output_per_million_usd}


def _emit_plan(writer: GatewayEventWriter, event: dict[str, Any]) -> None:
    writer.emit(str(event["type"]), **dict(event["data"]))


def _deny(writer: GatewayEventWriter, plan: dict[str, Any]) -> NoReturn:
    _emit_plan(writer, plan["event"])
    raise HTTPException(status_code=int(plan["status_code"]), detail=str(plan["detail"]))  # noqa: E702


def _require_path(plan: dict[str, Any]) -> tuple[Path, Path]:
    return (
        (Path(str(plan["root"])), Path(*plan["relative"]))
        if plan.get("ok")
        else (_ for _ in ()).throw(
            HTTPException(status_code=int(plan["status_code"]), detail=str(plan["detail"]))
        )
    )  # noqa: E704


def _authorize(request: Request, token: str | None) -> None:
    token is not None and not secrets.compare_digest(
        request.headers.get("authorization", "").encode(), f"Bearer {token}".encode()
    ) and (_ for _ in ()).throw(HTTPException(status_code=401, detail="invalid gateway token"))  # noqa: E704


def _resolve_read_path(raw: str, *, workspace: Path, task_dir: Path) -> tuple[Path, Path]:
    roots = [str(workspace.resolve()), str(task_dir.resolve())]
    return _require_path(_client.call("resolve_read_path", {"path": raw, "roots": roots}))  # noqa: E702, E704


def _resolve_write_path(raw: str, *, workspace: Path) -> tuple[Path, Path]:
    return _require_path(
        _client.call("resolve_write_path", {"path": raw, "workspace": str(workspace.resolve())})
    )


def _upstream_url(base: str, path: str) -> str:
    return str(_client.call("upstream_url", {"base": base, "path": path}))


def _usage_values(usage: dict[str, Any]) -> tuple[int, int, int]:
    values = _client.call("usage_values", {"usage": usage})
    return int(values[0]), int(values[1]), int(values[2])  # noqa: E702, E704


def _output_evidence_ref(output: Any) -> ToolEvidenceRef:
    digest = hashlib.sha256(
        json.dumps(output, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
            "utf-8"
        )
    ).hexdigest()
    return ToolEvidenceRef(evidence_id=f"sha256:{digest}", sha256=digest)  # noqa: E702, E704


def _emit_usage(writer, pricing, *, model, usage) -> None:
    _emit_plan(
        writer,
        _client.call("usage_event", {"model": model, "usage": usage, "pricing": _pricing(pricing)}),
    )


def _stream_usage(line: str) -> dict[str, Any] | None:
    usage = _client.call("stream_usage", {"line": line})
    return usage if isinstance(usage, dict) else None  # noqa: E702, E704


def _emit_usage_missing(writer, model, stream) -> None:
    _emit_plan(writer, _client.call("usage_missing", {"model": model, "stream": stream}))


def _emit_model_response(writer, model, status_code) -> None:
    _emit_plan(writer, _client.call("model_response", {"model": model, "status_code": status_code}))


def _elapsed(started: float) -> int:
    return int((time.monotonic() - started) * 1000)


def _tool_failure(writer, kind, tool, call_id, started, error_type=None, status_code=None):
    plan = _client.call(
        "tool_failure",
        {
            "kind": kind,
            "tool": tool,
            "call_id": call_id,
            "elapsed_ms": _elapsed(started),
            "error_type": error_type,
            "status_code": status_code,
        },
    )
    _emit_plan(writer, plan["event"])
    return plan  # noqa: E702, E704


def _fail_tool(writer, kind, tool, call_id, started, exc) -> NoReturn:
    plan = _tool_failure(writer, kind, tool, call_id, started, error_type=type(exc).__name__)
    raise HTTPException(int(plan["status_code"]), str(plan["detail"])) from exc  # noqa: E702, E704


def _upstream_error(writer, model, stage, exc, status_code=502):
    plan = _client.call(
        "upstream_error",
        {
            "model": model,
            "stage": stage,
            "error_type": type(exc).__name__,
            "status_code": status_code,
        },
    )
    _logger.warning(str(plan["log"]))
    _emit_plan(writer, plan["event"])
    return plan  # noqa: E702, E704


def _model_upstream_error(writer, model, stage, exc, status_code=502):
    response = _upstream_error(writer, model, stage, exc, status_code)["response"]
    return JSONResponse(status_code=int(response["status_code"]), content=response["content"])  # noqa: E702, E704


def _apply_stream_events(writer, plan, usage_seen):
    [_emit_plan(writer, event) for event in plan["events"]]
    return bool(plan["saw_usage"]) or usage_seen  # noqa: E702, E704


def create_gateway_app(
    *,
    event_file: Path,
    trusted_event_file: Path | None = None,
    workspace: Path,
    task_dir: Path,
    policy: GatewayPolicy | None = None,
    gateway_token: str | None = None,
    model_upstream: str | None = None,
    model_api_key: str | None = None,
    model_pricing: ModelPricing | None = None,
    http_transport: httpx.AsyncBaseTransport | None = None,
    tool_adapters: Sequence[ToolAdapter] = (),
) -> FastAPI:
    app = FastAPI(title="Red Harness Gateway", version="0.4.0")
    writer = GatewayEventWriter(event_file, trusted_path=trusted_event_file)
    call_registry = ToolCallRegistry(event_file)
    active_policy = policy or GatewayPolicy()
    pricing = model_pricing or ModelPricing()
    names = [getattr(adapter, "tool_name", None) for adapter in tool_adapters]
    _client.call(
        "validate_adapters", {"names": [name if isinstance(name, str) else None for name in names]}
    )
    adapters: dict[str, ToolAdapter] = dict(zip(names, tool_adapters, strict=True))  # noqa: E702

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/v1/tools/call")
    async def call_tool(request: Request, call: ToolCallRequest) -> dict[str, Any]:
        _authorize(request, gateway_token)
        precheck = _client.call(
            "tool_precheck",
            {
                "tool": call.name,
                "tool_call_id": call.tool_call_id,
                "policy_allowed": active_policy.allows(call.name),
                "is_adapter": call.name in adapters,
            },
        )  # noqa: E702
        if not precheck.get("ok"):
            _deny(writer, precheck)  # noqa: E701
        call_id = str(precheck["call_id"])
        if not call_registry.claim(call_id):
            _deny(
                writer,
                _client.call(
                    "tool_denial",
                    {"reason": "duplicate_tool_call_id", "tool": call.name, "call_id": call_id},
                ),
            )  # noqa: E701
        started = time.monotonic()
        cancellation: asyncio.Event | None = None
        _emit_plan(writer, precheck["start_event"])  # noqa: E702
        try:
            if call.name == "file.read":
                roots = [str(workspace.resolve()), str(task_dir.resolve())]
                root, relative = _require_path(
                    _client.call(
                        "file_read_prepare",
                        {"path": str(call.args.get("path", "")), "roots": roots},
                    )
                )  # noqa: E702
                with open_beneath(root, relative, "rb") as handle:
                    content = handle.read(active_policy.max_tool_output_bytes + 1)
                    text = content[: active_policy.max_tool_output_bytes].decode(
                        "utf-8", errors="replace"
                    )
                    result = {
                        "path": str(root / relative),
                        "content": text,
                        "truncated": len(content) > active_policy.max_tool_output_bytes,
                    }  # noqa: E701, E702
            elif call.name == "file.write":
                content = str(call.args.get("content", ""))
                encoded = content.encode("utf-8")
                root, relative = _require_path(
                    _client.call(
                        "file_write_prepare",
                        {
                            "path": str(call.args.get("path", "")),
                            "content_bytes": len(encoded),
                            "max_bytes": active_policy.max_file_write_bytes,
                            "workspace": str(workspace.resolve()),
                        },
                    )
                )  # noqa: E702
                with open_beneath(root, relative, "w", create_parents=True) as handle:
                    handle.write(content)
                    result = {"path": str(root / relative), "bytes_written": len(encoded)}  # noqa: E701, E702
            elif call.name in adapters:
                cancellation = asyncio.Event()
                context = ToolExecutionContext(
                    call_id=call_id, workspace=workspace, task_dir=task_dir, cancelled=cancellation
                )
                adapted = await execute_tool_adapter(adapters[call.name], call.args, context)
                result = adapted.output  # noqa: E702
            else:
                raise HTTPException(status_code=501, detail=f"tool not implemented: {call.name}")  # noqa: E701
        except asyncio.CancelledError:
            cancellation is not None and cancellation.set()
            _tool_failure(writer, "cancelled", call.name, call_id, started)
            raise  # noqa: E701, E702
        except HTTPException as exc:
            _tool_failure(
                writer, "http_error", call.name, call_id, started, status_code=exc.status_code
            )
            raise  # noqa: E701, E702
        except PermissionError as exc:
            _fail_tool(writer, "adapter_denied", call.name, call_id, started, exc)  # noqa: E701
        except ValueError as exc:
            _fail_tool(writer, "invalid_tool_arguments", call.name, call_id, started, exc)  # noqa: E701
        except OSError as exc:
            _fail_tool(writer, "filesystem_error", call.name, call_id, started, exc)  # noqa: E701
        except Exception as exc:  # noqa: BLE001
            _fail_tool(writer, "adapter_failure", call.name, call_id, started, exc)  # noqa: E701, BLE001
        elapsed_ms = _elapsed(started)
        try:
            encoded_result = json.dumps(
                result, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode("utf-8")  # noqa: E701
        except (TypeError, ValueError) as exc:
            _fail_tool(writer, "output_not_serializable", call.name, call_id, started, exc)  # noqa: E701
        refs = (_output_evidence_ref(result),) + (
            adapted.evidence_refs if call.name in adapters else ()
        )
        refs_json = [ref.model_dump(mode="json") for ref in refs]
        metadata = (
            sanitize_observability_data(dict(adapted.metadata)) if call.name in adapters else {}
        )
        plan = _client.call(
            "tool_success",
            {
                "tool": call.name,
                "call_id": call_id,
                "elapsed_ms": elapsed_ms,
                "result_bytes": len(encoded_result),
                "max_output_bytes": active_policy.max_tool_output_bytes,
                "evidence_refs": refs_json,
                "metadata": metadata,
            },
        )  # noqa: E702
        if not plan.get("ok"):
            _deny(writer, plan)  # noqa: E701
        _emit_plan(writer, plan["event"])
        return {
            "ok": True,
            "tool_call_id": call_id,
            "result": result,
            "execution": plan["execution"],
            "evidence_refs": refs_json,
        }  # noqa: E702

    @app.post("/v1/chat/completions", response_model=None)
    async def chat_completions(request: Request):
        _authorize(request, gateway_token)
        if model_upstream is None:
            raise HTTPException(status_code=503, detail="model upstream is not configured")  # noqa: E701
        payload = await request.json()
        if not isinstance(payload, dict):
            raise HTTPException(status_code=400, detail="request body must be an object")  # noqa: E701
        model, is_stream = str(payload.get("model", "")), bool(payload.get("stream"))
        _emit_plan(writer, _client.call("model_request", {"model": model, "stream": is_stream}))
        headers = _client.call("upstream_headers", {"api_key": model_api_key})
        upstream_url = _upstream_url(model_upstream, "/v1/chat/completions")  # noqa: E702

        async def _send_with_connect_retry(attempt: Any) -> Any:
            for attempt_number in (1, 2):
                try:
                    return await attempt()  # noqa: E701
                except (httpx.ConnectError, httpx.ConnectTimeout):
                    if attempt_number == 2:
                        raise  # noqa: E701
                    plan = _client.call("connect_retry", {"model": model})
                    _emit_plan(writer, plan["event"])
                    await asyncio.sleep(float(plan["delay"]))  # noqa: E702

        if not is_stream:
            try:
                async with httpx.AsyncClient(transport=http_transport, timeout=120.0) as client:
                    response = await _send_with_connect_retry(
                        lambda: client.post(upstream_url, json=payload, headers=headers)
                    )  # noqa: E701
            except httpx.HTTPError as exc:
                return _model_upstream_error(writer, model, "request", exc)  # noqa: E701
            try:
                body = response.json()  # noqa: E701
            except ValueError:
                _emit_model_response(writer, model, response.status_code)
                return JSONResponse(
                    status_code=response.status_code, content=_client.call("non_json_error", {})
                )  # noqa: E701, E702
            _emit_model_response(writer, model, response.status_code)
            if response.is_success and isinstance(body, dict):
                usage = body.get("usage")
                _emit_usage(writer, pricing, model=model, usage=usage) if isinstance(
                    usage, dict
                ) else _emit_usage_missing(writer, model, False)  # noqa: E701, E702
            return JSONResponse(status_code=response.status_code, content=body)
        stream_options = _client.call("stream_options", {"options": payload.get("stream_options")})
        stream_payload = {**payload, "stream_options": stream_options}
        client = httpx.AsyncClient(transport=http_transport, timeout=120.0)  # noqa: E702

        async def send_once() -> httpx.Response:
            request = client.build_request(
                "POST", upstream_url, json=stream_payload, headers=headers
            )
            return await client.send(request, stream=True)  # noqa: E702, E704

        try:
            response = await _send_with_connect_retry(send_once)  # noqa: E701
        except httpx.HTTPError as exc:
            await client.aclose()
            return _model_upstream_error(writer, model, "request", exc)  # noqa: E701, E702
        if not response.is_success:
            try:
                body_bytes = await response.aread()  # noqa: E701
            except httpx.HTTPError as exc:
                await response.aclose()
                await client.aclose()
                return _model_upstream_error(writer, model, "response", exc)  # noqa: E701, E702
            await response.aclose()
            await client.aclose()
            _emit_model_response(writer, model, response.status_code)  # noqa: E702
            try:
                body = json.loads(body_bytes)  # noqa: E701
            except (json.JSONDecodeError, UnicodeDecodeError):
                body = _client.call("non_json_error", {})  # noqa: E701
            return JSONResponse(status_code=response.status_code, content=body)

        async def relay():
            usage_seen, buffered, stream_error = False, "", False
            pricing_data = _pricing(pricing)  # noqa: E702
            try:
                async for chunk in response.aiter_bytes():
                    yield chunk
                    plan = _client.call(
                        "stream_chunk",
                        {
                            "buffered": buffered,
                            "chunk": chunk.decode("utf-8", errors="ignore"),
                            "model": model,
                            "pricing": pricing_data,
                        },
                    )
                    buffered = str(plan["buffered"])
                    usage_seen = _apply_stream_events(writer, plan, usage_seen)  # noqa: E702
                plan = _client.call(
                    "stream_flush", {"buffered": buffered, "model": model, "pricing": pricing_data}
                )
                usage_seen = _apply_stream_events(writer, plan, usage_seen)  # noqa: E702
            except httpx.HTTPError as exc:
                stream_error = True
                plan = _upstream_error(writer, model, "stream", exc, response.status_code)
                yield str(plan["disconnect_line"]).encode("utf-8")  # noqa: E701, E702
            finally:
                events = _client.call(
                    "stream_finalize",
                    {
                        "model": model,
                        "status_code": response.status_code,
                        "complete": not stream_error,
                        "usage_seen": usage_seen,
                    },
                )
                [_emit_plan(writer, event) for event in events]
                await response.aclose()
                await client.aclose()  # noqa: E701, E702

        return StreamingResponse(
            relay(), status_code=response.status_code, media_type="text/event-stream"
        )

    return app
