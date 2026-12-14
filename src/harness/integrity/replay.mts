import {isDeepStrictEqual} from "node:util";
import {Accounting} from "./accounting.mts";
import {Chain} from "./ledger.mts";
import {EvidenceBook} from "./evidence.mts";
import {check, issue, MAX_EVENTS, string} from "./contract.mts";
import type {Fields, Report} from "./contract.mts";

function same(field: string, actual: unknown, expected: unknown) {
  if (field === "score" && typeof actual === "number" && typeof expected === "number") {
    return Number.isFinite(actual) &&
      Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(actual), Math.abs(expected));
  }
  return isDeepStrictEqual(actual, expected);
}

/** Single pass over an ordered core-event/v1 stream. Only a report leaves this boundary. */
export function replay(rows: Iterable<Fields>, result: Fields, report: Report): Report {
  const chain = new Chain(string(result.run_id));
  const account = new Accounting();
  const objective = result.case_id === undefined ? undefined : string(result.case_id) + ":objective-complete";
  const evidence = new EvidenceBook(objective);
  let terminal: string | undefined;
  for (const row of rows) {
    if (chain.count >= MAX_EVENTS) return issue(report, "event_limit_exceeded", "core.db", null, "warning");
    if (terminal !== undefined) return issue(report, "invalid_core_terminal", "core.db");
    const event = chain.read(row);
    check((event.kind === "run.opened") === (chain.count === 1));
    if (event.kind === "run.opened") check(event.payload.run_id === result.run_id);
    if (event.kind === "run.terminal") terminal = string(event.payload.reason);
    account.accept(event);
    evidence.accept(event);
  }
  const metrics = account.finish();
  const verdict = evidence.finish();
  report.counts = {events:chain.count, objective_verdicts:Number(verdict.verdict !== null)};
  if (!terminal || verdict.verdict === null) {
    return issue(report, "core_run_unfinished", "core.db", null, "warning");
  }
  const expected = {
    status: terminal === "harness_error" ? "error" : verdict.success ? "solved" : "ended",
    success:verdict.success, reason:terminal, terminal_reason:terminal,
    verdict:verdict.verdict, metrics, score:verdict.score,
    submissions_attempted:verdict.submissions_attempted,
    submissions_accepted:verdict.submissions_accepted,
  };
  report.status = "consistent";
  for (const [field, value] of Object.entries(expected)) {
    if (!same(field, result[field], value)) issue(report, "terminal_result_mismatch", "result.json", field);
  }
  return report;
}
