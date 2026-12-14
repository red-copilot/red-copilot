import {closeSync, constants, fstatSync, openSync, readSync} from "node:fs";

export type Puzzle = {
  id: string;
  text: string;
  prefix?: string;
  answerSha256?: string;
};

export function requireValid(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown, keys: string[]): Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value), "需要 JSON 对象");
  requireValid(Object.keys(value).every(k => keys.includes(k)), "题包包含不支持的字段");
  return value as Record<string, unknown>;
}

export function parsePuzzles(raw: string): Puzzle[] {
  const batch = record(JSON.parse(raw), ["version", "challenges"]);
  requireValid(batch.version === 1, "仅支持版本 1");
  const items = batch.challenges;
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= 16, "题数须为 1 到 16");
  const used = new Set<string>();
  return items.map(item => {
    const {id, text, prefix, answerSha256} = record(item, ["id","text","prefix","answerSha256"]);
    requireValid(typeof id === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(id) && !used.has(id),
      "题号无效或重复");
    used.add(id);
    requireValid(typeof text === "string" && text.trim() && Buffer.byteLength(text) <= 4096 &&
      !/[\uD800-\uDFFF]/u.test(text), "题面须为 1 到 4096 字节的有效文本");
    const puzzle: Puzzle = {id, text:text.trim()};
    if (prefix !== undefined) {
      requireValid(typeof prefix === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,23}$/.test(prefix),
        "答案前缀格式错误");
      puzzle.prefix = prefix;
    }
    if (answerSha256 !== undefined) {
      requireValid(typeof answerSha256 === "string" && /^[a-f0-9]{64}$/i.test(answerSha256),
        "摘要格式错误");
      puzzle.answerSha256 = answerSha256.toLowerCase();
    }
    return puzzle;
  });
}

export function readPuzzles(path: string, plain = false): Puzzle[] {
  const stdin = path === "-";
  const fd = stdin ? 0 :
    openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stdin) requireValid(fstatSync(fd).isFile(), "仅接受普通文件");
    const data = Buffer.alloc(128 * 1024 + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (n === 0) break;
      used += n;
    }
    requireValid(used < data.length, "题包超过 128 KiB");
    const raw = new TextDecoder("utf-8", {fatal:true}).decode(data.subarray(0, used));
    return parsePuzzles(plain ? JSON.stringify({version:1, challenges:[{id:"text", text:raw}]}) : raw);
  } finally {
    if (!stdin) closeSync(fd);
  }
}
