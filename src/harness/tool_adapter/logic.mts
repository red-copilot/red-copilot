export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(): never {
  const error = new Error("cannot safely deduplicate calls from a malformed event log");
  error.name = "ValueError";
  throw error;
}

export function parseSeenCallIds(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      malformed();
    }
    if (!isRecord(event) || !isRecord(event["data"])) continue;
    if (event["type"] !== "tool.call") continue;
    const callId = event["data"]["tool_call_id"];
    if (typeof callId === "string" && callId) seen.add(callId);
  }
  return [...seen];
}
