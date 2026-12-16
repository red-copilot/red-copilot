# TypeScript 托管驱动

Cyber Arena（夺旗猫）Hosted 模式的在线驱动已迁移为独立的 TypeScript 程序。它负责在线 Agent 主循环（Pi RPC worker）、在线调度（队列、轮换、重启、重试）和平台交互（solver API、有界 commander、共享 notes）。源码在 `src/harness/hosted/`，由 `npm run build` 打包为单文件 `src/harness/hosted/agent.mjs`；镜像只复制这个产物为 `/opt/arena/agent.mjs`，由 `entrypoint.sh` 用 `node /opt/arena/agent.mjs` 启动。

该产物不导入 Python `harness` 包或其中的控制脊，只使用 Node.js 内置模块。它不改变 `harness.core` 的唯一写入路径、平台裁决权威或托管层不变量。原 `docker/arena-hosted/agent.py` 与 `commander.py` 已删除，避免出现两套在线驱动。

## 模块职责

- `cli.mts`：入口。仅在作为主脚本运行时调用 `main()`，并导出供测试/跨语言契约使用的 `main`、`auditRetrospective`、`completed`、`correctCount`、`flagTotal`；另提供离线子命令 `node agent.mjs audit-retrospective <notes-dir>`，读取已保存的 `_retrospective.md` 与源笔记，输出审计 JSON 并以 0/1 表示是否通过。
- `driver.mts`：装配与主循环。启动时最多重试 5 次读取题目列表，维护未尝试优先的待办队列、每个 challenge 的尝试/重试/冷却状态、控制调用串行队列、单飞进度轮询、槽位回收与最终 `/challenges/finish`。驱动故障不会触发 finish，只记录 `_lifecycle.json` 的 `driver_error`。
- `solver.mts`：平台 API 客户端。请求带 `BENCHMARK_TOKEN` 与 `Authorization`，拒绝重定向，响应上限 4 MiB；非 2xx 错误不包含响应体或查询串；先尝试 `/openapi/v1` 前缀，仅 404/405 回退到裸根并记住成功的根；验证 challenge code 并拒绝重复、路径字符或保留文件名。
- `triage.mts`：七维方向分类与优先级、队列排序（尝试次数优先，其次部分进度、commander 优先级与方向优先级）、自适应轮换窗口（难度、flag 数、复跑次数、离线/困难方向）和冷却判断。
- `worker.mts`：`pi --mode rpc` 子进程管理。JSONL 按 LF 分帧，超长行整行丢弃并丢弃残余直到换行；进程组 SIGTERM/SIGKILL 回收；worker 状态、轮次与交接动作。
- `prompts.mts`：初始 prompt、brief、续轮与收尾交接 prompt。所有外部文本（statement、notes、board、commander 摘要）都有长度上限并明确标为不可信。
- `notes.mts`：共享 notes 目录的安全读写。通过目录 fd 的 `/proc/self/fd` 路径打开文件，要求普通文件、硬链接数为 1、不跟符号链接；读取有字节和字符上限；发布摘要使用临时文件加原子重命名，替换目标符号链接而不写穿。
- `commander.mts`：有界 commander（ADR 0004）。一次只调用一个 OpenAI 兼容模型，输出严格 JSON 校验，丢弃未知/重复 code，对已知凭据值与 flag/凭据形态文本脱敏；生成队列排序、family tactics、每题的 `focus` + 最多两个子 Agent `{role, task}` dispatch 建议和 `_commander.md` 摘要，不提交、不验证、不关闭、不停止任何东西。driver 会把有界 dispatch 建议注入活跃 worker 的 steer（标注为不可信建议）。
- `blackboard.mts`：结构化黑板与复盘编译器。解析 worker 四段笔记（Confirmed Facts / Ruled Out / Current Hypothesis / Next Concrete Step），生成脱敏有界的 `_blackboard.md`、同类题目经验摘要和 `_retrospective.md`（已解经验 + 未解题的下次运行 next-run plan），并按代码/方向提取上一轮 retrospective 供新 brief 和 commander 使用；`summaryQuality()` 计算实质性留存/可追溯指标，`auditRetrospective()` 独立核对生成的复盘正文、来源引用与自报指标。
- `docker/arena-hosted/bin/arena_subagent`：主 worker 的隔离子 Agent 派发器。用同一模型和共享工作区启动一个独立 `pi --mode rpc` 子进程，但移除 solver token/base URL 与提交入口；父进程先清理自身敏感环境变量并在 root 容器内以 `nobody` 身份运行子进程（独立 HOME/配置/会话/临时目录），代码名做路径安全清洗，禁止嵌套派发（校验子进程 UID），受容器级槽位上限（默认 2）和超时进程组回收约束；报告写入 `_subagents/` 并把不可信纯文本返回父 worker。
- `http.mts`：带超时、响应字节上限与中止信号的 HTTP 请求；不跟随重定向；错误信息不含 URL、请求体或响应体。
- `config.mts` 与 `util.mts`：环境变量解析（非法时间参数回退默认值）、路径与日志脱敏、单调时钟与内存危险边界辅助。

## 控制律与并发

- **控制调用串行**：`start`、`close`、`finish` 经同一个 promise 队列依次发出，`finish` 始终排在此前所有控制调用之后。
- **主循环不被阻塞**：所有 solver 调用异步执行；进度轮询同一时间只有一个在飞；commander 请求同样在后台进行并可被截止时间中止，过期结果被丢弃且不再发起新调用。
- **槽位与队列公平**：从未尝试的题目排在重试过的题目之前；轮换不消耗失败重试次数；`409 environment_limit` 不消耗重试；冷却中的题目在有新鲜候选时不会被重新选中。
- **凭据不进日志**：日志经 `commanderSecrets(env)` 的 `MODEL_API_KEY` / `ARENA_SOLVER_TOKEN` / `BENCHMARK_TOKEN` 值脱敏，并按 flag/凭据模式脱敏；解析错误不回显响应体。子 Agent 环境过滤 solver/base URL 与提交变量。
- **黑板/复盘**：每次换手、solve handoff 与结束都会由驱动合并生成 `_blackboard.md`、`_retrospective.md`，同时由独立审计生成 `_retrospective_audit.json`（失败时写日志）；worker brief 自动带上有界黑板、同方向情报和上一轮 retrospective，下一轮运行无需人工搬运。


## 与主仓 World 的数据边界

Hosted 镜像是一个独立的 TypeScript 程序，不 import 主仓 `harness`，也没有主仓的 World SQLite/事件溯源/证据裁决链。两者的数据职责保持分离：

| 数据组件 | 职责 | 权威性 |
| --- | --- | --- |
| 平台 solver API | 挑战进度、flag 判定、start/close/finish | 唯一计分权威 |
| Hosted notes | worker 四段式文本资料 | 非权威、不可信 claim |
| Hosted `_blackboard.md` | 从 notes 派生的只读分析视图 | 非权威派生视图，不新增数据库 |
| Hosted `_commander.md` | 有界 commander 模型建议 | 非权威建议 |
| Hosted `_retrospective.md` | 从 notes 与平台状态编译的历史总结 | 非权威、带源文件与版本元数据 |
| Hosted `_retrospective_audit.json` | 对 retrospective 的独立一致性审计报告 | 非权威诊断输出，不参与判分 |
| 主仓 World（仅本地/主工程路径） | 结构化实体/关系/观察/假设/失败/事件日志 | 主工程权威领域状态 |

不要把 Hosted 的笔记自动当成 World 事实，也不要在 Hosted 里新增第二套权威事实库；Blackboard 只是已有 notes 的只读视图。

## 总结质量验收

`_blackboard.md` 与 `_retrospective.md` 在头部写入 schema 与 driver 版本（当前 `harness/hosted-blackboard/v1`、`harness/hosted-retrospective/v1`，driver `0.8.0`），每个挑战块带 `notes/<code>.md` 来源与 `#L<line>` 行号引用，并输出可机器检查的质量行：

- 结构化笔记（`structured`）：任意非空四段笔记；单独出现假设不算实质性笔记；
- 实质性笔记（`substantive`）：至少有 Confirmed Facts、Ruled Out 或 Next Concrete Step 之一，单独 Hypothesis 仅计入 `hypothesisOnly`；
- 总结留存率：实质性笔记题数 / 全部题数；
- 来源可追溯率（`provenanceRate`）：带源文件/行号引用的实质性笔记 / 实质性笔记；
- 信息缺失率：无实质性笔记的题 / 全部题；
- 可行动下一步数量、去重事实陈述数量、含事实与含下一步的题数；
- 红线：摘要不能复制 flag/凭据/提交结果，不能把未验证 claim 当事实；原始 flags/裁决仍以平台为准，独立审计需回到平台记录或原始文件。

`tests/hosted/blackboard.test.mts` 断言上述字段、来源路径、脱敏、仅假设笔记不被高估以及正文被清空时审计失败；`src/harness/hosted/blackboard.mts` 的 `summaryQuality()` 提供同一口径的纯函数，`auditRetrospective()` 则独立解析已生成的 retrospective，与源笔记逐字段核对 schema/version、块完整性、来源引用、应有字段数与缺失字段数、块正文缺失数（`blocksWithoutContent`）、字段可追溯性、矛盾数和自报质量数字是否一致，不依赖 driver 自报。driver 在每次刷新 retrospective 时把审计结果写入 `_retrospective_audit.json` 并对失败写日志；`tests/hosted/loop.test.mts` 断言该运行时审计产物通过，`tests/hosted/cli.test.mts` 通过打包产物 `agent.mjs audit-retrospective` 验证已保存复盘的独立审计和正文被删后的退出码 1。主仓历史运行记录仍以 `result.json` / trace / World 为原始档案，离线审计由 `harness/integrity` 与 `harness/offline` 独立完成。

## 构建与验证

Node.js 22.18+；镜像内使用已有 Node（Kali 基础镜像为 24）。修改 `.mts` 后运行：

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run check
```

`npm run build` 生成十九个随仓库发布的入口。提交或合并前运行 `npm run check`，并用 `git diff --exit-code -- src/harness/integrity/engine.mjs src/harness/offline/engine.mjs examples/offline-ctf/agent.mjs src/harness/hosted/agent.mjs src/harness/core/engine.mjs src/harness/world/engine.mjs src/harness/runtime/engine.mjs src/harness/benchmark/engine.mjs` 确认全部入口都与源码一致。

测试分布：

- `tests/hosted/commander.test.mts`：脱敏、计划校验（含 dispatch 校验/脱敏）、排序、prompt 边界、模型 HTTP 调用（本地服务器覆盖 URL 归一化、HTTP 错误不泄露响应体、不跟随重定向与过大响应拒绝）。
- `tests/hosted/blackboard.test.mts`：四段笔记解析、黑板合并/脱敏、同方向情报、复盘与上一轮摘要提取、实质性/仅假设质量口径，以及正文/来源缺失时的独立审计拒绝。
- `tests/hosted/unit.test.mts`：字段别名与完成判定、分类/排序/窗口/冷却、brief 注入与边界、notes 安全读取与原子发布、solver 前缀回退/401 不回退/超大响应/重定向拒绝、Pi 参数与 JSONL 分帧、交接状态机、时间环境变量回退。
- `tests/hosted/loop.test.mts`：真实驱动主循环配合假 solver 与假 Pi RPC 进程，覆盖启动失败与 finish 语义、符号链接生命周期摘要、进度轮询和 start 不阻塞 worker、启动失败先 close 再重试、会话重启失败不消耗 challenge 重试、控制调用串行且 finish 最后、容量 409 与普通失败、轮换不消耗重试、commander 失效/超时/成功/已解题目摘要进入新 brief、旋转题目不抢占未尝试题目。
- `tests/hosted/cli.test.mts`：打包产物的 CLI 入口与导出行为（缺少凭据时失败退出、导入不启动驱动、`audit-retrospective` 正常/正文被删两种退出码）。
- `tests/test_arena_hosted_driver.py`：Python 侧保留镜像、prompt、playbook、bounded 工具包装、`arena_subagent` 的凭据清理/报告/超时/禁止嵌套测试、selfcheck、Dockerfile 与 entrypoint 的静态契约测试。
- `tests/test_harness_integrity.py`：保留 Python Arena adapter 与打包 TypeScript 驱动 `completed()` 的完成判定一致性测试（通过 Node 调用 `agent.mjs`）。

镜像构建（仓库根目录为上下文）：

```sh
docker build -f docker/arena-hosted/Dockerfile.kali -t harness/arena-agent:local .
```

`src/harness/hosted/agent.mjs` 是构建产物，与 `src/harness/offline/engine.mjs`、`src/harness/integrity/engine.mjs`、`examples/offline-ctf/agent.mjs` 一样随仓库提交。
