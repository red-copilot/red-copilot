/** A projection of saved measurements. Nothing here issues a verdict. */
export const TEXT_MEASUREMENT = "harness/offline-ctf/v1";
export type Fields = Record<string, unknown>;
export type SavedResult = Fields & {run_id:string; metrics?:Fields | null};

export function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class ReportError extends Error {}

function metric(value: unknown, kind: "count" | "measurement" = "count"): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 ||
      value > Number.MAX_SAFE_INTEGER || (kind === "count" && !Number.isInteger(value))) {
    throw new ReportError("Invalid numeric metric");
  }
  return value;
}

function id(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || /\p{C}/u.test(value)) {
    throw new ReportError("Missing or invalid run or task identity");
  }
  return value;
}

export function validateResult(result: unknown): asserts result is SavedResult {
  if (!record(result)) throw new ReportError("Expected a saved run");
  id(result.run_id);
  if (result.metrics != null && !record(result.metrics)) throw new ReportError("Invalid metrics object");
}

export function summarize(result: SavedResult) {
  const m = result.metrics ?? {};
  const success = result.success ?? null;
  if (success !== null && typeof success !== "boolean") throw new ReportError("Invalid success field");
  if (result.schema_version === TEXT_MEASUREMENT) {
    const total = metric(result.total), verified = metric(result.verified);
    if (!total || total > 16 || verified === null || verified > total ||
        (success !== null && success !== (verified === total))) {
      throw new ReportError("Invalid local digest counts");
    }
    return {
      run_id:result.run_id, success, total, verified,
      duration_ms:metric(m.duration_ms, "measurement"),
      total_tokens:metric(m.total_tokens),
      cost_usd:metric(m.cost_usd, "measurement"),
    };
  }
  const core = Object.hasOwn(result, "case_id");
  return {
    run_id:result.run_id,
    success,
    duration_ms:metric(core ? result.duration_ms : m.duration_ms, "measurement"),
    total_tokens:metric(core ? m.tokens : m.total_tokens),
    cost_usd:metric(m.cost_usd, "measurement"),
    submissions_attempted:metric(core ? result.submissions_attempted : m.submissions_attempted),
    tool_calls:metric(m.tool_calls),
    tool_failures:metric(m.tool_failures),
    context_tokens_final:metric(m.context_tokens_final),
  };
}

function identity(result: Fields) {
  if (result.benchmark !== undefined) {
    if (!record(result.benchmark) || result.case_id !== undefined || result.task_id !== undefined) {
      throw new ReportError("Ambiguous benchmark identity");
    }
    return ["benchmark", id(result.benchmark.type), id(result.benchmark.case_id)];
  }
  if (result.case_id !== undefined && result.task_id !== undefined) {
    throw new ReportError("Ambiguous task identity");
  }
  if (result.case_id !== undefined) return ["core", id(result.case_id)];
  const scope = result.schema_version === TEXT_MEASUREMENT ? "offline-text" : "local";
  return [scope, id(result.task_id)];
}

function distribution(values: (number | null)[]) {
  const present = values.filter(v => v !== null);
  const samples = present.length;
  if (!samples) return {samples, mean:null, cv:null};
  // Welford's recurrence avoids subtracting nearly equal squared terms.
  let mean = 0, m2 = 0;
  for (const [i, x] of present.entries()) {
    const delta = x - mean;
    mean += delta / (i + 1);
    m2 += delta * (x - mean);
  }
  const cv = samples >= 3 && mean > 0 ? Math.sqrt(m2 / samples) / mean : null;
  return {samples, mean, cv};
}

export function compare(results: Iterable<SavedResult>) {
  const rows: ReturnType<typeof summarize>[] = [];
  const seen = new Set<string>();
  let task: string | undefined;
  for (const result of results) {
    if (rows.length === 32) throw new ReportError("Expected 2 to 32 runs");
    const key = JSON.stringify(identity(result));
    task ??= key;
    if (key !== task) {
      throw new ReportError("Cannot compare different tasks");
    }
    const row = summarize(result);
    if (seen.has(row.run_id)) throw new ReportError("Duplicate run ID");
    seen.add(row.run_id);
    rows.push(row);
  }
  if (rows.length < 2) throw new ReportError("Expected 2 to 32 runs");
  return {
    runs:rows.length,
    reported_successes:rows.filter(row => row.success === true).length,
    reported_failures:rows.filter(row => row.success === false).length,
    unreported:rows.filter(row => row.success === null).length,
    duration_ms:distribution(rows.map(row => row.duration_ms)),
    total_tokens:distribution(rows.map(row => row.total_tokens)),
    cost_usd:distribution(rows.map(row => row.cost_usd)),
  };
}
