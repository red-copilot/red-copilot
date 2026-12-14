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

## 复盘已有 Harness 记录

| 命令 | 读取内容 | 输出 |
| --- | --- | --- |
| `npm start --silent -- report DIR` | 单个 `result.json` | 运行标识、已记录的成功状态及资源指标 |
| `npm start --silent -- report --full DIR` | 同一文件 | 可读摘要和完整原始 JSON，可能包含敏感内容 |
| `npm start --silent -- compare DIR_A DIR_B DIR_C` | 各目录的 `result.json` | 已记录的成功、失败、未报告次数及资源统计 |
| `npm start --silent -- audit DIR` | `result.json`、`core.db` 及可选 WAL | [账本一致性报告](typescript-integrity.md) |

`report` 和 `compare` 每次读一个最多 16 MiB 的普通文件，拒绝作为运行目录或结果文件的符号链接。支持本地任务的 `task_id`、基准运行的 `benchmark.type` 与 `benchmark.case_id`、核心账本运行的顶层 `case_id`。例如核心账本的 `metrics.tokens` 和 v2 运行的 `metrics.total_tokens` 都投影为 `total_tokens`。比较只汇总已有字段，不验证来源，也不执行任务。

已安装 Python Harness 时，`harness report DIR` 通过相同的 TypeScript 入口生成完整报告。它需要 Node.js 22.18+，子进程不继承主机环境，超时为 30 秒。只有旧版追踪文件的审计仍由 Python `harness audit-run DIR` 处理。报告和解题命令在成功输出时退出 0，输入或引擎异常退出 2，系统拒绝网络隔离时启动器会以非零状态退出。账本审计沿用 0、1、2 三种退出码。

## 实现与交付

```text
npm start → offline/cli.mts
              ├─ solve   → run.sh → 隔离的 Node.js → ctf/input → ctf/solver → ctf/codecs
              ├─ report  → report.mts → metrics.mts
              ├─ compare → report.mts → metrics.mts
              └─ audit   → integrity/engine.mjs → SQLite 私有副本
```

本地文本解题不访问平台。摘要匹配只说明结果与输入题包提供的摘要相符。原有 Python 运行时和托管驱动继续负责在线生命周期，离线工具不会改写其账本、发起提交或决定平台得分。独立包用于本地练习和复盘，不含线上驱动。

在源码根目录构建和测试，需要 npm 开发依赖以及 GNU tar 打包工具。

```sh
npm ci --ignore-scripts --no-fund --no-audit
npm run check
npm run pack:offline
```

修改 `.mts` 源码后运行 `npm run build`。共用一份 TypeScript 配置和依赖锁文件。CI 检查三个预编译入口与源码是否一致。`dist/harness-offline.tar.gz` 按文件清单打包源码、测试、许可证、示例和预编译文件，排除本地运行目录与配置。
