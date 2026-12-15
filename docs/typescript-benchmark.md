# TypeScript Benchmark 核心

`src/harness/benchmark/` 下的 Benchmark 纯规则已迁为独立 TypeScript 引擎，由 `npm run build` 打包为 `src/harness/benchmark/engine.mjs`。它负责：

- Pi/Agent 事件到 core 事件的翻译与预算维度映射（`core_session.mts`）；
- Cyber Arena 的 challenge/尝试元数据解析、handout 解码、submission/evaluation 结果解析、objective/targets 构造、provider guard 与 competition 选择（`arena_logic.mts`）；
- TSec 的 flag 提取、平台错误分类、run-id/attempt 扫描、预算调整、resume/sweep 选择与排序、sweep summary、objective/submission/evaluation 构造（`tsec_logic.mts`）；
- BenchmarkRunner 的指标折叠、executor summary、结果合并与 brief 空区块判断（`runner_logic.mts`）；
- 本地 JSON-lines RPC 服务与入口（`rpc.mts` / `cli.mts`）。

原 `src/harness/benchmark/*.py`（11 个文件，5,061 行）已删除。`src/harness/benchmark.py` 是过渡性兼容适配层：保留 Pydantic/dataclass 契约、`SubmissionInbox` 的 `JsonlCursor` 派生、尚未迁移的 async 调度、`httpx`/`tsec_benchmark` Python 客户端，以及 `harness.benchmark.{base,protocol,core_session,core_arena,runner,arena_client,arena_adapter,arena_runner,tsec_client,tsec_adapter}` 历史导入路径与 monkeypatch 缝。纯规则决策只改 `.mts` 并重新生成 `engine.mjs`。

当前实测：`npm run check` 203 tests（188 pass / 15 namespace 隔离跳过）；`npm run test:coverage` 190 tests（188 pass / 2 skip）、行覆盖率 95.92%；Python 全量 772 passed、覆盖率 80.51%。测试见 `tests/benchmark/benchmark.test.mts` 及现有 `tests/test_core_session_mapping.py`、`tests/test_core_arena.py`、`tests/test_arena_adapter.py`、`tests/test_tsec_adapter.py`、`tests/test_benchmark_streaming.py`、`tests/test_executors.py`。
