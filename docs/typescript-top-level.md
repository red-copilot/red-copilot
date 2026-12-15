# TypeScript 顶层执行与策略核心

本轮将顶层 Python 模块中的纯规则与命令决策迁入 TypeScript 引擎，每个引擎由 `npm run build` 打包为 `<module>/engine.mjs`：

- `audit/`：legacy trace-only run 审计（JSON/JSONL 语义、事件去重、objective evidence 校验、历史兼容报告）。
- `agent/`：容器任务环境、知识挂载、gateway 环境、`docker create` 参数与安全加固标志。
- `verifier/`：Python bwrap 沙箱命令、Docker verifier 命令、结果契约解析与资源限制参数。
- `agent_workspace/`：工作区/任务输入布局、seed 规则、manifest 校验与容器前准备决策。
- `pi_adapter/`：Pi JSONL 事件归一化、工具输出裁剪、assistant/refusal 分类、Pi argv/命令与 gateway `models.json` 组装。
- `extract/`、`hints/`、`network_policy/`、`policy/`、`solver_policy/`、`agent_events/`：事实提取、提示游标、网络策略、网关策略、停止律与 typed ACI 事件校验。

历史 Python 模块保留同名文件作为过渡适配层，通过 `src/harness/ts_runtime.py`（共享 RPC 客户端、Node 定位与错误映射）调用引擎；Pydantic 模型、文件 I/O、`subprocess`、Docker 调用、异步会话与测试 monkeypatch 缝仍留在 Python。引擎定位不经过 `shutil.which("node")`，避免测试中模拟缺失 Docker/bwrap 时误伤其他引擎。

当前实测：`npm run check` 323 tests（308 pass / 15 namespace 隔离跳过）；`npm run test:coverage` 行覆盖率 96.77%、分支覆盖率 90.11%（112 个编译源码全部纳入覆盖）；全量 Python 776 passed、覆盖率 80.52%。新引擎测试位于 `tests/agent/`、`tests/audit/`、`tests/pi_adapter/`、`tests/policies/`。剩余 Python 主要是异步编排（`orchestrator.py`、`solver_loop.py`、`pi_container.py`、`gateway.py`、`cli.py`）与既有兼容适配层。
