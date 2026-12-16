from __future__ import annotations
import secrets
import socket
import threading
import time
import uvicorn  # noqa: E702
from dataclasses import dataclass
from pathlib import Path
from .gateway import ModelPricing, create_gateway_app  # noqa: E702
from .policy import load_policy
from .trace import TraceRecorder
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("gateway_runtime") / "engine.mjs"
_client = RpcClient(_ENGINE, label="gateway runtime")


class GatewayRuntimeError(RuntimeError):
    pass  # noqa: E701


@dataclass(frozen=True)
class GatewayConfig:
    policy_path: Path | None = None
    model_upstream: str | None = None
    model_api_key: str | None = None
    input_price_per_million_usd: float = 0.0
    output_price_per_million_usd: float = 0.0  # noqa: E701, E702


class HostGatewayRuntime:
    def __init__(
        self, *, config: GatewayConfig, run_dir: Path, task_dir: Path, trace: TraceRecorder
    ) -> None:
        self.config, self.run_dir, self.task_dir, self.trace = config, run_dir, task_dir, trace
        plan = _client.call(
            "runtime_plan",
            {
                "run_dir": str(run_dir),
                "input_price": config.input_price_per_million_usd,
                "output_price": config.output_price_per_million_usd,
            },
        )
        self.usage_event_path = Path(str(plan["usage_event_path"]))
        self.token = secrets.token_urlsafe(32)
        self.listen_host = str(plan["listen_host"])  # noqa: E702
        self.port = self._pick_port(self.listen_host)
        labels = _client.call("runtime_labels", {"port": self.port})
        self.url = str(labels["url"])  # noqa: E702
        app = create_gateway_app(
            event_file=Path(str(plan["event_file"])),
            trusted_event_file=self.usage_event_path,
            workspace=run_dir,
            task_dir=task_dir,
            policy=load_policy(config.policy_path),
            gateway_token=self.token,
            model_upstream=config.model_upstream,
            model_api_key=config.model_api_key,
            model_pricing=ModelPricing(**plan["pricing"]),
        )
        self.server = uvicorn.Server(
            uvicorn.Config(
                app, host=self.listen_host, port=self.port, log_level="warning", access_log=False
            )
        )
        self.thread = threading.Thread(
            target=self.server.run, name=str(labels["thread_name"]), daemon=True
        )

    @staticmethod
    def _pick_port(host: str) -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind((host, 0))
            return int(sock.getsockname()[1])  # noqa: E701, E702

    def start(self) -> None:
        self.thread.start()
        started_at = time.monotonic()  # noqa: E702
        while not self.server.started:
            state = _client.call(
                "startup_state",
                {"alive": self.thread.is_alive(), "elapsed": time.monotonic() - started_at},
            )
            if state.get("error"):
                raise GatewayRuntimeError(str(state["error"]))  # noqa: E701
            time.sleep(float(state["sleep"]))
        policy_path = None if self.config.policy_path is None else str(self.config.policy_path)
        event = _client.call(
            "started_event",
            {
                "url": self.url,
                "listen_host": self.listen_host,
                "model_upstream": self.config.model_upstream,
                "policy_path": policy_path,
            },
        )
        self.trace.emit(str(event["type"]), data=dict(event["data"]))

    def stop(self) -> None:
        if not self.thread.is_alive():
            return  # noqa: E701
        self.server.should_exit = True
        self.thread.join(timeout=5)  # noqa: E702
        if self.thread.is_alive():
            raise GatewayRuntimeError("gateway server did not stop cleanly")  # noqa: E701
        self.trace.emit("gateway.finished", data={"url": self.url})


GatewayRuntime = HostGatewayRuntime


def build_gateway_runtime(
    *, config: GatewayConfig, run_dir: Path, task_dir: Path, trace: TraceRecorder
) -> GatewayRuntime:
    return HostGatewayRuntime(config=config, run_dir=run_dir, task_dir=task_dir, trace=trace)
