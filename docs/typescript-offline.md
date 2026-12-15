# TypeScript 离线核心

从仓库根目录或独立包的 `harness-offline/` 目录运行。Node.js 22.18+ 可直接执行随包发布的程序，无需 Python、模型密钥或运行时下载。文本解题需要 Linux、`/usr/bin/node` 和 `/usr/bin/unshare`，系统须允许创建用户及网络命名空间。审计需要 `node:sqlite`。

## 先跑六道文本题

```sh
npm start --silent -- solve --demo
printf '%s\n' 'synt{grfg}' | npm start --silent -- solve --text -
```

第一条命令应得到 `total=6`、`verified=6` 和 `stats.adapterStarts=0`。第二条只会给出候选答案，因为没有提供答案摘要。默认输出含候选明文。详见[题包格式与限制](../examples/offline-ctf/README.md)。

## 对比三次运行

```sh
set -eu
root=$(mktemp -d)
for n in 1 2 3; do
  mkdir "$root/$n"
  npm start --silent -- solve --measure --demo > "$root/$n/result.json"
done
npm start --silent -- report "$root/1"
npm start --silent -- compare "$root/1" "$root/2" "$root/3"
```

`--measure` 生成 `harness/offline-ctf/v1` 本地测量记录。每次生成独立的 `run_id`，对校验、整理后的有序题包计算 SHA-256 作为 `task_id`。计时只覆盖求解函数，单位为毫秒，不含进程启动、读文件和写报告。无模型调用，Token 和费用均为零。没有提供全部题目的答案摘要时，批次 `success` 留空。测量记录不含候选答案和原始题面。

`compare` 每次读取 2 至 32 个目录。不同任务或重复运行标识会使比较失败。每项指标独立计算有效样本数 `samples`、均值 `mean` 和变异系数 `cv`。缺失值不计入均值。有效样本至少三个且均值为正时，`cv` 等于总体标准差除以均值，其余情况为 `null`。例如示例的零费用会得到 `mean=0` 和 `cv=null`。使用相同的机器、题包和运行配置进行比较，程序只检查任务与运行标识。

## 核对导出的事件 CSV

```sh
npm start --silent -- events /path/to/run-events.csv
```

`events` 以流式方式读取本地 UTF-8 文件，五列依次为时间、事件类型、关联题目、题目编码、附加信息。支持 BOM、带引号的逗号和换行。只使用时间、事件类型和题目编码，输出中省略题名、编码和附加信息。输入限制为 16 MiB、10 万条事件，单条记录的解析限制为 64 KiB，不把整个 CSV 载入内存。中位数使用平均 O(n) 的选择算法，不再全量排序。解析使用随包发布的 [csv-parse](../src/harness/offline/csv-parse-LICENSE)。

- 文件应从任务开始事件起按时间排序。时间倒序、同一编码重复启动但未关闭、没有对应启动的关闭记录都会使检查退出 2，避免错误配对。
- `window_seconds` 是首尾事件的间隔。只有出现任务结束事件，`end_recorded` 才为真。缺失关闭事件的区间单列在 `open_at_cutoff` 和 `open_observed_seconds`，不参与已闭合区间的中位数或最长时长。
- `closed_seconds` 只累计启动和关闭配对完整的区间，并发时可能大于首尾间隔。`duration` 同时给出精确 600 秒、570 至 630 秒和超过 630 秒的数量。这些是统计区间，不能用于推断运行配置。
- `restarts` 按相同题目编码的关闭到下次启动计算间隔。`count` 统计重启总次数，`subjects_restarted` 统计至少重启过一次的编码数。`within_30s` 包含恰好 30 秒的记录。该事件序列不记录调度原因和环境身份。
- `subjects_with_score` 统计至少出现一次得分事件的编码数。`without_score` 仅覆盖在日志中启动过、没有任何得分记录的题目。两者均不表示平台的最终解题数。

## 复盘已有 Harness 记录

| 命令 | 读取内容 | 输出 |
| --- | --- | --- |
| `npm start --silent -- report DIR` | 单个 `result.json` | 运行标识、已记录的成功状态及资源指标 |
| `npm start --silent -- report --full DIR` | 同一文件 | 可读摘要和完整原始 JSON，可能包含敏感内容 |
| `npm start --silent -- compare DIR_A DIR_B DIR_C` | 各目录的 `result.json` | 已记录的成功、失败、未报告次数及资源统计 |
| `npm start --silent -- audit DIR` | `result.json`、`core.db` 及可选 WAL | [账本一致性报告](typescript-integrity.md) |

保存结果的字段契约集中在 `src/harness/offline/contract.mts`，供报告、比较与账本审计共用：`success` 必须是布尔值或缺失/`null`（数字 `1` 不是 `true`），`score` 必须是有限数值，`status` 必须是字符串，`metrics` 必须是对象。Python 旧版追踪审计也执行同一字段契约与布尔/数值严格比较。

`report` 和 `compare` 每次读一个最多 16 MiB 的普通文件，拒绝作为运行目录或结果文件的符号链接。支持本地任务的 `task_id`、基准运行的 `benchmark.type` 与 `benchmark.case_id`、核心账本运行的顶层 `case_id`。例如核心账本的 `metrics.tokens` 和 v2 运行的 `metrics.total_tokens` 都投影为 `total_tokens`。摘要、完整报告、比较都先检查记录版本、任务标识与关键计数。未知版本、冲突标识或相互矛盾的计数会退出 2。缺少任务标识的旧记录可以单独查看，不能参与比较。比较只汇总已有字段，不验证来源，也不执行任务。

已安装 Python Harness 时，`harness report DIR` 通过相同的 TypeScript 入口生成完整报告。它需要 Node.js 22.18+，子进程不继承主机环境，超时为 30 秒。只有旧版追踪文件的审计仍由 Python `harness audit-run DIR` 处理。报告和解题命令在成功输出时退出 0，输入或引擎异常退出 2，系统拒绝网络隔离时启动器会以非零状态退出。账本审计沿用 0、1、2 三种退出码。

## 实现与交付

```text
npm start → offline/cli.mts
              ├─ solve   → run.sh → 隔离的 Node.js → ctf/input → ctf/solver → ctf/codecs
              ├─ events  → events.mts → CSV 事件汇总
              ├─ report  → report.mts → metrics.mts
              ├─ compare → report.mts → metrics.mts
              └─ audit   → integrity/engine.mjs → SQLite 私有副本
```

本地文本解题不访问平台。摘要匹配只说明结果与输入题包提供的摘要相符。Python 运行时继续负责本地在线生命周期；Arena 托管驱动由独立的 TypeScript 入口负责（见 [typescript-hosted.md](typescript-hosted.md)），离线工具不会改写其账本、发起提交或决定平台得分。独立包用于本地练习和复盘，不含线上驱动。

在源码根目录构建和测试，需要 npm 开发依赖以及 GNU tar 打包工具。

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run check
npm run test:coverage
npm run pack:offline
```

`npm run test:coverage` 运行全部 TypeScript 测试并要求整体行覆盖率不低于 95%。`npm run build` 同时刷新 `src/harness/typescript-sources.json`（源码与五个预编译入口的哈希清单），`tests/test_typescript_contract.py` 在 Python 套件中校验清单与仓库文件一致。

修改 `.mts` 源码后运行 `npm run build`，并用 `git diff --exit-code -- src/harness/integrity/engine.mjs src/harness/offline/engine.mjs examples/offline-ctf/agent.mjs src/harness/hosted/agent.mjs src/harness/core/engine.mjs src/harness/world/engine.mjs src/harness/runtime/engine.mjs src/harness/benchmark/engine.mjs` 确认预编译入口与源码一致（当前为八个入口：integrity、offline、ctf、hosted、core、world、runtime、benchmark）。共用一份 TypeScript 配置和依赖锁文件。`dist/harness-offline.tar.gz` 按文件清单打包源码、测试、许可证、示例和预编译文件，排除本地运行目录与配置。
