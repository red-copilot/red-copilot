import {joinPath, valueError} from "./util.mts";

export const PRIOR_SUMMARY_NAME = "prior-summary.md";
export const PRIOR_NOTES_DIRNAME = "prior-notes";
export const MAX_PRIOR_SUMMARY_BYTES = 256 * 1024;
export const MAX_PRIOR_NOTES_FILES = 20;
export const MAX_PRIOR_NOTE_BYTES = 64 * 1024;

export interface SeedSummaryPlan {
  sources: string[];
  destination: string;
  limit: number;
  error: string;
}

export function seedSummaryPlan(previousRunDir: string): SeedSummaryPlan {
  return {
    sources: ["agent.summary.md", "agent-workspace/agent.summary.md"],
    destination: joinPath("notes", PRIOR_SUMMARY_NAME),
    limit: MAX_PRIOR_SUMMARY_BYTES,
    error: `seed notes require an existing summary: ${previousRunDir}`,
  };
}

export interface SeedAttemptPlan {
  note_sources: string[];
  destination_dir: string;
  max_files: number;
  max_note_bytes: number;
}

export function seedAttemptPlan(): SeedAttemptPlan {
  return {
    note_sources: ["notes", "agent-workspace/notes"],
    destination_dir: joinPath("notes", PRIOR_NOTES_DIRNAME),
    max_files: MAX_PRIOR_NOTES_FILES,
    max_note_bytes: MAX_PRIOR_NOTE_BYTES,
  };
}

export function validateSeedBytes(
  length: number,
  limit: number,
  relative: string,
): null {
  if (length > limit) {
    throw valueError(`prior note exceeds ${limit} bytes: ${relative}`);
  }
  return null;
}

export function seedTemporaryName(token: string): string {
  return `.seed-${token}`;
}

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const ca = a[index]?.codePointAt(0) ?? 0;
    const cb = b[index]?.codePointAt(0) ?? 0;
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

export function organizeSeedNoteNames(names: readonly string[]): string[] {
  return names.filter((name) => name.endsWith(".md")).sort(compareCodePoints);
}

export function seedNoteTarget(
  destinationDir: string,
  index: number,
  maxFiles: number,
  name: string,
): string | null {
  if (index >= maxFiles) return null;
  const ordinal = String(index + 1).padStart(2, "0");
  return joinPath(destinationDir, `${ordinal}-${name}`);
}
