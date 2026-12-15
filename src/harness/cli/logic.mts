/** Pure command decisions, validation, aggregation and message formatting for ``harness.cli``. */

export type Fields = Record<string, unknown>;

export interface ExitPlan {
  code: number;
  message: string | null;
}

export interface HintOutput {
  id: string;
  created_at: string;
  file: string;
}

export interface GatewayConfigInput {
  enabled: boolean;
  policy: string | null;
  model_upstream: string | null;
  model_api_key: string | null;
  input_price: number;
  output_price: number;
}

export interface GatewayConfigPlan {
  policy_path: string | null;
  model_upstream: string | null;
  model_api_key: string | null;
  input_price_per_million_usd: number;
  output_price_per_million_usd: number;
}

export interface RunResultProjection {
  success?: unknown;
  score?: unknown;
  status: string;
}

export interface RunEnvelope {
  attempts: number;
  successes: number;
  success_rate: number;
  mean_score: number;
}

export interface RunResultPlan extends ExitPlan {
  single: boolean;
  envelope: RunEnvelope | null;
}

export interface TsecBudgetInput {
  wall_time: number;
  max_tokens: number | null;
  max_model_calls: number | null;
  max_tool_calls: number | null;
  max_cost_usd: number | null;
}

export interface TsecBudget {
  wall_time: number;
  max_tokens: number | null;
  max_model_calls: number | null;
  max_tool_calls: number | null;
  max_cost_usd: number | null;
}

export interface ArenaCaseInput {
  id: string;
  domain: unknown;
  name: unknown;
  offline: unknown;
}

export interface ArenaPlanInput {
  competition: {id: unknown; name: unknown; status: unknown};
  model_guard: {ok: boolean; detail: string};
  challenges: readonly string[];
  cases: readonly unknown[];
}

export interface GcScanPlan {
  stdout: string;
  stderr: string;
  apply: boolean;
}

export interface GcRemovedInput {
  outcomes: readonly {path: string; removed: boolean; strerror: string | null}[];
}

export interface ArenaErrorInput {
  kind: string;
  message?: string;
  kind_detail?: string;
  detail?: string;
  platform?: boolean;
}

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyError";
  }
}

export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const DEFAULT_SUBAGENT_AGENT = "agents/examples/pi.yaml";
export const TSEC_BUDGET_WARNING =
  "warning: token, model-call, tool-call and cost budgets are no longer enforced; " +
  "only --wall-time bounds a run, and it is a soft deadline " +
  "followed by a finalize grace window";
export const RESUME_RUN_CONFLICT =
  "--resume-run cannot be combined with --resume-world or --repeat";

const AUDIT_EXIT_CODES: Readonly<Record<string, number>> = {
  consistent: 0,
  contradictory: 1,
  incomplete: 2,
};

const PY_SPACE =
  "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

function pyStrip(value: string): string {
  return value.replace(PY_STRIP, "");
}

function pyText(value: string | null): string {
  return value === null ? "None" : value;
}

export function subagentAgentPath(input: {
  explicit: string | null;
  environment: string | null;
}): string {
  return input.explicit ?? input.environment ?? DEFAULT_SUBAGENT_AGENT;
}

export function subagentExitCode(returncode: number, timedOut: boolean): number {
  return returncode === 0 && !timedOut ? 0 : 1;
}

export function hintDirectoryError(input: {
  run_dir: string;
  is_symlink: boolean;
  is_dir: boolean;
}): string | null {
  if (input.is_symlink || !input.is_dir) return `not a run directory: ${input.run_dir}`;
  return null;
}

export function hintTextError(text: string): string | null {
  return pyStrip(text).length === 0 ? "hint text is empty" : null;
}

export function hintWriteError(message: string): string {
  return `cannot write hint inbox: ${message}`;
}

export function hintOutput(input: {id: string; created_at: string}): HintOutput {
  return {id: input.id, created_at: input.created_at, file: "hints.jsonl"};
}

export function auditExitCode(status: string): number {
  if (!Object.hasOwn(AUDIT_EXIT_CODES, status)) {
    throw new KeyError(`'${status}'`);
  }
  return AUDIT_EXIT_CODES[status]!;
}

export function gatewayConfigPlan(input: GatewayConfigInput): GatewayConfigPlan | null {
  if (!input.enabled) return null;
  return {
    policy_path: input.policy,
    model_upstream: input.model_upstream,
    model_api_key: input.model_api_key,
    input_price_per_million_usd: input.input_price,
    output_price_per_million_usd: input.output_price,
  };
}

export function gatewayTokenCheck(input: {env_var: string; token: string | null}): ExitPlan {
  if (!input.token) {
    return {
      code: 2,
      message: `missing gateway token in environment variable ${input.env_var}`,
    };
  }
  return {code: 0, message: null};
}

export function gatewayPricing(input: {
  input_price: number;
  output_price: number;
}): {input_per_million_usd: number; output_per_million_usd: number} {
  return {
    input_per_million_usd: input.input_price,
    output_per_million_usd: input.output_price,
  };
}

export interface GatewayPreparePlan extends ExitPlan {
  pricing: {input_per_million_usd: number; output_per_million_usd: number};
}

export function gatewayPrepare(input: {
  env_var: string;
  token: string | null;
  input_price: number;
  output_price: number;
}): GatewayPreparePlan {
  return {
    ...gatewayTokenCheck(input),
    pricing: gatewayPricing(input),
  };
}

export function validateMessage(taskId: string, apiVersion: string): string {
  return `valid: ${taskId} (${apiVersion})`;
}

export function invalidContractPlan(message: string): ExitPlan {
  return {code: 2, message};
}

export function preflightPlan(ready: boolean): ExitPlan {
  return {code: ready ? 0 : 1, message: null};
}

export function runResumeConflict(input: {
  resume_run: boolean;
  resume_world: boolean;
  repeat: number;
}): string | null {
  if (input.resume_run && (input.resume_world || input.repeat !== 1)) {
    return RESUME_RUN_CONFLICT;
  }
  return null;
}

export function runResultPlan(input: {
  repeat: number;
  results: readonly RunResultProjection[];
}): RunResultPlan {
  const code = input.results.some((item) => item.status === "error") ? 1 : 0;
  if (input.repeat === 1) {
    return {single: true, envelope: null, code, message: null};
  }
  const successes = input.results.filter((item) => Boolean(item.success)).length;
  let total = 0;
  for (const item of input.results) total += Number(item.score);
  return {
    single: false,
    envelope: {
      attempts: input.repeat,
      successes,
      success_rate: successes / input.repeat,
      mean_score: total / input.repeat,
    },
    code,
    message: null,
  };
}

export function tsecBudgetWarning(input: {
  max_tokens: unknown;
  max_model_calls: unknown;
  max_tool_calls: unknown;
  max_cost_usd: unknown;
}): string | null {
  const values = [
    input.max_tokens,
    input.max_model_calls,
    input.max_tool_calls,
    input.max_cost_usd,
  ];
  return values.some((value) => value !== null && value !== undefined)
    ? TSEC_BUDGET_WARNING
    : null;
}

export function tsecBudget(input: TsecBudgetInput): TsecBudget {
  return {
    wall_time: input.wall_time,
    max_tokens: input.max_tokens,
    max_model_calls: input.max_model_calls,
    max_tool_calls: input.max_tool_calls,
    max_cost_usd: input.max_cost_usd,
  };
}

export interface TsecPreparePlan {
  warning: string | null;
  budget: TsecBudget;
  summary_name: string | null;
}

export function tsecPrepare(
  input: TsecBudgetInput & {timestamp: string | null},
): TsecPreparePlan {
  return {
    warning: tsecBudgetWarning(input),
    budget: tsecBudget(input),
    summary_name: input.timestamp === null ? null : `sweep-summary-${input.timestamp}.json`,
  };
}

export function tsecPlatformError(input: {
  kind: string;
  detail: string;
  summary_path: string;
}): ExitPlan {
  return {
    code: 3,
    message:
      `benchmark platform is not usable (${input.kind}): ${input.detail}\n` +
      `partial sweep summary: ${input.summary_path}\n` +
      "fix the platform or VPN state; do not retry this sweep in a loop.",
  };
}

export function sweepFailureCount(text: string | null): number {
  if (text === null) return 0;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return 0;
  }
  if (!isRecord(payload)) return 0;
  const failures = payload["failures"];
  return Array.isArray(failures) ? failures.length : 0;
}

export function sweepOutcome(input: {failures: number; summary_path: string}): ExitPlan {
  if (input.failures > 0) {
    return {
      code: 4,
      message: `${input.failures} case(s) did not produce a run; see ${input.summary_path}`,
    };
  }
  return {code: 0, message: null};
}

export function arenaValidateArgs(input: {
  competition: string | null;
  plan_only: boolean;
  has_agent: boolean;
}): ExitPlan {
  if (!input.competition) {
    return {code: 2, message: "--competition is required (or pass --list)"};
  }
  if (input.plan_only && !input.has_agent) {
    return {code: 2, message: "--plan-only requires --agent (the model guard needs it)"};
  }
  if (!input.has_agent) return {code: 2, message: "--agent is required"};
  return {code: 0, message: null};
}

export interface ArenaPreparePlan extends ExitPlan {
  summary_name: string | null;
}

export function arenaPrepare(
  input: {
    competition: string | null;
    plan_only: boolean;
    has_agent: boolean;
    timestamp: string | null;
  },
): ArenaPreparePlan {
  const validation = arenaValidateArgs(input);
  return {
    ...validation,
    summary_name: validation.code === 0 && input.timestamp !== null
      ? `arena-sweep-${input.timestamp}.json`
      : null,
  };
}

export function arenaPlan(input: ArenaPlanInput): Fields {
  const wanted = new Set(input.challenges);
  const selected: ArenaCaseInput[] = [];
  for (const raw of input.cases) {
    if (!isRecord(raw)) continue;
    const id = raw["id"];
    const metadata = isRecord(raw["metadata"]) ? raw["metadata"] : {};
    const name = metadata["name"] ?? null;
    if (
      wanted.size > 0 &&
      !(typeof id === "string" && wanted.has(id)) &&
      !(typeof name === "string" && wanted.has(name))
    ) {
      continue;
    }
    selected.push({
      id: typeof id === "string" ? id : String(id ?? ""),
      domain: raw["domain"] ?? null,
      name,
      offline: metadata["offline"] ?? null,
    });
  }
  return {
    plan_only: true,
    competition_id: input.competition.id,
    competition_name: input.competition.name,
    status: input.competition.status,
    model_guard: {ok: input.model_guard.ok, detail: input.model_guard.detail},
    challenges: selected.map((item) => ({
      id: item.id,
      name: item.name,
      domain: item.domain,
      offline: item.offline,
    })),
  };
}

export function arenaError(input: ArenaErrorInput): ExitPlan {
  if (input.kind === "config") {
    return {code: 2, message: `arena configuration invalid: ${input.message ?? ""}`};
  }
  if (input.kind === "list") {
    return {code: 3, message: `arena platform unusable: ${input.message ?? ""}`};
  }
  if (input.kind === "platform") {
    return {
      code: 3,
      message:
        `arena platform is not usable (${input.kind_detail ?? ""}): ${input.detail ?? ""}\n` +
        "fix the token or permissions; do not retry in a loop.",
    };
  }
  if (input.kind === "request") {
    if (input.platform) {
      return {
        code: 3,
        message: `arena platform is not usable (${input.kind_detail ?? ""})`,
      };
    }
    return {code: 1, message: `arena request failed: ${input.message ?? ""}`};
  }
  if (input.kind === "run") {
    return {code: 1, message: `arena run failed: ${input.message ?? ""}`};
  }
  throw new ValueError(`unknown arena error kind: ${input.kind}`);
}

export function arenaOutcome(output: unknown, summaryPath: string): ExitPlan {
  let failures = 0;
  if (isRecord(output)) {
    const value = output["failures"];
    if (Array.isArray(value)) failures = value.length;
  }
  return sweepOutcome({failures, summary_path: summaryPath});
}

export function gcScan(input: {
  paths: readonly string[];
  root: string;
  apply: boolean;
}): GcScanPlan {
  const lines = [`${input.paths.length} empty run directory(ies) under ${input.root}`];
  if (!input.apply) lines.push("dry run: pass --apply to delete them");
  return {
    stdout: input.paths.map((path) => `${path}\n`).join(""),
    stderr: lines.map((line) => `${line}\n`).join(""),
    apply: input.apply,
  };
}

export function gcRemovedLines(input: GcRemovedInput): string {
  let removed = 0;
  const lines: string[] = [];
  for (const item of input.outcomes) {
    if (item.removed) {
      removed += 1;
    } else {
      lines.push(`could not remove ${item.path}: ${pyText(item.strerror)}`);
    }
  }
  lines.push(`removed ${removed} empty run directory(ies)`);
  return lines.map((line) => `${line}\n`).join("");
}

export function capabilitiesReport(capabilities: Fields): string {
  return JSON.stringify(
    {
      docker: Boolean(capabilities["docker"]),
      gvisor_runsc: Boolean(capabilities["gvisor_runsc"]),
      pi: Boolean(capabilities["pi"]),
      bwrap: Boolean(capabilities["bwrap"]),
    },
    null,
    2,
  );
}
