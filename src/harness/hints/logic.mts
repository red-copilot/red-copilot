export const HINTS_FILE = "hints.jsonl";
export const MAX_HINT_TEXT_CHARS = 16_000;
export const MAX_HINT_LINE_BYTES = 256 * 1024;
// One poll reads a bounded chunk; the cursor drains the rest on later polls.
export const MAX_POLL_CHUNK_BYTES = 1024 * 1024;

export interface HintRecord {
  id: string;
  text: string;
  created_at: string;
}

export interface AppendPlanInput {
  line_count: number;
  missing_trailing_newline: boolean;
  text: string;
  created_at: string;
}

export interface AppendPlan {
  leading_newline: boolean;
  record: HintRecord;
}

export interface ParseLinesInput {
  lines: readonly string[];
  start_line: number;
}

export interface ParseLinesResult {
  line_number: number;
  records: HintRecord[];
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function sliceChars(value: string, max: number): string {
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join("");
}

function isPySpace(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x1c && code <= 0x20) ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function pyStrip(value: string): string {
  const characters = Array.from(value);
  let start = 0;
  let end = characters.length;
  while (start < end && isPySpace(characters[start] ?? "")) start += 1;
  while (end > start && isPySpace(characters[end - 1] ?? "")) end -= 1;
  return characters.slice(start, end).join("");
}

function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const useDouble = value.includes("'") && !value.includes('"');
    const quote = useDouble ? '"' : "'";
    let escaped = "";
    for (const character of value) {
      if (character === "\\") escaped += "\\\\";
      else if (character === quote) escaped += `\\${quote}`;
      else if (character === "\n") escaped += "\\n";
      else if (character === "\r") escaped += "\\r";
      else if (character === "\t") escaped += "\\t";
      else escaped += character;
    }
    return `${quote}${escaped}${quote}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(pyRepr).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(", ")}}`;
  }
  return String(value);
}

function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  return pyRepr(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hintId(lineNumber: number): string {
  return `hint_${String(lineNumber).padStart(4, "0")}`;
}

export function appendHintPlan(input: AppendPlanInput): AppendPlan {
  return {
    leading_newline: Boolean(input.missing_trailing_newline),
    record: {
      id: hintId(input.line_count + 1),
      text: sliceChars(pyStrip(input.text), MAX_HINT_TEXT_CHARS),
      created_at: input.created_at,
    },
  };
}

export function parseHintLines(input: ParseLinesInput): ParseLinesResult {
  let lineNumber = input.start_line;
  const records: HintRecord[] = [];
  for (const line of input.lines) {
    lineNumber += 1;
    const raw = pyStrip(line);
    if (!raw || charLength(raw) > MAX_HINT_LINE_BYTES) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(payload)) continue;
    const textValue = payload["text"];
    if (typeof textValue !== "string" || !pyStrip(textValue)) continue;
    const identifierSource = pyTruthy(payload["id"])
      ? pyStr(payload["id"])
      : hintId(lineNumber);
    const identifier = sliceChars(identifierSource, 64);
    const text = sliceChars(textValue, MAX_HINT_TEXT_CHARS);
    const createdRaw = payload["created_at"];
    const createdAt = pyTruthy(createdRaw) ? pyStr(createdRaw) : "";
    records.push({id: identifier, text, created_at: createdAt});
  }
  return {line_number: lineNumber, records};
}
