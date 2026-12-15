# TypeScript Runtime 核心

`src/harness/runtime/` 下的运行时决策逻辑已从 Python 迁为独立 TypeScript 引擎，由 `npm run build` 打包为 `src/harness/runtime/engine.mjs`。它负责运行阶段状态机、结果指标回放与原子 `result.json` 发布、竞争会话计划与共享 findings 归档、控制面 checkpoint 校验/裁剪/恢复与对账规则、内容寻址 objective evidence、world/network/summary 投影，以及 solver 目标 seeding 计划。

旧的 `src/harness/runtime/*.py` 已删除。`src/harness/runtime.py` 是过渡性 Python 兼容适配层：保留 `RunCheckpoint`/`ActionReconciliation` Pydantic 契约、Python 侧锁与 fsync 原语，以及尚未迁移的 Python 调用方所需的历史 API 与 `harness.runtime.{bootstrap,checkpoint,evidence,executors,lifecycle,projections,results}` 导入路径；状态机、对账、摘要与文件操作决策全部通过本地 JSON-lines 管道交给 TypeScript 引擎执行。

## 模块职责

- `lifecycle.mts`：运行阶段转换与 `resolve_run_status`/`resolve_run_phase` 的单一终态决策。
- `results.mts`：空 run 目录扫描、steer/metrics 回放、submission fraction 与 `result.json` 的原子 first-writer-wins 发布。
- `executors.mts`：预算维度切分、会话根目录/共享 findings 计划、快照归档与进度折叠。
- `checkpoint.mts`：checkpoint 序列化/8 MiB 边界、v1→v2 迁移、会话记录裁剪、恢复一致性校验与显式动作对账。
- `evidence.mts`：objective evidence 的输入校验、内容寻址写入（`O_NOFOLLOW`/fsync/冲突检测）与 verdict 骨架。
- `projections.mts`：`network_result`、`world_result` 与确定性的 `summary.json` 生成（含受限 Agent 报告读取）。
- `bootstrap.mts`：目标实体与 reachability capability 的 seeding 决策。
- `rpc.mts` / `cli.mts`：JSON-lines RPC 服务；只在被直接执行或 `--rpc` 时启动。

## 边界与兼容

- 需要 Node.js 22.18+；适配器启动引擎时关闭 `ExperimentalWarning`，进程内单例管道串行化调用。
- `tests/test_architecture.py` 保留 Runtime 兼容入口的依赖方向约束；`tests/test_docs_consistency.py` 将删除的旧 `runtime/*.py` 与历史子模块路径登记为历史引用。
- 兼容层只承接过期调用面，不新增 Python 业务逻辑；Runtime 的决策变更必须修改 `.mts` 源并重新生成 `engine.mjs`。

## 构建与验证

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run build
npm run test:coverage
```

`scripts/typescript-sources.mjs` 将 `src/harness/runtime/engine.mjs` 纳入源码/构建哈希清单，`tests/test_typescript_contract.py` 校验其与八个预编译入口一致。

测试：

- `tests/runtime/runtime.test.mts`：阶段机、结果扫描/指标/原子发布、预算切分与 findings 归档、checkpoint 裁剪/迁移/恢复/对账、objective evidence 写入与冲突、投影与摘要、seeding、RPC 全操作与子进程 JSONL。
- 当前实测：`npm run check` 197 tests（182 pass / 15 namespace 隔离跳过），`npm run test:coverage` 184 tests（182 pass / 2 skip）、行覆盖率 95.63%；Python 全量 772 passed、覆盖率 80.76%。
- 现有 Python Runtime/Checkpoint/Executor/Evidence/Projection 回归测试（`tests/test_lifecycle.py`、`tests/test_checkpoint.py`、`tests/test_executors.py`、`tests/test_verification_evidence.py`、`tests/test_agent_summary_reads.py` 等）验证兼容 API 与端到端行为。
