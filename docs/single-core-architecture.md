# 单核心架构：一个核心，而不是多个核心互耦

> 状态：工程决策。日期：2026-12-01。配套决策记录：
> [ADR 0003](adr/0003-single-core-spine.md)。本文回答两个问题：为什么只保留一个核心，
> 以及 `harness.core` 为什么就是那个核心。

## 1. 问题

在收敛之前，仓库里同时存在三套“权威写入路径”：

| 路径 | 位置 | 状态 |
| --- | --- | --- |
| v2 生产路径 | `harness.trace` → `harness.world` → `harness.progress` → `harness.runtime.checkpoint` → `result.json` | 全部 run 入口（`harness run`、`harness tsec`、`harness arena`）都在用 |
| 影子账本 | `harness.ledger` + `harness.kernel.appender`（每个 run 默认多写一份 `ledger.db`，并由 `ledger.project_records` 独立重算预算） | 默认开启，但没有任何读路径消费它 |
| 未接线的动作权威 | `harness.kernel.action`（`ActionAuthority`，1040 行） | 只有测试引用，无生产消费者 |
| 极简核心 | `harness.core`（单一日志 + 三端口 + 一个止损律 + 读模型） | 已实现、已测试，无生产消费者 |

四套机制里有两套完全没人用（影子账本、动作权威），却都各自实现了动作接纳、预算预留、
未知对账和哈希链。这正是“多个核心间耦合”的成本：**同一份因果事实有多个定义，谁权威取决于
调用者读了哪个文件**。预算被 `progress`、`budget` 和内嵌的账本投影分别推导三遍，止损律有两份
实现（`solver_policy` 与 `core.law`），证据/裁决有四套模型（`verification`、`action_verifier`、
`runtime.evidence`、`core.evidence`）。

目标不是“少几个文件”，而是让一条事实只有一个产生者：**一个核心，一条追加式日志，一套
信任分层，一个止损律。**

## 2. 外部研究：为什么“确定性中介 + 最小脚手架”是对的

结论按证据强弱排列。所有论文均为 arXiv 条目，检索日期 2026-12-01。

### 2.1 架构增益常被高估，模型能力才是主因

- **2607.13085, *Baselines Before Architecture*（2026-07）** 在 104 道 XBOW 题上，用同一
  GPT-5 模型对比 Codex / OpenCode / Pi 三个普通编码 agent 与已发表的 MAPTA、PentestGPT V2。
  结论：普通 agent 已解掉相当大比例的题，重复跑“在并集覆盖上可以匹敌甚至超过部分已发表架构
  分数”，换更强模型对同一脚手架的提升很明显。作者建议：**先报模型匹配的普通 agent 基线，
  再声称架构带来了增益。**

  → 对 Harness 的含义：不要在 Harness 里再加编排层来“提高分数”；Harness 的职责是让普通
  强 agent 跑得稳、跑得可审计。

- **2605.21497, *Autonomous LLM Agents & CTFs: A Second Look*（2026-04）** 在 30 道 Web CTF
  上比较了复杂度递增的多种手工架构与 claude-code：claude-code 解出 19/30，与手工架构相当；
  两者失败在同一批题目类别上。作者同时报告角色分工的结构化编排在**一致性**与**成本**上更好。

  → 含义：编排如果有效，收益在“一致性/成本”而非“单次上限”，且属于 Agent 侧的竞争会话设计
  （`ExecutorSpec` 多会话竞争），不属于核心。核心只记账、只裁决。

### 2.2 智能体 = 随机策略 + 确定性中介

- **2608.21423, *Agentic Security: A Systematization*（2026-08）** 把 agentic 安全系统建模为
  “随机 LLM 策略 + 确定性中介层”，并明确指出：**scope 与 budget 的执行不能委托给 system
  prompt，因为 prompt 不约束实际执行的东西。** 其建议的中介职责包括硬性 scope/budget、
  短生命周期子 agent（长会话会随阶段数丢失驻留证据）、两段式裁决级联、以及“不可评估结果”
  不能被当作攻击失败来计入。

  → 这是本项目核心边界的最强理论依据：`core.effect`（接纳 + 预算预留 + unknown）、
  `core.law`（纯外部止损）、`core.evidence`（裁决权威）就是这个中介层。它也解释了为什么
  这些能力必须留在 Harness 而不是搬进提示词。

### 2.3 记忆层不是瓶颈，规划/承诺才是

- **2609.10780, *Big Enough to Break Out*（2026-09）** 对比旧 PentestGPT（Kimi K2.5，人在环）
  与新的自主 Opus 4.8 系统：新系统解掉全部三个目标，旧系统两个没跑完。作者给两个系统都加了
  **覆盖记忆层**，**两个都没有提升**。在可复盘的停滞运行里，问题不是丢了记忆，而是 agent
  有路线证据却“从未把它变成具体的利用假设”——即规划与承诺。

  → 含义：Harness 不应引入向量检索、世界模型或覆盖记忆来补认知；这类消融已经被证明无效。
  `world/` 只提供事实投影，知识保持只读 markdown 由 Agent 自己读。

- **2605.20023, *When Skills Don't Help*（2026-05）** 重析 180 次运行的 MCP 接地 CTF agent，
  四档文档量（591 → 36,001 token）：无技能到全技能只差 8.9 个百分点（p=0.71），六对 Cohen's h
  里五对低于 0.2，时间侧信道场景技能甚至有害。作者的解释是**环境反馈带宽**：当工具层给出严格、
  schema 校验、低延迟的观测时，环境本身已经提供了技能本该提供的纠错信号。

  → 含义：把工程投入放在**收紧工具输出契约与工具延迟**上，而不是往上下文里塞更多知识。
  这与 v2 的“知识目录只读、Harness 不解析”一致，也支持删除核心之外的第二套记账。

### 2.4 可靠性与可审计：预算、终止、证据接地

- **2605.30096, *How Reliable Are AI Attackers Against a Fixed Vulnerable Target?*（2026-05）**
  对固定靶机跑 400 次（4 模型 × 100）：完整利用成功分别为 61/85/56/25。关键观察：
  跨服务凭据复用**只在保留最多对话历史**的配置里出现；Claude 的“拒绝”其实是上游 529 错误
  截断（91/1135 次 API 调用），被早期草稿误判为安全拒绝；不同模型的主要失败模式是
  “过早完成”和“迭代预算耗尽”。

  → 含义：① 必须把基础设施故障与 provider 拒绝分开（否则止损律会因上游抖动提前停机）；
  ② 预算必须是**派发前预留**的真实上限，而不是事后软统计；③ 终止策略要按模型调，不能一套打天下。

- **2609.22664, *From Capability to Assurance in Autonomous Penetration-Testing Harnesses*
  （2026-09）** 提出五项应在 harness 而非模型中强制执行的“保证属性”（证据接地、scope 执行、
  可审计性等），并把 PentestGPT、Cochise、MAPTA、PentestJudge 放进同一框架对照。

  → 含义：这些正是 v2 已经在做（`verification` 三层信任、`audit`、`network_policy`），也是
  `core.evidence` 把 Claim / Observation / Evidence / Verdict 分成四个生产者类型的原因。
  收敛时必须保留它们，只保留一套实现。

### 2.5 与项目设计文档的关系

`docs/agent-architecture-v2.md` 已确立“Harness 供给环境与信任，模型拥有认知”。本文不改变这条
原则，只补齐它缺的一半：**供给信任的那一层自己也只应有一个实现。** 之前的问题是 Harness
供给侧内部出现了四套并行记账，其中两套无人消费。

## 3. 目标架构

```text
                     ┌───────────────────────────────┐
   Agent (Pi RPC)    │  Agent 侧认知：笔记 / 知识 / 规划  │
        │            └───────────────────────────────┘
        │ AgentEvent（不可信）
        ▼
  ┌──────────────────────────────────────────────────────┐
  │ harness.core —— 唯一核心                              │
  │                                                      │
  │  core.events    信封、信任分层、内容哈希               │
  │  core.log       单写者追加日志、序号、哈希链、replay    │
  │  core.effect    租约、动作接纳、预算预留、settle/unknown│
  │  core.evidence  Claim / Observation / Evidence / Verdict│
  │  core.law       Bounds -> Decision（唯一止损律）        │
  │  core.view      确定性、有界的事实投影                  │
  │  core.loop      ingest / admit / close / stop          │
  └──────────────────────────────────────────────────────┘
        │ 投影（可删除、可重建）
        ▼
  world.context.txt · result.json · 审计读模型
```

规则：

1. **`harness.core` 只依赖标准库和它自己。** 适配器可以依赖核心，核心不能反向依赖
   （`tests/test_core_boundaries.py` 强制）。
2. **日志是唯一写者。** Agent 生产者只能写 claim 层，所以 Agent 文本、工具退出码和提交候选
   不会因为“被记录下来”就升级成 observation、evidence 或 verdict。
3. **动作先接纳后派发。** 崩溃把在途动作变成显式 `unknown`，在它被对账前同一个意图摘要不会
   再次被接纳。
4. **只有授权裁决能关闭目标。** 没有证据、缺观测或证据互相矛盾都得到 `inconclusive`。
5. **止损只来自外部边界。** 取消、已授权的目标裁决、不安全的 unknown、截止时间、预算耗尽、
   provider 拒绝上限。没有任何认知输入。
6. 其余一切（World 投影、trace、结果、审计、checkpoint）都是可重建投影。

## 4. 为什么删除的是 `kernel` 与 `ledger`，而不是 `core`

| 候选 | 是否保留 | 理由 |
| --- | --- | --- |
| `harness.core` | 保留，唯一核心 | 纯标准库、单日志、四端口无重叠职责、已覆盖负例；且不反向依赖 Harness |
| `harness.kernel.appender` + `harness.ledger` | 删除 | 影子账本无任何读路径消费；它内嵌的 `project_records` 预算推导是第三套预算实现 |
| `harness.kernel.action` | 删除 | `ActionAuthority` 与 `core.effect` 职责完全重叠，且从未被生产路径接入 |
| v2 记账（`trace` + `world` + `progress` + `checkpoint`） | 暂时保留 | Arena 之外仍有 `harness run` / `harness tsec` 依赖它；先迁移 CTF 路径，避免一次触碰全部信任边界 |

## 5. CTF/Arena 路径如何接到唯一核心

比赛路径（`harness arena`）是第一个迁移目标，因为它是唯一有真实评分信号、且只需要单题闭环的
入口。

```text
harness arena
  └─ benchmark.arena_runner.run_arena
       └─ benchmark.core_arena.run_case_core
            ├─ adapter.provision          平台靶机（外部）
            ├─ Pi RPC session             Agent（不可信）
            ├─ benchmark.core_session     把 AgentEvent 映射到核心事件
            │    tool.call   → action.intent（接纳 + 预留）
            │    tool.result → settle / unknown
            │    model.usage → budget.charged
            │    settled     → 轮次边界
            ├─ SubmissionInbox            Agent 写入的提交候选（claim 层）
            ├─ adapter.submit            平台接受/拒绝
            ├─ adapter.evaluate          → Observation（harness.evaluator）
            │                              → Evidence → VerdictAuthority
            │                              → 只有 verified 关闭目标
            └─ adapter.teardown          幂等收尾
```

信任分层在比赛路径上的具体映射：

| 层 | 谁产生 | 例子 |
| --- | --- | --- |
| Claim | Agent | 自述“我拿到了 flag”、工具退出码、提交候选 |
| Observation | Harness / 平台 | 评测器返回的 `correct_flag_count`、提交被接受 |
| Evidence | 授权评测器 | 把“该题完成”绑定到那次独立观测 |
| Verdict | `VerdictAuthority` | `verified` / `refuted` / `inconclusive` |

这把 `2609.22664` 的“证据接地必须由 harness 强制”和 `2608.21423` 的“确定性中介”落到了
可执行的代码结构上：Agent 能说的最多是 claim，能不能算数由平台观测与授权裁决决定。

### 已知边界（本切片不做）

- Arena 路径每次 case 仍是**单 executor**；同题多会话竞争（`ExecutorSpec`）继续留在 v2
  基准路径，后续独立切片迁移。
- `src/harness/hosted/agent.mjs`（由 `src/harness/hosted/` 的 TypeScript 源码打包）是平台托管的独立可部署驱动，不导入 `harness` 包，**不属于**
  本次核心收敛范围；它有自己的 PID 1 驱动，其状态不进入核心日志。
- `harness run` 与 `harness tsec` 继续走 v2 写路径；迁移它们是后续切片，各自需要独立的
  故障注入验收。

## 6. 验收

- 唯一性：`harness.core` 之外不存在第二套动作接纳、预算预留或止损律实现。
- 边界：核心只依赖标准库；控制脊的冻结集合显式包含核心，删除的子系统不会经由别名复活。
- 行为：Arena 用例在“提交被平台接受”后产生 observation → evidence → verdict 并停机；
  无独立观测时保持 `inconclusive` 且不结束；预算耗尽与取消都通过同一条止损律停机。
- 负例：Agent 文本不能成为 verdict 依据；未授权 producer 触发 `TrustViolation`；崩溃后
  同一意图不会被静默重放。

相关文档：[architecture.md](architecture.md)、[agent-architecture-v2.md](agent-architecture-v2.md)、
[arena.md](arena.md)、[adr/0003-single-core-spine.md](adr/0003-single-core-spine.md)。
