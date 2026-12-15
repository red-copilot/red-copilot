export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

const PY_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

function pyStrip(value: string): string {
  return value.replace(PY_STRIP, "");
}

function pySplitlines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assistantText(stdout: string): string {
  const chunks: string[] = [];
  for (const rawLine of pySplitlines(stdout)) {
    const line = pyStrip(rawLine);
    if (!line) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || event["type"] !== "message_end") continue;
    const message = event["message"];
    if (!isRecord(message) || message["role"] !== "assistant") continue;
    const content = message["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isRecord(block) && block["type"] === "text") {
        const text = block["text"];
        if (typeof text === "string" && pyStrip(text)) {
          chunks.push(pyStrip(text));
        }
      }
    }
  }
  return chunks.join("\n\n");
}

export function validateSpec(input: {has_pi: boolean; image: string | null}): null {
  if (!input.has_pi) throw new AgentError("sub-agent requires a pi configuration");
  if (!input.image) throw new AgentError("sub-agent requires a container image");
  return null;
}

export function stubTask(input: {
  prompt: string;
  objective: string;
  timeout: number;
}): Record<string, unknown> {
  const description =
    `${input.prompt}\n\nTask:\n${input.objective}\n\n` +
    "Work in the current directory (/workspace).";
  return {
    apiVersion: "harness/v1",
    id: "subagent",
    name: "subagent",
    objective: {description},
    budgets: {wall_time: Math.max(1, Math.ceil(input.timeout))},
  };
}

export function finalizeText(input: {text: string; timed_out: boolean}): string {
  if (!input.timed_out) return input.text;
  return pyStrip(input.text + "\n\n[sub-agent was killed at its time limit]");
}
