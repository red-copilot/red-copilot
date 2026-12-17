import {lstatSync} from "node:fs";
import {joinPath, valueError} from "./util.mts";

export const HARNESS_VIEWS = ["world.context.txt", "progress.json"] as const;
export const WORKSPACE_DIRNAME = "agent-workspace";
export const WORKSPACE_NOTES_DIRNAME = "notes";
export const CONTAINER_UID = 0;
export const CONTAINER_GID = 0;
export const WORKSPACE_MODE = 0o700;
export const VIEW_FILE_MODE = 0o644;

export interface WorkspacePlan {
  workspace: string;
  notes: string;
  mode: number;
}

export function createWorkspacePlan(runDir: string): WorkspacePlan {
  const workspace = joinPath(runDir, WORKSPACE_DIRNAME);
  return {
    workspace,
    notes: joinPath(workspace, WORKSPACE_NOTES_DIRNAME),
    mode: WORKSPACE_MODE,
  };
}

export interface SyncViewEntry {
  name: string;
  source: string;
  destination: string;
  prefix: string;
  mode: number;
}

export function syncViewPlan(runDir: string, workspace: string): SyncViewEntry[] {
  const entries: SyncViewEntry[] = [];
  for (const name of HARNESS_VIEWS) {
    const source = joinPath(runDir, name);
    let isFile = false;
    try {
      isFile = lstatSync(source).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) continue;
    entries.push({
      name,
      source,
      destination: joinPath(workspace, name),
      prefix: `.${name}.`,
      mode: VIEW_FILE_MODE,
    });
  }
  return entries;
}

export function workspaceIdentity(mode: number): [number, number] {
  if ((mode & 0o170000) !== 0o040000) {
    throw valueError("agent workspace must be a real directory");
  }
  return [CONTAINER_UID, CONTAINER_GID];
}

export interface PermissionEntry {
  path: string;
  mode: number | null;
}

export interface PermissionAction {
  path: string;
  mode: number;
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IMODE = 0o7777;

export function workspacePermissionActions(
  entries: readonly PermissionEntry[],
): PermissionAction[] {
  const actions: PermissionAction[] = [];
  for (const entry of entries) {
    if (entry.mode === null) {
      actions.push({path: entry.path, mode: WORKSPACE_MODE});
      continue;
    }
    const kind = entry.mode & S_IFMT;
    if (kind === S_IFLNK) continue;
    if (kind === S_IFDIR) {
      actions.push({path: entry.path, mode: WORKSPACE_MODE});
    } else if (kind === S_IFREG) {
      actions.push({path: entry.path, mode: (entry.mode & S_IMODE) | 0o600});
    }
  }
  return actions;
}
