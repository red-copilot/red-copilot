# 前沿论文对标审计（2026-10）

本文件把一份 operator 提供的 HTML 审计报告（`red_copilot.html`，未入库）压缩为可追踪的工程
结论，并把缺陷映射到现有 roadmap。审计基准为 commit `db3ef76`；结论只是待验证假设，roadmap
条目才是交付状态的唯一来源。

## 结论

Red-Copilot v2 的信任模型（claim / evidence / verified 分离、宿主侧凭据网关、SQLite WAL +
可重放审计）已经避开多数开源红队框架的低级错误。主要短板集中在三处：

1. **上下文负载盲区**：重启只在固定工具调用次数或绝对 token 增长时触发，而一次
   `nmap -sV -sC` / `ffuf` / `linpeas` 就能把有效上下文推过 40% 拐点。
2. **长程状态与工具面**：Harness 只输出扁平状态，且主镜像缺少浏览器/交互式调试器；困难题
   容易在早期事实遗忘后空转。
3. **对抗隔离**：TSec 模板仍使用 `network: host`、root 容器和 `env_passthrough` 模型密钥；
   主动对抗靶机拿到 Worker RCE 后可以横移。此项涉及网络权限与信任边界，必须先经 maintainer
   复核，不能顺手改。

审计引用的 2025–2026 论文（PentestGPT v2、Intentest、CheckMate、Agentic Red-Team、EnIGMA）
提供的是动机与验收方向，不构成本仓库的运行时依赖。

## 缺陷到 roadmap 的映射

| 缺陷 | 结论 | 落点 | 状态 |
| --- | --- | --- | --- |
| D1 上下文负载盲区 | 需要按窗口比例监控并重启 | `progress.py`、`world/context.py`、Pi 扩展 | RUN-10 已实现 |
| D2 对抗隔离裂缝 | 需要 egress proxy + 窄接口特权 Worker | `pi_container.py`、`network_policy.py`、agent 模板 | EXE-10 阻塞，待复核 |
| D3 非因果扁平状态 | 需要凭据触发的已排除路径重激活 | `world/context.py`、`world/models.py` | WLD-06 已实现 |
| D4 工具面单一 | 浏览器渲染与 IAT 仍缺 | `docker/pi-kali/` | EXE-08 仍 pending |
| D5 竞争会话静态切分 | 预算回收与攻击面认领未做 | `runtime/executors.py`、`world/sqlite.py` | 未立项 |
| D6 评测二值化 | 需要里程碑归因与三次运行稳定性 | `audit.py`、`benchmark/runner.py` | BEN-09 待做 |

## 已实施的 P0 子集（RUN-10）

- `pi.context_window_tokens` 声明模型窗口；`ProgressLedger` 用 provider 上报的
  input + cache-read 计算负载比例。
- 40% 只在 `world.context.txt` 的 `## Run telemetry` 中渲染为事实（上下文负载、连续工具失败
  次数、最近一次验证状态），不新增 steer 通道；Agent 自行决定是否转向。
- 70% 走既有 carry-forward 重启路径；重启后未真正缩小 prompt 的同值不会重复触发。
- 未声明窗口时保留 300 次调用、60% 工具调用预算与 150k 绝对增长三个旧触发器。
- 竞争配置启用 `pi.harness_extension`，单条工具输出落盘阈值从 32k 降到 12k 字符。
- 不引入 Harness 侧难度评分、分支排序或自动 pivot 指令：那会违反 RUN-09 的
  Agent-native 控制律。

## 2026-11 研究对标追加

后续研究报告（`red_copilot_research_comparison_and_roadmap.md`）把两项 P0 落了地：

- **RUN-11 拒答归因**：provider `content_filter`/`safety` 与强文本拒答写成 `model.refusal`，
  运行指标可回放；`pi.max_consecutive_refusals` 是显式 opt-in 的外部上限，默认 0 仍保持
  RUN-09 的预算-only 停止律。
- **WLD-06 重激活**：`Hypothesis.blocked_by` 记录缺失凭据/会话/权限/范围；受信观测出现后，
  匹配的已排除假设进入 `world.context.txt` 顶部 `## Re-opened hypotheses`，不触发任何 steer。
- 观测行新增 `verified` / `confirmed-vuln` / `version-match` / `credential` / `surface`
  可读标签，仅覆盖已有 provenance，不新增评分。

仍未实施的项，按研究优先级落成 roadmap 条目：

| 研究项 | 内容 | 落点 |
| --- | --- | --- |
| P0-1 | 凭据收口、扩展只读挂载、egress proxy | EXE-10（**blocked**，信任边界需复核） |
| P0-2 | 拒答归因与可选拒答上限、异构执行器模板 | RUN-11（已实现）、`zc-offensive.yaml` 注释模板 |
| P0-3 | 凭据触发重激活 + 证据强度标签 | WLD-06（已实现） |
| P1-1 | 只读 `web.render` 与特权 Worker 窄接口拆分 | EXE-08（pending）、EXE-10 |
| P1-2 | 动态预算池、短生命周期重置、兄弟 outbox 防投毒 | PLN-09（pending） |
| P1-3 | 里程碑阶梯、Type A/B/R 归因、三跑 CV、离线预算回放 | BEN-09（pending） |
| P2-1 | 账本 M2 转正与 Docker 五窗口崩溃注入 | RUN-02 outstanding |
| P2-2 | 真实目标的独立 Repro-Verifier | VER-06（pending） |

原始研究稿（`red_copilot_research_comparison_and_roadmap.md`）由 operator 提供、不入库；
本文件与各 roadmap 条目是唯一的可追踪引用。

## 未实施与原因

- **EXE-10**：改 `network: host` 与容器能力属于网络权限/信任边界变更，且当前 TSec 目标依赖
  Worker 的 VPN 路由；没有 egress proxy 时直接移除会让 sweep 失效。按 AGENTS.md 请求复核。
- **D5 / BEN-09 / VER-06**：动态预算池、里程碑归因与独立复现验证都需要新的验收夹具，属于
  P1/P2；先补离线夹具，不能只加提示词。
- **D4 / EXE-08**：浏览器与特权工具拆分仍未通过隔离评审，保持 pending。

## 验收与证据

当前证据在 `tests/test_solver_loop.py`（比例触发、窗口上限、遥测渲染、无窗口兼容、拒答上限）、
`tests/test_models.py`（竞争配置启用窗口、扩展与拒答上限）、`tests/test_pi_adapter.py`
（12k 落盘阈值、拒答分类）、`tests/test_world_context.py` 与 `tests/test_world_hypothesis.py`
（重激活与证据标签）、`tests/test_run_metrics.py`（拒答指标回放）。
审计声称的 71% 失败 token 占比与 15 个零提交用例仍需 BEN-07 的在线复跑才能复核；在那之前
不把它当作本仓库的实测结论。
