# TypeScript 核心脊（Core）

`src/harness/core/` 下的核心脊已从 Python 迁移为 TypeScript 独立引擎，由 `npm run build` 打包为 `src/harness/core/engine.mjs`。它负责唯一的事件日志、效果接纳与预算预留、证据/裁决、纯止损律、循环与只读视图；运行时只使用 Node.js 内置模块（`node:sqlite`、`node:crypto`、`node:fs`），不导入 Python `harness` 包中的任何模块。

原 `src/harness/core/*.py` 已删除，不再保留第二套实现。`src/harness/core.py` 是 Python 兼容适配层：它为尚未迁移的 Python 调用方（`benchmark/core_arena.py`、`benchmark/core_session.py`、`solver_policy.py` 与现有测试）保留历史 `harness.core` API，并维护 `harness.core` 下 law 等旧子模块导入路径；所有日志写入、效果状态机、裁决与止损判断都通过本地 JSON-lines 管道交给 TypeScript 引擎执行。适配层本身不持有账本、效果、证据或止损逻辑。

## 模块职责

- `events.mts`：不可变事件信封、信任层级（agent 只能写 claim）、规范 JSON 与内容/记录哈希链、幂等冲突检测。
- `law.mts`：纯函数止损律，只消费外部可观测边界（预算、墙钟、取消、授权裁决、不安全未知效果、拒绝次数上限）。
- `evidence.mts`：`Claim`/`Observation`/`Evidence`/`Verdict` 类型与 `VerdictAuthority`，验证证据生产者授权与观察引用，缺失或矛盾证据为 `inconclusive`。
- `effect.mts`：预算四维（tokens/model_calls/tool_calls/cost_usd）、租约、接纳/拒绝、预留、派发、结算、未知与对账；拒绝未知重放。
- `log.mts`：基于 `node:sqlite` 的单一追加日志、WAL + `synchronous=FULL`、批量事务原子性、重开续链与篡改校验；表结构与哈希信封保持与原有 `core_event` 兼容。
- `loop.mts` / `view.mts`：事件摄入、效果调用、上下文交付记录、终止与上下文视图（有界、无建议文本）。
- `rpc.mts` / `cli.mts`：JSON-lines RPC 服务与 Python 适配器入口；只在被直接执行时启动服务。
- `util.mts`：JSON 对象判定与有界文本辅助。

## 兼容适配与边界

- `harness.core` 的导入路径、数据类、异常类型与关键错误文本保持不变；`harness.core` 下的 law/events/evidence/effect/log/loop/view 等历史子模块导入通过兼容别名解析。
- `harness.core` 需要 Node.js 22.18+（与离线/托管 TypeScript 入口一致）。适配器启动 Node 时关闭 `ExperimentalWarning`，并用进程内单例管道串行化调用；`atexit` 关闭子进程。
- 适配器保留但不扩展；后续迁移 `benchmark`/`runtime`/`world` 的调用方后即可删除它。核心逻辑变更必须只改 `.mts` 源并重新生成 `engine.mjs`。
- `tests/test_core_boundaries.py` 检查 TypeScript 核心只能导入自身相对模块与 Node 内置模块，并保持文件数与源码行数预算。

## 构建与验证

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run build
```

提交或合并前运行 `npm run check`，并确认十九个预编译入口（清单见 `src/harness/typescript-sources.json`）与源码一致：

```sh
git diff --exit-code -- src/harness/integrity/engine.mjs src/harness/offline/engine.mjs \
  examples/offline-ctf/agent.mjs src/harness/hosted/agent.mjs src/harness/core/engine.mjs \
  src/harness/world/engine.mjs src/harness/runtime/engine.mjs src/harness/benchmark/engine.mjs
```

测试分布：

- `tests/core/core.test.mts`：哈希链/篡改检测、批量事务原子性（monkeypatch 写失败时无部分写入）、信任升级拒绝、租约/接纳/未知/对账、证据裁决与止损律优先级、循环事件/上下文边界。
- Python 侧现有 `tests/test_core_log.py`、`tests/test_core_effect.py`、`tests/test_core_evidence.py`、`tests/test_core_loop.py`、`tests/test_core_session_mapping.py`、`tests/test_core_arena.py`、`tests/test_harness_integrity.py`、`tests/test_typescript_integrity.py` 与属性测试继续验证兼容 API 与 TypeScript 引擎的端到端行为。
