# TypeScript World 核心

`src/harness/world/` 下的 World 决策与持久化逻辑已迁为独立 TypeScript 引擎，由 `npm run build` 打包为 `src/harness/world/engine.mjs`。它负责 reducer 归约与 provenance 信任规则、检索排序、focus 工作集、上下文投影渲染，以及基于 `node:sqlite` 的世界事件日志/物化对象存储和完整性检查。

Python 侧保留少量兼容代码：

- `src/harness/world_engine.py`：World 的 Python 兼容适配层（JSON-lines RPC 调用引擎），并保留 `WorldReducer`、`WorldRetriever`、`FocusBuilder`、`FocusRequest/FocusItem/FocusSet`、`WorldContextBuilder`、`CHARS_PER_TOKEN`、`estimate_tokens` 等历史 API。
- `src/harness/world/models.py`：Pydantic 数据契约（与测试和调用方共享的类型定义）。
- `src/harness/world/sqlite.py`：`SQLiteWorldRepository` 兼容外壳；事务、事件/对象读写、快照、回放、导出/fsync、备份、旧格式 JSONL 导入与完整性检查均由 TypeScript `store.mts` 执行，Python 侧只保留 Pydantic 对象转换、快照缓存和薄 RPC 包装。
- `src/harness/world/protocol.py`、`src/harness/world/live.py`、`src/harness/world/repository.py`：提交协议、受限收件箱游标与仓储协议类型。

旧的 `context.py`、`focus.py`、`retrieval.py`、`reducer.py` 已删除；历史设计文档对这些路径的引用在 `tests/test_docs_consistency.py` 中作为历史路径登记。

## 模块职责

- `reducer.mts`：按 actor 规则重建 provenance（agent 降级为 claim、benchmark/grader/verifier 为 evidence、harness 保留声明的 evidence/verified），并补齐 Pydantic 记录默认字段。
- `retrieval.mts`：按方向权重、词面匹配、confidence、recency 与状态对十个集合排序，返回 id 列表；文本 token 缓存按规范化记录内容复用。
- `focus.mts`：选择已建立事实、开放未知项与未验证线索，处理 supersede/contradict 移除与 claim 阈值，输出有界工作集与 missing 提示。
- `context.mts`：确定性渲染 `world.context.txt`，包含 focus 块、运行 telemetry、重新开放的 hypothesis、Ruled out / Unconfirmed negatives、bookkeeping 折叠、动作 tally 与字符预算截断。
- `store.mts`：`node:sqlite` 事务存储。`world_events`/`world_objects`/`world_meta` 表结构与原实现兼容；支持 WAL、`synchronous=FULL`、重复事件幂等、所有权检查、revision 冲突、事件/快照原子导出、`VACUUM INTO` 备份、旧格式 JSONL 幂等导入、重放与完整性校验。
- `rpc.mts` / `cli.mts`：本地 JSON-lines RPC 服务，只在被直接执行时启动。

## 边界与兼容

- Python 兼容层沿用 `harness.world` 及 models/context/focus/retrieval/reducer 等历史子模块导入路径。
- 需要 Node.js 22.18+ 与 `node:sqlite`；`world_engine.py` 启动引擎时关闭 `ExperimentalWarning`。
- `SQLiteWorldRepository.snapshot` 仍返回隔离副本，`readonly_snapshot` 返回缓存对象；append 使用写时复制发布新快照，保持原有隔离语义。
- `tests/test_architecture.py` 的 `CONTROL_SPINE` 已登记 `harness.world_engine`；World 下 Python 模块仍禁止导入 benchmark/runtime/orchestrator/cli/gateway、Docker 或 subprocess。

## 构建与验证

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run build
npm run test:coverage
```

构建入口清单现在包含 `src/harness/world/engine.mjs`；`tests/test_typescript_contract.py` 校验源码与全部预编译入口的哈希清单（`src/harness/typescript-sources.json`）。

测试：

- `tests/world/engine.test.mts`：TS 侧的 reducer 默认值/信任层级、检索排序、focus 阈值/失效/supersede、上下文各区块/截断/重开 hypothesis、store 幂等/冲突/所有权/分页/回放/导出/损坏检测。
- `tests/test_world_context.py`、`tests/test_sqlite_world.py`、`tests/test_world_hypothesis.py`、`tests/test_untrusted_inbox_reads.py`、`tests/test_solver_loop.py` 等 Python 回归测试验证兼容 API 与端到端行为。
