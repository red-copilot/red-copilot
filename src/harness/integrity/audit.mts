import {closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync,
        rmSync, writeFileSync} from "node:fs";
import type {BigIntStats} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {TextDecoder} from "node:util";
import {digest} from "./ledger.mts";
import {fields, InvalidLedger, issue, MAX_BYTES, MAX_EVENTS, reportFor} from "./contract.mts";
import type {Artifact, Fields, Report} from "./contract.mts";
import {replay} from "./replay.mts";
import {resultContractIssue} from "../offline/contract.mts";

const names: readonly Artifact[] = ["result.json", "core.db", "core.db-wal"];

function identity(info?: BigIntStats): string | undefined {
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
}

function stat(path: string) {
  return lstatSync(path, {bigint:true, throwIfNoEntry:false});
}

class InputError extends Error {
  file: Artifact;
  field: string | null;
  constructor(file: Artifact, code: string, field: string | null = null) {
    super(code);
    this.file = file;
    this.field = field;
  }
}

// Python's v1 projection writes float scores and integer submission counters.
// Exclude mistyped fields from comparison even when JS sees the same number.
function terminalValue(key: string, value: unknown, context?: {source?: string}) {
  if (typeof value === "number") {
    const floating = /[.eE]/.test(context?.source ?? "");
    if (key === "score" && !floating) return undefined;
    if ((key === "submissions_accepted" || key === "submissions_attempted") && floating) {
      return undefined;
    }
  }
  return value;
}

function copyInputs(root: string, temp: string, report: Report): Fields {
  const initial = new Map(names.map(name => [name, stat(join(root, name))]));
  let remaining = MAX_BYTES;
  let result: Fields = {};
  for (const name of names) {
    const path = join(root, name);
    const before = initial.get(name);
    if (!before) {
      if (name === "core.db-wal") continue;
      throw new InputError(name, "missing_required_file");
    }
    if (!before.isFile()) throw new InputError(name, "unsafe_or_invalid_input");
    if (before.size > remaining) throw new InputError(name, "input_size_limit_exceeded");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (identity(before) !== identity(fstatSync(fd, {bigint:true}))) {
        throw new InputError(name, "input_changed_during_read");
      }
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!n) throw new InputError(name, "input_changed_during_read");
        offset += n;
      }
      remaining -= bytes.length;
      const changed = identity(before) !== identity(fstatSync(fd, {bigint:true}));
      report.inputs[name] = {size_bytes:bytes.length, sha256:digest(bytes), changed_during_read:changed};
      if (changed) throw new InputError(name, "input_changed_during_read");
      if (name === "result.json") {
        let decoded: unknown;
        try {
          decoded = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes), terminalValue);
        } catch {
          throw new InputError(name, "invalid_json");
        }
        try { result = fields(decoded); }
        catch { throw new InputError(name, "invalid_json_shape"); }
        const issue = resultContractIssue(result);
        if (issue !== null) throw new InputError(name, "invalid_result_field", issue.field);
        if (typeof result.run_id !== "string" || !result.run_id || result.run_id.length > 512) {
          throw new InputError(name, "run_id_missing");
        }
        report.run_id = result.run_id;
      } else {
        writeFileSync(join(temp, name), bytes, {flag:"wx", mode:0o600});
      }
    } finally {
      closeSync(fd);
    }
  }
  for (const name of names) {
    if (identity(initial.get(name)) !== identity(stat(join(root, name)))) {
      throw new InputError(name, "input_changed_during_read");
    }
  }
  return result;
}

function inspect(temp: string, result: Fields, report: Report) {
  const db = new DatabaseSync(join(temp, "core.db"), {readOnly:true, allowExtension:false});
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;");
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name='core_event'").get();
    if (table?.type !== "table") return issue(report, "invalid_core_ledger", "core.db");
    const statement = db.prepare(
      "SELECT seq,event_id,run_id,attempt_id,producer,trust_tier,kind,schema_version," +
      "occurred_at,causation_id,correlation_id,payload,content_hash,prev_hash,record_hash " +
      "FROM core_event ORDER BY seq LIMIT ?",
    );
    return replay(statement.iterate(MAX_EVENTS + 1), result, report);
  } finally {
    db.close();
  }
}

/** Never open the user's SQLite file with a database driver, even in read-only mode.
 * SQLite is permitted to create recovery files only inside the private directory. */
export function auditDirectory(directory: string): Report {
  const root = resolve(directory);
  const report = reportFor(basename(root) || null);
  let temp: string | undefined;
  try {
    if (!stat(root)?.isDirectory()) throw new InputError("core.db", "run_directory_missing");
    temp = mkdtempSync(join(tmpdir(), "harness-audit-"));
    const result = copyInputs(root, temp, report);
    try { return inspect(temp, result, report); }
    catch (error) {
      if (error instanceof InvalidLedger || error instanceof SyntaxError ||
          (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_SQLITE"))) {
        return issue(report, "invalid_core_ledger", "core.db");
      }
      return issue(report, "audit_engine_failed", "core.db", null, "warning");
    }
  } catch (error) {
    if (error instanceof InputError) {
      const severity = error.message === "invalid_result_field" ? "error" : "warning";
      return issue(report, error.message, error.file, error.field, severity);
    }
    return issue(report, "input_read_error", "core.db", null, "warning");
  } finally {
    if (temp) rmSync(temp, {recursive:true, force:true});
  }
}
