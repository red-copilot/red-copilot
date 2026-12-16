# TypeScript 顶层执行、策略与运行时核心

本轮及连续的 TypeScript 迁移将 Python 模块中的规则、命令决策、状态机和编排计划迁入 TypeScript 引擎，每个引擎由 `npm run build` 打包为 `<module>/engine.mjs`，并由共享的 `src/harness/ts_runtime.py` 调用：

- `audit/`：legacy trace-only run 审计（JSON/JSONL 语义、事件去重、objective evidence 校验、历史兼容报告）。
- `agent/`：容器任务环境、知识挂载、gateway 环境、`docker create` 参数与安全加固标志。
- `verifier/`：Python bwrap 沙箱命令、Docker verifier 命令、结果契约解析与资源限制参数。
- `agent_workspace/`：工作区/任务输入布局、seed 规则、manifest 校验与容器前准备决策。
- `pi_adapter/`：Pi JSONL 事件归一化、工具输出裁剪、assistant/refusal 分类、Pi argv/命令与 gateway `models.json` 组装。
- `extract/`、`hints/`、`network_policy/`、`policy/`、`solver_policy/`、`agent_events/`：事实提取、提示游标、网络策略、网关策略、停止律与 typed ACI 事件校验。
- `core/`、`runtime/`、`world/`：核心脊、运行时生命周期/结果/检查点/执行器投影、World reducer/检索/focus/上下文与 SQLite 事件日志。
- `benchmark/`：Arena/TSec 端点请求规划、适配器状态决策、sweep 选项/结果/冲突策略与 runner 结果组装（含 lossless JSON 边界）。
- `progress/`、`budget/`、`verification/`、`action_verifier/`、`aci/`、`session/`、`trace/`、`tool_adapter/`：进度账本规则、用量上限、裁决授权、typed ACI 校验、会话事件与 trace 记录。
- `gateway/`、`gateway_runtime/`、`preflight/`、`subagent/`、`environment/`、`execution/`：网关策略/用量/路径决策、预检规则、子 Agent 提示解析、环境/执行能力规划。
- `solver_loop/`、`pi_container/`、`orchestrator/`、`cli/`：solver 决策/提示/brief 渲染、容器会话解析/账务/命令规划、运行规划/恢复/终态结果、CLI 聚合/校验/退出码决策。

历史 Python 模块保留同名文件作为过渡适配层，通过 `src/harness/ts_runtime.py`（共享 RPC 客户端、Node 定位与错误映射）调用引擎；Pydantic 模型、文件 I/O、`subprocess`、Docker 调用、FastAPI/异步会话与测试 monkeypatch 缝仍留在 Python。引擎定位不经过 `shutil.which("node")`，避免测试中模拟缺失 Docker/bwrap 时误伤其他引擎。`typescript-sources.json` 追踪所有 `.mts` 源码与预编译 bundle，并由 `tests/test_typescript_contract.py` 同时校验 git 跟踪状态。

当前实测：`npm run check` 500 tests（485 pass / 15 namespace 隔离跳过）；`npm run test:coverage` 行覆盖率 97.51%、分支覆盖率 91.87%、函数覆盖率 97.32%（172 个 TypeScript 引擎 `.mts` 源码纳入覆盖；另有一个 195 行的 Pi 扩展 `.ts` 资产）；全量 Python 782 passed、覆盖率 83.83%。`src/harness` 生产源码为 173 个 TS 文件 / 32,557 行（172 个 `.mts` 32,362 行 + Pi `.ts` 195 行）对 43 个 Python 文件 / 12,668 行，按物理行 TypeScript 占 71.99%。此前 91.28% 是压缩 Python 物理行的结果；质量复核后已用 `ruff format` 恢复可读格式并修正 lint/mypy，控制与领域逻辑仍由 TypeScript 主导，不再追求提高物理行占比。剩余 Python 最大模块为 `benchmark.py`（3,139 行）、`runtime.py`（918）、`core.py`（798）、`pi_container.py`（736）、`orchestrator.py`（716）、`cli.py`（712）、`solver_loop.py`（491）、`gateway.py`（481）以及 Pydantic/安全 I/O 适配层。