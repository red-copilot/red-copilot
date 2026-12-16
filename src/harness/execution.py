from __future__ import annotations
import shutil
from dataclasses import asdict, dataclass
from pathlib import Path
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("execution") / "engine.mjs"
_client = RpcClient(_ENGINE, label="execution")  # noqa: E702


@dataclass(frozen=True)
class ExecutionCapabilities:
    docker: bool
    gvisor_runsc: bool
    pi: bool
    bwrap: bool  # noqa: E702

    @classmethod
    def detect(cls) -> ExecutionCapabilities:
        return cls(
            **_client.call(
                "capabilities",
                {
                    "available": {
                        n: shutil.which(n) is not None for n in ("docker", "runsc", "bwrap")
                    }
                },
            )
        )

    def as_dict(self) -> dict[str, bool]:
        return asdict(self)
