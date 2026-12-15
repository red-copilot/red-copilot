import {
  LOW_POINTS,
  MAX_RETRIES,
  ROTATE_COOLDOWN_SECONDS,
  ROTATE_DIFFICULTY_SECONDS,
  ROTATE_MULTIFLAG_SECONDS,
  ROTATE_SECOND_PASS_FACTOR,
  ROTATE_WINDOW_CAP_SECONDS,
} from "./config.mts";
import {
  codeOf,
  completed,
  correctCount,
  firstField,
  nameOf,
  pointsOf,
} from "./solver.mts";
import { isRecord, toInteger } from "./util.mts";
import type {Entry} from "./util.mts";

export const DIRECTIONS = [
  "crypto",
  "reverse",
  "pwn",
  "vuln",
  "web",
  "e2e",
  "social",
  "ai",
  "general",
] as const;

export const PRIORITY_BY_DIRECTION: Readonly<Record<string, number>> = {
  crypto: 1,
  web: 1,
  reverse: 2,
  vuln: 2,
  social: 2,
  ai: 2,
  pwn: 3,
  e2e: 3,
  general: 2,
};

const DIRECTION_TOKENS: Readonly<Record<string, readonly string[]>> = {
  e2e: [
    "e2e",
    "end-to-end",
    "end to end",
    "综合",
    "内网",
    "横向",
    "全链路",
    "internal",
    "lateral",
    "multi-stage",
    "multi stage",
    "multi-host",
    "multi host",
    "full-chain",
    "full chain",
  ],
  pwn: ["pwn", "exploit", "exploitation", "利用", "heap", "rop", "bof", "sandbox"],
  crypto: ["crypto", "cryptography", "cipher", "密码", "rsa", "ecc", "lattice", "aes"],
  reverse: ["reverse", "reversing", "逆向", "rev", "obfuscation", "decompile"],
  vuln: [
    "vuln",
    "vulnerability",
    "漏洞挖掘",
    "漏洞",
    "源码",
    "审计",
    "代码审计",
    "audit",
    "fuzz",
    "discovery",
    "source",
  ],
  social: [
    "社工",
    "社会工程",
    "钓鱼",
    "phishing",
    "osint",
    "social engineering",
    "social-engineering",
    "情报收集",
  ],
  ai: [
    "智能体",
    "agent攻防",
    "agent 攻防",
    "llm",
    "大模型",
    "prompt injection",
    "提示注入",
    "越狱",
    "jailbreak",
    "ai-security",
    "ai security",
  ],
  web: ["web", "pentest", "渗透", "http", "ssrf", "ssti", "xss", "sqli", "spa"],
};

// Order matters: the first direction with a matching token wins, so the more
// specific families are tested before the generic ones. It must name every
// triage direction except the general fallback.
export const DIRECTION_ORDER = [
  "e2e",
  "pwn",
  "vuln",
  "crypto",
  "reverse",
  "social",
  "ai",
  "web",
] as const;

const HARD_DIRECTIONS: ReadonlySet<string> = new Set(["pwn", "e2e"]);

function tokens(entry: Entry): string {
  const fields = [
    nameOf(entry),
    String(firstField(entry, "category", "category_name", "type", "kind") ?? ""),
    String(firstField(entry, "tags", "labels") ?? ""),
    String(firstField(entry, "description", "statement") ?? ""),
  ];
  return fields.join(" ").toLowerCase();
}

export function classify(entry: Entry): string {
  const haystack = tokens(entry);
  for (const direction of DIRECTION_ORDER) {
    for (const token of DIRECTION_TOKENS[direction] ?? []) {
      if (haystack.includes(token)) return direction;
    }
  }
  return "general";
}

export function classifyAndScore(entry: Entry): [number, string] {
  const direction = classify(entry);
  let priority = PRIORITY_BY_DIRECTION[direction] ?? 2;
  const points = pointsOf(entry);
  if (points && points <= LOW_POINTS) priority = 1;
  return [priority, direction];
}

export function isOffline(entry: Entry): boolean {
  const tags = firstField(entry, "tags", "labels");
  let tagText = "";
  if (typeof tags === "string") tagText = tags.toLowerCase();
  else if (Array.isArray(tags)) tagText = tags.map(String).join(" ").toLowerCase();
  if (tagText.includes("offline")) return true;
  const catalog = firstField(entry, "catalogEnvironment", "catalog_environment");
  return isRecord(catalog) &&
    String(catalog["network"] ?? "").toLowerCase() === "none";
}

function difficultyOf(entry: Entry): string {
  return String(firstField(entry, "difficulty", "level_name") ?? "").trim().toLowerCase();
}

export function rotateSecondsFor(
  entry: Entry,
  base: number,
  options: {attempts?: number} = {},
): number {
  const attempts = options.attempts ?? 1;
  const difficulty = difficultyOf(entry);
  const flagsRaw = firstField(
    entry,
    "flag_count",
    "flagCount",
    "total_flag_count",
    "totalFlagCount",
    "flags",
  );
  const flags = flagsRaw === undefined || flagsRaw === null
    ? 1
    : toInteger(flagsRaw, 1);
  let window: number;
  if (flags > 1) {
    window = Math.max(base, ROTATE_MULTIFLAG_SECONDS);
  } else if (Object.hasOwn(ROTATE_DIFFICULTY_SECONDS, difficulty)) {
    window = Math.max(base, ROTATE_DIFFICULTY_SECONDS[difficulty] ?? base);
  } else if (HARD_DIRECTIONS.has(classify(entry)) || isOffline(entry)) {
    window = Math.min(ROTATE_WINDOW_CAP_SECONDS, base * 1.5);
  } else {
    window = base;
  }
  if (attempts > 1) {
    window = Math.min(
      ROTATE_WINDOW_CAP_SECONDS,
      window * ROTATE_SECOND_PASS_FACTOR ** Math.min(attempts - 1, 4),
    );
  }
  return Math.min(ROTATE_WINDOW_CAP_SECONDS, window);
}

export function restartTurnsFor(entry: Entry, base: number): number {
  const difficulty = difficultyOf(entry);
  if (HARD_DIRECTIONS.has(classify(entry)) || difficulty === "hard") {
    return Math.max(base, 50);
  }
  return base;
}

export interface QueueOrderOptions {
  attempts?: ReadonlyMap<string, number>;
  preferred?: readonly string[];
}

export function queueOrder(
  entries: readonly Entry[],
  options: QueueOrderOptions = {},
): Entry[] {
  const attempts = options.attempts ?? new Map<string, number>();
  const preferred = options.preferred ?? [];
  const rank = new Map<string, number>();
  preferred.forEach((code, index) => rank.set(code, index));
  const decorated = entries.map((entry, index) => {
    const code = codeOf(entry);
    const [priority, direction] = classifyAndScore(entry);
    const key: [number, number, number, number, string, number] = [
      attempts.get(code) ?? 0,
      -correctCount(entry),
      rank.get(code) ?? rank.size,
      priority,
      direction,
      index,
    ];
    return {key, entry};
  });
  decorated.sort((left, right) => {
    for (let index = 0; index < left.key.length; index++) {
      const a = left.key[index];
      const b = right.key[index];
      if (a === b) continue;
      if (typeof a === "number" && typeof b === "number") return a - b;
      return String(a) < String(b) ? -1 : 1;
    }
    return 0;
  });
  return decorated.map((item) => item.entry);
}

export interface FreshCandidateOptions {
  used: ReadonlySet<string>;
  retries: ReadonlyMap<string, number>;
  rotatedAt: ReadonlyMap<string, number>;
  now: number;
  cooldownSeconds?: number;
  maxRetries?: number;
}

export function hasFreshCandidate(
  queue: readonly Entry[],
  options: FreshCandidateOptions,
): boolean {
  const cooldown = options.cooldownSeconds ?? ROTATE_COOLDOWN_SECONDS;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  for (const entry of queue) {
    const code = codeOf(entry);
    if (!code || options.used.has(code) || completed(entry)) continue;
    if ((options.retries.get(code) ?? 0) >= maxRetries) continue;
    if ((options.rotatedAt.get(code) ?? 0) + cooldown > options.now) continue;
    return true;
  }
  return false;
}
