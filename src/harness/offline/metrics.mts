/** A projection of saved measurements. Nothing here issues a verdict. */
export const TEXT_MEASUREMENT = "harness/offline-ctf/v1";
export type Fields = Record<string, unknown>;
type SavedResult = Fields & {run_id:string; metrics?:Fields | null};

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

function validateResult(result: unknown): asserts result is SavedResult {
  if (!record(result)) throw new ReportError("Expected a saved run");
  id(result.run_id);
  const version = result.schema_version;
  if (version != null && version !== TEXT_MEASUREMENT &&
      version !== "harness/result/v1" && version !== "harness/result/v2") {
    throw new ReportError("Unsupported result version");
  }
  if (result.metrics != null && !record(result.metrics)) throw new ReportError("Invalid metrics object");
}

function summarize(result: SavedResult) {
  const m = result.metrics ?? {};
  const success = result.success ?? null;
  if (success !== null && typeof success !== "boolean") throw new ReportError("Invalid success field");
  if (result.schema_version === TEXT_MEASUREMENT) {
    const total = metric(result.total), verified = metric(result.verified);
    if (!total || total > 16 || verified === null || verified > total ||
        (success === true) !== (verified === total)) {
      throw new ReportError("Invalid local digest counts");
    }
    const duration_ms = metric(m.duration_ms, "measurement");
    if (duration_ms === null || m.total_tokens !== 0 || m.cost_usd !== 0) {
      throw new ReportError("Invalid local measurement");
    }
    return {run_id:result.run_id, success, total, verified, duration_ms, total_tokens:0, cost_usd:0};
  }
  const core = Object.hasOwn(result, "case_id");
  const attempts = metric(core ? result.submissions_attempted : m.submissions_attempted);
  const first = metric(m.first_submission_ms);
  const fraction = metric(m.submitted_at_fraction, "measurement");
  if ((fraction !== null && (fraction > 1 || first === null)) ||
      (attempts === 0 && first !== null)) {
    throw new ReportError("Inconsistent submission timing");
  }
  const calls = metric(m.tool_calls), failures = metric(m.tool_failures);
  if (calls !== null && failures !== null && failures > calls) {
    throw new ReportError("Tool failures exceed calls");
  }
  metric(m.tool_time_ms);
  metric(m.refusal_count);
  return {
    run_id:result.run_id,
    success,
    duration_ms:metric(core ? result.duration_ms : m.duration_ms, "measurement"),
    total_tokens:metric(core ? m.tokens : m.total_tokens),
    cost_usd:metric(m.cost_usd, "measurement"),
    submissions_attempted:attempts,
    tool_calls:calls,
    tool_failures:failures,
    context_tokens_final:metric(m.context_tokens_final),
  };
}

function identity(result: Fields) {
  if (result.schema_version === TEXT_MEASUREMENT) {
    const digest = id(result.task_id);
    if (result.benchmark !== undefined || result.case_id !== undefined || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new ReportError("Invalid local text measurement identity");
    }
    return ["offline-text", digest];
  }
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
  if (result.task_id !== undefined) return ["local", id(result.task_id)];
  // Older single-run reports may have no task identity. They cannot be compared.
  return null;
}

/** All renderers consume the same validated projection, including --full. */
export function projectResult(result: unknown) {
  validateResult(result);
  return {result, task:identity(result), summary:summarize(result)};
}

export type Projection = ReturnType<typeof projectResult>;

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

export function compare(results: Iterable<Projection>) {
  const rows: Projection["summary"][] = [];
  const seen = new Set<string>();
  let task: string | undefined;
  for (const {task:identity, summary:row} of results) {
    if (rows.length === 32) throw new ReportError("Expected 2 to 32 runs");
    if (!identity) throw new ReportError("Cannot compare runs without a task identity");
    const key = JSON.stringify(identity);
    task ??= key;
    if (key !== task) {
      throw new ReportError("Cannot compare different tasks");
    }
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
