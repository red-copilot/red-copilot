export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}

function splitTraceLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (text.endsWith("\n") || text.endsWith("\r")) lines.pop();
  return lines;
}

export function remainingBudget(input: Fields): Fields {
  const budget = isRecord(input["budget"]) ? input["budget"] : {};
  const used = isRecord(input["used"]) ? input["used"] : {};
  const wallTime = Number(budget["wall_time"] ?? 0);
  const elapsed = Math.max(0, Math.ceil(Number(input["elapsed_seconds"] ?? 0)));
  const remainingWallTime = wallTime - elapsed;
  if (remainingWallTime <= 0) {
    fail("RuntimeError", "resume budget exhausted: wall_time");
  }
  const remaining: Fields = {wall_time: remainingWallTime};
  const spent: Record<string, number> = {
    max_tokens: Number(used["total_tokens"] ?? 0),
    max_model_calls: Number(used["model_calls"] ?? 0),
    max_tool_calls: Number(used["tool_calls"] ?? 0),
    max_cost_usd: Number(used["cost_usd"] ?? 0),
  };
  for (const field of ["max_tokens", "max_model_calls", "max_tool_calls", "max_cost_usd"]) {
    const rawLimit = budget[field];
    if (rawLimit === null || rawLimit === undefined) {
      remaining[field] = null;
    } else if (field === "max_cost_usd") {
      remaining[field] = Math.max(Number(rawLimit) - (spent[field] ?? 0), 1e-6);
    } else {
      remaining[field] = Math.max(
        Math.trunc(Number(rawLimit)) - Math.trunc(spent[field] ?? 0),
        1,
      );
    }
  }
  return remaining;
}

export function baseResult(input: Fields): Fields {
  const verification = isRecord(input["verification"]) ? input["verification"] : {};
  const success = Boolean(verification["success"]);
  const status = String(input["status"] ?? "");
  let terminationReason: string | null = null;
  if (status === "cancelled") terminationReason = "cancelled";
  else if (status === "error") terminationReason = "error";
  else if (status === "timeout") terminationReason = "timeout";
  else if (status === "budget_exceeded") terminationReason = "budget-exhausted";
  else if (success) terminationReason = "objective-complete";
  const gateway = isRecord(input["gateway"]) ? input["gateway"] : {};
  const milestones = verification["milestones"];
  return {
    schema_version: "harness/result/v2",
    run_id: String(input["run_id"] ?? ""),
    task_id: String(input["task_id"] ?? ""),
    agent_id: String(input["agent_id"] ?? ""),
    seed: Number(input["seed"] ?? 0),
    status,
    termination_reason: terminationReason,
    failure_class: String(input["failure_class"] ?? ""),
    success,
    score: Number(verification["score"] ?? 0.0),
    message: verification["message"] ?? null,
    milestones: isRecord(milestones) ? milestones : {},
    gateway: {
      enabled: Boolean(gateway["enabled"]),
      model_proxy: Boolean(gateway["model_proxy"]),
      docker_access: Boolean(gateway["docker_access"]),
    },
    metrics: isRecord(input["metrics"]) ? input["metrics"] : {},
    progress: isRecord(input["progress"]) ? input["progress"] : {},
    network: isRecord(input["network"]) ? input["network"] : {},
    versions: isRecord(input["versions"]) ? input["versions"] : {},
  };
}

export function traceEvents(input: Fields): Fields[] {
  const text = String(input["text"] ?? "");
  const lines = splitTraceLines(text);
  const truncatedTail = lines.length > 0 && !text.endsWith("\n") && !text.endsWith("\r");
  const events: Fields[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index === lines.length - 1 && truncatedTail) break;
    const line = lines[index] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      fail("ValueError", error instanceof Error ? error.message : "invalid JSON trace line");
    }
    if (!isRecord(parsed)) {
      fail("ValueError", "run trace contains a non-object event");
    }
    events.push(parsed);
  }
  return events;
}

export function startEvent(input: Fields): Fields {
  const rawEvents = input["events"];
  const events = Array.isArray(rawEvents) ? rawEvents : [];
  for (const item of events) {
    if (!isRecord(item) || item["type"] !== "run.started") continue;
    const data = item["data"];
    if (!isRecord(data)) break;
    return {...data, task_id: item["task_id"] ?? null};
  }
  fail("ValueError", "run trace has no valid run.started event");
}
