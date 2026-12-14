import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {requireValid} from "./input.mts";

type Codec = "base64" | "base32" | "hex" | "binary" | "decimal" | "percent" | "rot13"
  | "reverse" | "html" | "unicode" | "hexEscape" | "ascii85";
export type Step = {codec: Codec; text: string};

function choices(text: string): Codec[] {
  const compact = text.replace(/\s+/g, "");
  const kinds: Codec[] = [];
  if (/^[0-9a-f]+$/i.test(compact) && compact.length % 2 === 0) kinds.push("hex");
  if (/^[01]+$/.test(compact) && compact.length % 8 === 0) kinds.push("binary");
  if (/^[0-9]{1,3}(?:[ ,\s]+[0-9]{1,3})+$/.test(text)) kinds.push("decimal");
  if (/^[a-z0-9_+/-]{4,}={0,2}$/i.test(compact)) kinds.push("base64");
  if (/^[a-z2-7]{4,}={0,6}$/i.test(compact)) kinds.push("base32");
  if (/%[0-9a-f]{2}/i.test(text)) kinds.push("percent");
  if (/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,31});/i.test(text)) kinds.push("html");
  if (/\\u[\da-f]{4}/i.test(text)) kinds.push("unicode");
  if (/\\x[\da-f]{2}/i.test(text)) kinds.push("hexEscape");
  if (text.startsWith("<~") && text.endsWith("~>")) kinds.push("ascii85");
  if (/[a-z]/i.test(text)) kinds.push("rot13");
  if (text.length > 1) kinds.push("reverse");
  return kinds;
}

// One private, short-lived codec process. Only text and fixed codec names cross the pipe.
function openDecoder() {
  const adapter = fileURLToPath(new URL("./decode.py", import.meta.url));
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", adapter], {
    stdio:["pipe","pipe","ignore"], env:{LANG:"C.UTF-8"}, timeout:10000, killSignal:"SIGKILL",
  });
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  const replies = lines[Symbol.asyncIterator]();
  const stopped = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  child.stdin.on("error", () => child.kill("SIGKILL"));
  return {
    async decode(texts: string[]) {
      const rows = texts.map(text => ({text, kinds:choices(text)}));
      child.stdin.write(JSON.stringify(rows) + "\n");
      const reply = await replies.next();
      requireValid(!reply.done, "本地解码器异常退出");
      return validate(rows, JSON.parse(reply.value));
    },
    async close() {
      child.stdin.end();
      const ok = await stopped;
      lines.close();
      requireValid(ok, "本地解码器未正常完成");
    },
  };
}

function validate(rows: {kinds: Codec[]}[], output: unknown): Step[][] {
  requireValid(Array.isArray(output) && output.length === rows.length, "解码批次不完整");
  return rows.map(({kinds}, i) => {
    const values: unknown = output[i];
    requireValid(Array.isArray(values) && values.length === kinds.length, "解码结果不完整");
    return kinds.flatMap((codec, j) => {
      const text: unknown = values[j];
      if (text === null) return [];
      requireValid(typeof text === "string" && Buffer.byteLength(text) <= 4096, "解码输出无效");
      return [{codec, text}];
    });
  });
}

// A batch cache contains transforms only. Verification state always stays per puzzle.
export class Decoder {
  #process?: ReturnType<typeof openDecoder>;
  #cache = new Map<string, Step[]>();
  #requested = 0;

  async transform(texts: string[]): Promise<Step[][]> {
    this.#requested += texts.length;
    const unique = [...new Set(texts)].filter(text => !this.#cache.has(text));
    if (unique.length) {
      this.#process ??= openDecoder();
      const steps = await this.#process.decode(unique);
      unique.forEach((text, i) => this.#cache.set(text, steps[i]!));
    }
    return texts.map(text => this.#cache.get(text)!);
  }

  get stats() {
    return {adapterStarts:Number(Boolean(this.#process)), decodedTexts:this.#cache.size,
      reusedTexts:this.#requested - this.#cache.size};
  }

  async close() {
    await this.#process?.close();
    this.#cache.clear();
  }
}
