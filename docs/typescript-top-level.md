# TypeScript 顶层执行、策略与运行时核心

本轮及连续的 TypeScript 迁移将 Python 模块中的规则、命令决策、状态机和编排计划迁入 TypeScript 引擎，每个引擎由 `npm run build` 打包为 `<module>/engine.mjs`，并由共享的 `src/harness/ts_runtime.py` 调用：

- `audit/`：legacy trace-only run 审计与 SQLite core 审计的 RPC 入口（JSON/JSONL 语义、事件去重、objective evidence 校验、安全文件读取与历史兼容报告）。
- `agent/`：容器任务环境、知识挂载、gateway 环境、`docker create` 参数与安全加固标志。
- `verifier/`：Python bwrap 沙箱命令、Docker verifier 命令、结果契约解析与资源限制参数。
- `agent_workspace/`：工作区/任务输入布局、seed 规则、manifest 校验、文件复制/哈希、容器权限准备与视图原子同步。
- `pi_adapter/`：Pi JSONL 事件归一化、工具输出裁剪、assistant/refusal 分类、Pi argv/命令与 gateway `models.json` 组装。
- `extract/`、`hints/`、`network_policy/`、`policy/`、`solver_policy/`、`agent_events/`：事实提取、提示游标、网络策略、网关策略、停止律与 typed ACI 事件校验。
- `core/`、`runtime/`、`world/`：核心脊、运行时生命周期/结果/检查点/执行器投影、World reducer/检索/focus/上下文与 SQLite 事件日志。
- `benchmark/`：Arena/TSec 端点请求规划、适配器状态决策、sweep 选项/结果/冲突策略与 runner 结果组装（含 lossless JSON 边界）。
- `progress/`、`budget/`、`verification/`、`action_verifier/`、`aci/`、`session/`、`trace/`、`tool_adapter/`：进度账本规则、用量上限、裁决授权、typed ACI 校验、会话事件与 trace 记录。
- `gateway/`、`gateway_runtime/`、`preflight/`、`subagent/`、`environment/`、`execution/`：网关策略/用量/路径决策、预检规则、子 Agent 提示解析、环境/执行能力规划。
- `solver_loop/`、`pi_container/`、`orchestrator/`、`cli/`：solver 决策/提示/brief 渲染、容器会话解析/账务/命令规划、运行规划/恢复/终态结果、CLI 聚合/校验/退出码决策。

历史 Python 模块保留同名文件作为过渡适配层，通过 `src/harness/ts_runtime.py`（共享 RPC 客户端、Node 定位与错误映射）调用引擎；Pydantic 模型、Docker/`subprocess` 调用、FastAPI/异步会话与其余宿主 I/O 仍留在 Python。引擎定位不经过 `shutil.which("node")`，避免测试中模拟缺失 Docker/bwrap 时误伤其他引擎。`typescript-sources.json` 追踪所有 `.mts` 源码与预编译 bundle，并由 `tests/test_typescript_contract.py` 同时校验 git 跟踪状态。

当前实测：`npm run check` 529 tests（514 pass / 15 namespace 隔离跳过）；`npm run test:coverage` 行覆盖率 95.73%、分支覆盖率 90.07%、函数覆盖率 96.70%（180 个 TypeScript 引擎 `.mts` 源码纳入覆盖；另有一个 195 行的 Pi 扩展 `.ts` 资产）；全量 Python 724 passed、覆盖率 82%。`src/harness` 生产源码为 181 个 TS 文件 / 37,130 行（180 个 `.mts` 36,935 行 + Pi `.ts` 195 行）对 43 个 Python 文件 / 12,497 行，按物理行 TypeScript 占 74.82%。控制与领域逻辑由 TypeScript 主导，Python 保留 Pydantic 契约、本地编排、Docker/异步宿主适配、安全原语和兼容 CLI；`audit.py`、`agent_workspace.py` 与 `world/sqlite.py` 已收敛为薄 RPC 适配层。剩余 Python 最大模块为 `benchmark.py`、`runtime.py`、`core.py`、`pi_container.py`、`orchestrator.py`、`cli.py`、`solver_loop.py`、`gateway.py` 以及 Pydantic/安全 I/O 适配层。预编译 `.mjs` 已由 `.gitattributes` 标记 `linguist-generated=true`，不计入 GitHub 语言占比；仓库中实际手写 JS 仅剩构建脚本和离线测试小文件。