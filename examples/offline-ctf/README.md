# 离线 CTF 文本解题器

本地文本解题器由 TypeScript 实现。输入校验、12 种文本变换、逐层查找、去重和摘要核对都在同一个 Node.js 进程内完成。它不读取模型配置、不下载附件、不访问比赛平台，也不提交答案。线上执行仍由原有 Python 运行时负责。

## 直接运行

需要 Linux、可用的用户和网络命名空间，以及 `/usr/bin` 下的 unshare 和 Node.js 22.18+。发行包已含编译产物和示例，不需要 npm 安装或 API 密钥。请使用 `run.sh` 启动。脚本创建隔离网络环境，创建失败时会退出。直接启动 `agent.mjs` 不会创建网络命名空间。

```sh
./run.sh --demo
printf '%s\n' 'synt{grfg}' | ./run.sh --text -
./run.sh --text puzzle.txt > answers.json
./run.sh demo.json > report.json
./run.sh --measure --demo > result.json
```

示例题包应返回 `total=6` 和 `verified=6`。第二个命令输出候选答案 `flag{test}`。每个文本文件可放一段编码文本。一次运行可用 JSON 传入多题，命令行参数 `-` 表示从标准输入读取 JSON。结果写到标准输出，保存时请使用不同的文件名，避免覆盖输入。

```json
{
  "version": 1,
  "challenges": [
    {"id": "one", "text": "synt{grfg}"},
    {"id": "two", "text": "LOCAL&#123;hello&#125;", "prefix": "LOCAL"}
  ]
}
```

默认识别 `flag{…}`、`CTF{…}` 和以 CTF 结尾的常见前缀。自定义 `prefix` 区分大小写。可选的 `answerSha256` 是完整答案按 UTF-8 编码后的 SHA-256 十六进制摘要，包含前缀和花括号，不含末尾换行。具体样例见 `demo.json`。

## 查看结果

| 字段或状态 | 含义 |
| --- | --- |
| verified | 与输入提供的摘要一致，未向平台确认 |
| candidate | 找到一个候选，未提供摘要 |
| ambiguous | 同一层有多个不同候选，未提供摘要 |
| mismatch | 找到了候选，但没有一个与摘要一致 |
| unsolved | 当前范围内没有找到候选 |
| limited | 到达层数、文本数或候选展示上限 |
| steps | 产生该候选的有序变换列表 |
| stats | 外部解码器启动次数（现为 0）、不同输入文本数与缓存复用次数 |

正常生成报告时退出码为 0，包括未解出的情况。输入错误或解码器异常时程序返回 2，启动环境缺失时脚本返回非零。默认报告含候选明文，请妥善保管。

在题包参数前加 `--measure` 可仅输出本地统计。测量记录包含题包摘要和随机运行标识，省略题面和候选答案。只要有一题没有答案摘要，整批的 `success` 就是 `null`。参见[离线运行和比较](../../docs/typescript-offline.md)。

## 范围和限制

- 支持 Base64（含 URL 安全变体）、Base32、带 Adobe 标记的 ASCII85、十六进制、二进制字节、十进制字节、百分号编码、HTML 实体、Unicode 转义、十六进制字节转义、ROT13 和文本反转。
- 每批 1 至 16 题，合计最多 128 KiB。单题最多 4096 字节，每题最多 5 层、48 个不同文本、展示 8 个候选。转换结果只在这一批内共享，题号、答案摘要和判定分开保存。
- 仅处理 UTF-8 文本和指定的编码形式。没有通用推理模型，不能处理所有类型的 CTF 题。题包不能指定程序、插件、文件路径或网络目标。
- 运行时无需安装 npm 包。HTML 实体解码使用已打包的 `entities`，见 [许可证](entities-LICENSE)。在仓库根目录运行 `npm ci --ignore-scripts` 和 `npm run check` 构建并验证。也可在本目录直接运行 `node --test tests/*.test.mjs`。
