import {
  createWorkspacePlan,
  syncViewPlan,
  workspaceIdentity,
  workspacePermissionActions,
} from "./layout.mts";
import type {PermissionEntry} from "./layout.mts";
import {
  finalizeTreeManifest,
  planTaskCopy,
  planTreeManifest,
  validateCopiedFile,
  verifyTaskViewManifest,
} from "./manifest.mts";
import type {
  CopiedFileInput,
  ManifestEntry,
  ManifestPair,
  ManifestPlanFile,
  TreeManifestPlan,
} from "./manifest.mts";
import {
  organizeSeedNoteNames,
  seedAttemptPlan,
  seedNoteTarget,
  seedSummaryPlan,
  seedTemporaryName,
  validateSeedBytes,
} from "./seed.mts";
import {
  inspectTaskViewDestination,
  planTaskViewPaths,
  rejectSymlinkedVerifierPath,
  validateAgentTaskPaths,
} from "./taskview.mts";
import {
  createWorkspace,
  prepareTaskView,
  prepareWorkspaceForContainer,
  seedAttempt,
  seedSummary,
  syncWorkspace,
  validateTaskInputs,
} from "./fsops.mts";
import {isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

class RpcError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function manifestPair(value: unknown): ManifestPair | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const relative = String(value[0]);
  const size = Number(value[1]);
  const digest = String(value[2]);
  return [relative, size, digest];
}

function manifestPairs(value: unknown): ManifestPair[] {
  if (!Array.isArray(value)) return [];
  const pairs: ManifestPair[] = [];
  for (const item of value) {
    const pair = manifestPair(item);
    if (pair !== null) pairs.push(pair);
  }
  return pairs;
}

function planFiles(value: unknown): ManifestPlanFile[] {
  if (!Array.isArray(value)) return [];
  const files: ManifestPlanFile[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    files.push({
      relative: String(item["relative"] ?? ""),
      size: Number(item["size"] ?? 0),
      ino: String(item["ino"] ?? ""),
      mtime_ns: String(item["mtime_ns"] ?? ""),
    });
  }
  return files;
}

function manifestEntries(value: unknown): ManifestEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: ManifestEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const after = isRecord(item["after"]) ? item["after"] : {};
    entries.push({
      relative: String(item["relative"] ?? ""),
      digest: String(item["digest"] ?? ""),
      after: {
        ino: String(after["ino"] ?? ""),
        size: String(after["size"] ?? ""),
        mtime_ns: String(after["mtime_ns"] ?? ""),
      },
    });
  }
  return entries;
}

function copiedFileInput(value: unknown): CopiedFileInput {
  const data = isRecord(value) ? value : {};
  const before = isRecord(data["before"]) ? data["before"] : {};
  const after = isRecord(data["after"]) ? data["after"] : {};
  return {
    before: {
      ino: String(before["ino"] ?? ""),
      size: String(before["size"] ?? ""),
      mtime_ns: String(before["mtime_ns"] ?? ""),
    },
    after: {
      ino: String(after["ino"] ?? ""),
      size: String(after["size"] ?? ""),
      mtime_ns: String(after["mtime_ns"] ?? ""),
    },
    copied: Number(data["copied"] ?? 0),
    expected_size: Number(data["expected_size"] ?? 0),
    digest: String(data["digest"] ?? ""),
    expected_hash: String(data["expected_hash"] ?? ""),
  };
}

function permissionEntries(value: unknown): PermissionEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: PermissionEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const mode = item["mode"];
    entries.push({
      path: String(item["path"] ?? ""),
      mode: typeof mode === "number" ? mode : null,
    });
  }
  return entries;
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "create_workspace_plan":
        return createWorkspacePlan(String(data["run_dir"] ?? ""));
      case "sync_view_plan":
        return syncViewPlan(
          String(data["run_dir"] ?? ""),
          String(data["workspace"] ?? ""),
        );
      case "workspace_identity":
        return workspaceIdentity(Number(data["mode"] ?? 0));
      case "workspace_permission_actions":
        return workspacePermissionActions(permissionEntries(data["entries"]));
      case "seed_summary_plan":
        return seedSummaryPlan(String(data["previous_run_dir"] ?? ""));
      case "seed_attempt_plan":
        return seedAttemptPlan();
      case "validate_seed_bytes":
        return validateSeedBytes(
          Number(data["length"] ?? 0),
          Number(data["limit"] ?? 0),
          String(data["relative"] ?? ""),
        );
      case "seed_temporary_name":
        return seedTemporaryName(String(data["token"] ?? ""));
      case "organize_seed_note_names":
        return organizeSeedNoteNames(stringList(data["names"]));
      case "seed_note_target":
        return seedNoteTarget(
          String(data["destination_dir"] ?? ""),
          Number(data["index"] ?? 0),
          Number(data["max_files"] ?? 0),
          String(data["name"] ?? ""),
        );
      case "validate_agent_task_paths":
        return validateAgentTaskPaths(
          String(data["task_dir"] ?? ""),
          String(data["entrypoint"] ?? ""),
        );
      case "reject_symlinked_verifier_path":
        return rejectSymlinkedVerifierPath(
          String(data["source"] ?? ""),
          String(data["entrypoint"] ?? ""),
        );
      case "plan_task_view_paths":
        return planTaskViewPaths(
          String(data["source"] ?? ""),
          String(data["run_root"] ?? ""),
        );
      case "inspect_task_view_destination":
        return inspectTaskViewDestination(String(data["path"] ?? ""));
      case "plan_tree_manifest":
        return planTreeManifest(
          String(data["root"] ?? ""),
          typeof data["exclude_subtree"] === "string" ? data["exclude_subtree"] : null,
        );
      case "finalize_tree_manifest": {
        const plan = isRecord(data["plan"]) ? data["plan"] : {};
        return finalizeTreeManifest(
          planFiles(plan["files"]),
          manifestEntries(data["entries"]),
        );
      }
      case "verify_task_view_manifest":
        return verifyTaskViewManifest(
          manifestPairs(data["expected"]),
          manifestPairs(data["actual"]),
        );
      case "plan_task_copy":
        return planTaskCopy(manifestPairs(data["manifest"]));
      case "validate_copied_file":
        return validateCopiedFile(copiedFileInput(data));
      case "create_workspace":
        return createWorkspace(String(data["run_dir"] ?? ""));
      case "seed_summary":
        return seedSummary(
          String(data["workspace"] ?? ""),
          String(data["previous_run_dir"] ?? ""),
        );
      case "seed_attempt":
        return seedAttempt(
          String(data["workspace"] ?? ""),
          String(data["previous_run_dir"] ?? ""),
        );
      case "validate_task_inputs":
        return validateTaskInputs(
          String(data["task_dir"] ?? ""),
          String(data["entrypoint"] ?? ""),
        );
      case "prepare_task_view":
        return prepareTaskView(
          String(data["task_dir"] ?? ""),
          String(data["run_root"] ?? ""),
          String(data["entrypoint"] ?? ""),
        );
      case "prepare_workspace_for_container":
        return prepareWorkspaceForContainer(String(data["workspace"] ?? ""));
      case "sync_workspace":
        return syncWorkspace(
          String(data["run_dir"] ?? ""),
          String(data["workspace"] ?? ""),
        );
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export type {TreeManifestPlan};

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
