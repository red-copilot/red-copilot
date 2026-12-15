# TypeScript 离线审计核心

适用于包含 `result.json` 和 `core.db` 的已完成运行。如果同目录有 `core.db-wal`，请保留它。仅有笔记或生命周期文件时，无法复核账本。

## 运行

使用带有 `node:sqlite` 的 Node.js 22.18 或更高版本。在项目根目录或独立包解压目录中运行以下命令。已编译的引擎没有第三方运行时依赖。

```sh
node --disable-warning=ExperimentalWarning src/harness/integrity/engine.mjs /path/to/run
```

安装了 Python 项目的用户也可运行 `harness audit-run /path/to/run`。Python 入口会根据文件选择读取器。只要发现数据库或 WAL，就调用同一份 TypeScript 引擎。旧版仅含 `trace.jsonl` 和结果文件的运行仍由 Python 处理。独立包仅支持 SQLite 账本。

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| 0 | `consistent` | 所检记录和结果一致 |
| 1 | `contradictory` | 链、证据、记账或结果字段存在矛盾 |
| 2 | `incomplete` | 输入缺失、运行未结束、超出限制或检查无法完成 |

Python 适配层仅向子进程传递运行目录和临时目录设置，超时为 30 秒。缺少 Node、脚本缺失、响应结构错误或退出码不匹配时，适配层返回 `incomplete`。直接运行 Node 命令需自行保证运行时已安装。两种入口都不会修复或重写账本。

## 模块职责

- `audit.mts` 读取固定文件，拒绝符号链接输入，检查文件标识及变更，在私有副本上打开 SQLite。三个文件合计最多 64 MiB，最多检查 100,000 个事件。
- `ledger.mts` 检查事件版本、序号、运行标识、生产者、信任等级、内容哈希及前后链接。使用原始规范化载荷保留 Python 浮点数字面量。
- `accounting.mts` 重放预留、释放、计费和对账记录，检查关联消费是否重复计费。
- `evidence.mts` 按命题和引用复核裁决。基准任务的成功结论必须能追溯到成功评估。提交回执本身不足以支持该结论。
- `replay.mts` 校验终止事件以及结果中的状态、成本、分数和提交次数。
- `contract.mts` 定义事件和报告契约。输出使用 `harness/audit/v1`，只含摘要、计数和问题字段，不复述事件载荷。
- 结果字段契约来自 `offline/contract.mts`：`success` 为数字、`score` 为非数值或非有限值、`status` 非字符串、`metrics` 非对象时报告 `invalid_result_field`（错误级，退出码 1），不做隐式类型转换。Python 旧版审计对同一契约返回相同的 `invalid_result_field`，且布尔值与数字不再互相视为相等。

报告只说明本地输入之间的一致性。原始生产者身份及记录真实性需要独立验证。该工具无在线控制、提交或判分权限，不改变 Python 写入路径或 Hosted 驱动。

## 构建和验证

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run check
```

编辑 `.mts` 源文件后运行 `npm run build` 生成随包发布的 `engine.mjs`，并用 `git diff --exit-code -- src/harness/integrity/engine.mjs` 确认构建产物与仓库一致后提交。完整仓库还提供跨语言回归测试。

```sh
python -m pytest tests/test_typescript_contract.py tests/test_typescript_integrity.py tests/test_core_arena.py tests/test_audit.py
```

`tests/test_typescript_contract.py` 是跨语言一致性回归：同一份合法/非法结果分别交给 Python 旧版审计与 TypeScript 离线报告，要求两者接受或拒绝的字段、状态和退出码一致。

当前 TypeScript 行覆盖率（`npm run test:coverage`，整体门槛 95%）：整体 95.24%，`integrity/audit.mts` 94.97%，`integrity/replay.mts` 100%，`integrity/accounting.mts` 100%，`integrity/evidence.mts` 97.27%。
