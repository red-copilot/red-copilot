import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {test} from "node:test";
import * as fsops from "../../src/harness/agent_workspace/fsops.mts";
import * as layout from "../../src/harness/agent_workspace/layout.mts";
import * as manifest from "../../src/harness/agent_workspace/manifest.mts";
import {RpcEngine, encodeError} from "../../src/harness/agent_workspace/rpc.mts";
import * as seed from "../../src/harness/agent_workspace/seed.mts";
import * as taskview from "../../src/harness/agent_workspace/taskview.mts";
import * as util from "../../src/harness/agent_workspace/util.mts";
import type {Fields} from "../../src/harness/agent_workspace/util.mts";

function makeWritable(path: string): void {
  try {
    const info = lstatSync(path);
    if (info.isDirectory()) {
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) makeWritable(join(path, name));
    } else if (info.isFile()) {
      chmodSync(path, 0o600);
    }
  } catch {
    // Best-effort cleanup for read-only task views.
  }
}

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-ts-"));
  t.after(() => {
    makeWritable(dir);
    rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

test("workspace util covers path helpers", () => {
  assert.equal(util.isRecord({}), true);
  assert.equal(util.isRecord([]), false);
  assert.equal(util.valueError("x").name, "ValueError");
  assert.equal(util.errorWithName("N", "m").name, "N");
  assert.equal(util.normalizePosixPath(""), ".");
  assert.equal(util.normalizePosixPath("/"), "/");
  assert.equal(util.normalizePosixPath("//"), "//");
  assert.equal(util.normalizePosixPath("///"), "/");
  assert.equal(util.normalizePosixPath("/a//b/"), "/a/b");
  assert.equal(util.normalizePosixPath("a/./"), "a");
  assert.equal(util.joinPath("", "x"), "x");
  assert.equal(util.joinPath(".", "x"), "x");
  assert.equal(util.joinPath("/", "x"), "/x");
  assert.equal(util.joinPath("//", "x"), "//x");
  assert.equal(util.joinPath("/a/", "x"), "/a/x");
  assert.equal(util.joinPath("a", "/abs"), "/abs");
  assert.equal(util.resolvePath("/missing-workspace-path"), "/missing-workspace-path");
  assert.equal(util.relativePath(".", "a"), "a");
  assert.equal(util.relativePath(".", "./a"), "a");
  assert.equal(util.relativePath("/", "/a"), "a");
  assert.equal(util.relativePath("/a", "/a"), ".");
  assert.equal(util.relativePath("/a", "/a/b"), "b");
  assert.equal(util.relativePath("a", "a/b"), "b");
  assert.equal(util.relativePath("a", "b"), "b");
  assert.equal(util.isRelativeTo("/a/b", "/a"), true);
  assert.equal(util.isRelativeTo("/a", "/a"), true);
  assert.equal(util.isRelativeTo("/a", "/"), true);
  assert.equal(util.isRelativeTo("/", "/"), true);
  assert.equal(util.isRelativeTo("/a", "/a/b"), false);
  assert.equal(util.relativeTo("/a/b/c", "/a"), "b/c");
  assert.equal(util.relativeTo("/a", "/a"), ".");
  assert.equal(util.relativeTo("/a/b", "/"), "a/b");
  assert.throws(() => util.relativeTo("/b", "/a"), (error: unknown) =>
    error instanceof Error && error.name === "ValueError");
});

test("workspace layout plans creation and view sync", (t) => {
  assert.deepEqual(layout.createWorkspacePlan("/run"), {
    workspace: "/run/agent-workspace",
    notes: "/run/agent-workspace/notes",
    mode: 0o700,
  });
  const root = temp(t);
  const runDir = join(root, "run");
  const workspace = join(root, "workspace");
  mkdirSync(runDir);
  mkdirSync(workspace);
  assert.deepEqual(layout.syncViewPlan(runDir, workspace), []);
  writeFileSync(join(runDir, "world.context.txt"), "facts\n");
  assert.deepEqual(layout.syncViewPlan(runDir, workspace), [
    {
      name: "world.context.txt",
      source: join(runDir, "world.context.txt"),
      destination: join(workspace, "world.context.txt"),
      prefix: ".world.context.txt.",
      mode: 0o644,
    },
  ]);
  writeFileSync(join(runDir, "progress.json"), "{}");
  assert.deepEqual(
    layout.syncViewPlan(runDir, workspace).map((entry) => entry.name),
    ["world.context.txt", "progress.json"],
  );
  mkdirSync(join(runDir, "progress.json.d"));
  assert.equal(layout.syncViewPlan(join(root, "missing"), workspace).length, 0);
});

test("workspace identity and permissions follow the container contract", () => {
  assert.deepEqual(layout.workspaceIdentity(0o040755), [0, 0]);
  assert.throws(
    () => layout.workspaceIdentity(0o100644),
    (error: unknown) => error instanceof Error &&
      error.name === "ValueError" &&
      error.message === "agent workspace must be a real directory",
  );
  assert.throws(
    () => layout.workspaceIdentity(0o120777),
    /agent workspace must be a real directory/,
  );
  const actions = layout.workspacePermissionActions([
    {path: "/root", mode: null},
    {path: "/link", mode: 0o120777},
    {path: "/dir", mode: 0o040700},
    {path: "/file-exec", mode: 0o100755},
    {path: "/file", mode: 0o100600},
    {path: "/fifo", mode: 0o010644},
  ]);
  assert.deepEqual(actions, [
    {path: "/root", mode: 0o700},
    {path: "/dir", mode: 0o700},
    {path: "/file-exec", mode: 0o755},
    {path: "/file", mode: 0o600},
  ]);
});

test("workspace seed plans bound and order prior notes", () => {
  const summary = seed.seedSummaryPlan("/prev");
  assert.deepEqual(summary.sources, ["agent.summary.md", "agent-workspace/agent.summary.md"]);
  assert.equal(summary.destination, "notes/prior-summary.md");
  assert.equal(summary.limit, seed.MAX_PRIOR_SUMMARY_BYTES);
  assert.equal(summary.error, "seed notes require an existing summary: /prev");
  const attempt = seed.seedAttemptPlan();
  assert.deepEqual(attempt.note_sources, ["notes", "agent-workspace/notes"]);
  assert.equal(attempt.destination_dir, "notes/prior-notes");
  assert.equal(attempt.max_files, seed.MAX_PRIOR_NOTES_FILES);
  assert.equal(attempt.max_note_bytes, seed.MAX_PRIOR_NOTE_BYTES);
  assert.equal(seed.validateSeedBytes(10, 10, "a.md"), null);
  assert.throws(
    () => seed.validateSeedBytes(11, 10, "notes/a.md"),
    (error: unknown) => error instanceof Error &&
      error.name === "ValueError" &&
      error.message === "prior note exceeds 10 bytes: notes/a.md",
  );
  assert.equal(seed.seedTemporaryName("abc"), ".seed-abc");
  assert.deepEqual(seed.organizeSeedNoteNames(["b.md", "a.md", "c.txt", "😀.md", "z.md"]), [
    "a.md",
    "b.md",
    "z.md",
    "😀.md",
  ]);
  assert.equal(seed.seedNoteTarget("notes/prior-notes", 0, 20, "a.md"), "notes/prior-notes/01-a.md");
  assert.equal(seed.seedNoteTarget("notes/prior-notes", 9, 20, "a.md"), "notes/prior-notes/10-a.md");
  assert.equal(seed.seedNoteTarget("notes/prior-notes", 10, 20, "a.md"), "notes/prior-notes/11-a.md");
  assert.equal(seed.seedNoteTarget("notes/prior-notes", 20, 20, "a.md"), null);
});

test("workspace tree manifest walks sorted regular files", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "zdir"));
  mkdirSync(join(root, "adir"));
  writeFileSync(join(root, "b.txt"), "bb");
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(root, "adir", "x"), "xxxx");
  writeFileSync(join(root, "zdir", "y"), "yyy");
  symlinkSync(join(root, "a.txt"), join(root, "link.txt"));
  symlinkSync(join(root, "adir"), join(root, "linkdir"));
  const plan = manifest.planTreeManifest(root, null);
  assert.equal(plan.chunk_bytes, manifest.CHUNK_BYTES);
  assert.deepEqual(plan.files.map((item) => item.relative), [
    "a.txt",
    "b.txt",
    "adir/x",
    "zdir/y",
  ]);
  assert.equal(plan.files[0]?.size, 1);
  assert.ok(plan.files.every((item) => item.ino.length > 0 && item.mtime_ns.length > 0));
  assert.deepEqual(
    manifest.planTreeManifest(root, "adir").files.map((item) => item.relative),
    ["a.txt", "b.txt", "zdir/y"],
  );
  assert.deepEqual(manifest.planTreeManifest(join(root, "missing"), null).files, []);
  const unreadable = join(root, "unreadable");
  mkdirSync(unreadable);
  writeFileSync(join(unreadable, "hidden"), "x");
  chmodSync(unreadable, 0o000);
  assert.deepEqual(manifest.planTreeManifest(root, null).files.map((item) => item.relative), [
    "a.txt",
    "b.txt",
    "adir/x",
    "zdir/y",
  ]);
  chmodSync(unreadable, 0o700);
  const blocked = join(root, "blocked");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "inside"), "x");
  chmodSync(blocked, 0o400);
  try {
    assert.throws(
      () => manifest.planTreeManifest(root, null),
      (error: unknown) => error instanceof Error &&
        error.name === "ValueError" &&
        error.message === "task input view contains an unsafe file",
    );
  } finally {
    chmodSync(blocked, 0o700);
  }
});

test("workspace manifest rejects hard links and oversized trees", (t) => {
  const root = temp(t);
  writeFileSync(join(root, "original"), "x");
  linkSync(join(root, "original"), join(root, "linked"));
  assert.throws(
    () => manifest.planTreeManifest(root, null),
    (error: unknown) => error instanceof Error &&
      error.name === "ValueError" &&
      error.message === "hard-linked task input is not safe to expose",
  );
  const hugeRoot = temp(t);
  const huge = join(hugeRoot, "huge");
  const fd = openSync(huge, "w");
  try {
    ftruncateSync(fd, 2 * 1024 * 1024 * 1024 + 1);
  } finally {
    closeSync(fd);
  }
  assert.throws(
    () => manifest.planTreeManifest(hugeRoot, null),
    (error: unknown) => error instanceof Error &&
      error.name === "ValueError" &&
      error.message === "task input view exceeds size limit",
  );
});

test("workspace manifest finalization and comparison validate identity", () => {
  const planFile = {relative: "a.txt", size: 2, ino: "10", mtime_ns: "20"};
  const entries: manifest.ManifestEntry[] = [
    {relative: "a.txt", digest: "hash", after: {ino: "10", size: "2", mtime_ns: "20"}},
  ];
  assert.deepEqual(manifest.finalizeTreeManifest([planFile], entries), [["a.txt", 2, "hash"]]);
  assert.throws(
    () => manifest.finalizeTreeManifest([planFile], []),
    /task input changed while hashing/,
  );
  const mismatches: manifest.ManifestEntry[] = [
    {...entries[0]!, relative: "b.txt"},
    {...entries[0]!, after: {ino: "11", size: "2", mtime_ns: "20"}},
    {...entries[0]!, after: {ino: "10", size: "3", mtime_ns: "20"}},
    {...entries[0]!, after: {ino: "10", size: "2", mtime_ns: "21"}},
  ];
  for (const entry of mismatches) {
    assert.throws(
      () => manifest.finalizeTreeManifest([planFile], [entry]),
      /task input changed while hashing/,
    );
  }
  assert.equal(manifest.verifyTaskViewManifest(
    [["a.txt", 2, "hash"]],
    [["a.txt", 2, "hash"]],
  ), null);
  assert.throws(
    () => manifest.verifyTaskViewManifest([["a.txt", 2, "hash"]], []),
    /task input view does not match source/,
  );
  assert.throws(
    () => manifest.verifyTaskViewManifest([["a.txt", 2, "hash"]], [["b.txt", 2, "hash"]]),
    /task input view does not match source/,
  );
  assert.throws(
    () => manifest.verifyTaskViewManifest([["a.txt", 2, "hash"]], [["a.txt", 3, "hash"]]),
    /task input view does not match source/,
  );
  assert.throws(
    () => manifest.verifyTaskViewManifest([["a.txt", 2, "hash"]], [["a.txt", 2, "other"]]),
    /task input view does not match source/,
  );
  assert.deepEqual(
    manifest.planTaskCopy([["b.txt", 1, "hb"], ["a.txt", 2, "ha"]]).entries,
    [["a.txt", 2, "ha"], ["b.txt", 1, "hb"]],
  );
  const copyPlan = manifest.planTaskCopy([]);
  assert.equal(copyPlan.stage_prefix, ".agent-task-input-");
  assert.equal(copyPlan.max_bytes, manifest.MAX_TREE_BYTES);
  assert.equal(copyPlan.file_mode, 0o444);
  assert.equal(copyPlan.dir_mode, 0o555);
  assert.equal(manifest.validateCopiedFile({
    before: {ino: "1", size: "2", mtime_ns: "3"},
    after: {ino: "1", size: "2", mtime_ns: "3"},
    copied: 2,
    expected_size: 2,
    digest: "h",
    expected_hash: "h",
  }), null);
  assert.throws(
    () => manifest.validateCopiedFile({
      before: {ino: "1", size: "2", mtime_ns: "3"},
      after: {ino: "2", size: "2", mtime_ns: "3"},
      copied: 2,
      expected_size: 2,
      digest: "h",
      expected_hash: "h",
    }),
    /task input changed while copying/,
  );
});

test("task view validation checks sources and entrypoints", (t) => {
  const root = temp(t);
  const taskDir = join(root, "task");
  mkdirSync(taskDir);
  const file = join(taskDir, "verifier.py");
  writeFileSync(file, "x");
  assert.equal(taskview.resolveTaskSource(taskDir), taskDir);
  assert.throws(
    () => taskview.resolveTaskSource(join(root, "missing")),
    /task directory is unavailable/,
  );
  assert.throws(
    () => taskview.resolveTaskSource(file),
    /task directory must be a real directory/,
  );
  const link = join(root, "task-link");
  symlinkSync(taskDir, link);
  assert.throws(
    () => taskview.resolveTaskSource(link),
    /task directory cannot be a symlink/,
  );
  assert.equal(taskview.validateVerifierEntrypointRelative("verifier.py"), "verifier.py");
  assert.equal(taskview.validateVerifierEntrypointRelative("sub/./x.py"), "sub/x.py");
  assert.equal(taskview.validateVerifierEntrypointRelative("."), ".");
  for (const invalid of ["/abs.py", "..", "a/../b.py"]) {
    assert.throws(
      () => taskview.validateVerifierEntrypointRelative(invalid),
      /verifier entrypoint must be task-relative/,
    );
  }
  assert.equal(taskview.rejectSymlinkedVerifierPath(taskDir, "missing.py"), null);
  assert.equal(taskview.rejectSymlinkedVerifierPath(taskDir, "verifier.py"), null);
  assert.equal(taskview.rejectSymlinkedVerifierPath(taskDir, "."), null);
  assert.equal(taskview.rejectSymlinkedVerifierPath(taskDir, "verifier.py/next"), null);
  const sub = join(taskDir, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "verifier.py"), "x");
  assert.equal(taskview.rejectSymlinkedVerifierPath(taskDir, "sub/verifier.py"), null);
  const fileLink = join(taskDir, "link.py");
  symlinkSync(file, fileLink);
  assert.throws(
    () => taskview.rejectSymlinkedVerifierPath(taskDir, "link.py"),
    /verifier entrypoint cannot contain symlinks/,
  );
  const dirLink = join(taskDir, "linked-dir");
  symlinkSync(sub, dirLink);
  assert.throws(
    () => taskview.rejectSymlinkedVerifierPath(taskDir, "linked-dir/verifier.py"),
    /verifier entrypoint cannot contain symlinks/,
  );
  assert.throws(
    () => taskview.rejectSymlinkedVerifierPath(taskDir, "a".repeat(300)),
    /verifier entrypoint is unavailable/,
  );
  const paths = taskview.validateAgentTaskPaths(taskDir, "verifier.py");
  assert.deepEqual(paths, {source: taskDir, entrypoint: "verifier.py"});
});

test("task view path planning enforces containment and destinations", (t) => {
  const root = temp(t);
  const source = join(root, "source");
  const runRoot = join(root, "run");
  mkdirSync(source);
  mkdirSync(runRoot);
  assert.deepEqual(taskview.planTaskViewPaths(source, runRoot), {
    destination: join(runRoot, "agent-task-input"),
    exclude_subtree: null,
    stage_prefix: ".agent-task-input-",
  });
  const nestedRun = join(source, "state");
  mkdirSync(nestedRun);
  assert.equal(taskview.planTaskViewPaths(source, nestedRun).exclude_subtree, "state");
  const container = join(root, "container");
  mkdirSync(join(container, "task"), {recursive: true});
  assert.throws(
    () => taskview.planTaskViewPaths(join(container, "task"), container),
    /task directory cannot contain authoritative run state/,
  );
  assert.throws(
    () => taskview.planTaskViewPaths(source, source),
    /task directory cannot contain authoritative run state/,
  );
  const runFile = join(root, "run-file");
  writeFileSync(runFile, "x");
  assert.throws(
    () => taskview.planTaskViewPaths(source, runFile),
    /run root must be a real directory/,
  );
  assert.throws(
    () => taskview.planTaskViewPaths(source, join(root, "missing-run")),
    /run root must be a real directory/,
  );
  const runLink = join(root, "run-link");
  symlinkSync(runRoot, runLink);
  assert.throws(
    () => taskview.planTaskViewPaths(source, runLink),
    /run root must be a real directory/,
  );
  const destLinkRoot = join(root, "dest-link-run");
  mkdirSync(destLinkRoot);
  symlinkSync(join(root, "elsewhere"), join(destLinkRoot, "agent-task-input"));
  assert.throws(
    () => taskview.planTaskViewPaths(source, destLinkRoot),
    /Agent task input view cannot be a symlink/,
  );
  assert.equal(taskview.inspectTaskViewDestination(join(root, "missing-dest")), "absent");
  assert.equal(taskview.inspectTaskViewDestination(runRoot), "directory");
  assert.throws(
    () => taskview.inspectTaskViewDestination(runFile),
    /task input view does not match source/,
  );
});

test("workspace RPC exposes every operation", (t) => {
  const root = temp(t);
  const engine = new RpcEngine();
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  assert.deepEqual(handle("ping", null), {ok: true});
  assert.deepEqual(handle("create_workspace_plan", {run_dir: "/run"}), {
    workspace: "/run/agent-workspace",
    notes: "/run/agent-workspace/notes",
    mode: 0o700,
  });
  const runDir = join(root, "rpc-run");
  const workspace = join(root, "rpc-workspace");
  mkdirSync(runDir);
  mkdirSync(workspace);
  writeFileSync(join(runDir, "progress.json"), "{}");
  assert.equal((handle("sync_view_plan", {run_dir: runDir, workspace}) as unknown[]).length, 1);
  assert.deepEqual(handle("workspace_identity", {mode: 0o040700}), [0, 0]);
  assert.throws(() => handle("workspace_identity", {mode: 0}), /agent workspace/);
  assert.throws(() => handle("workspace_identity", {}), /agent workspace/);
  assert.deepEqual(handle("workspace_permission_actions", {
    entries: [{path: "/a", mode: null}, {path: "/b", mode: 0o100644}, {bad: true}],
  }), [
    {path: "/a", mode: 0o700},
    {path: "/b", mode: 0o644},
    {path: "", mode: 0o700},
  ]);
  assert.deepEqual(handle("seed_summary_plan", {previous_run_dir: "/p"}), seed.seedSummaryPlan("/p"));
  assert.deepEqual(handle("seed_attempt_plan", {}), seed.seedAttemptPlan());
  assert.equal(handle("validate_seed_bytes", {length: 1, limit: 2, relative: "a"}), null);
  assert.equal(handle("seed_temporary_name", {token: "t"}), ".seed-t");
  assert.deepEqual(handle("organize_seed_note_names", {names: ["b.md", "a.txt"]}), ["b.md"]);
  assert.equal(handle("seed_note_target", {
    destination_dir: "notes/prior-notes",
    index: 0,
    max_files: 2,
    name: "a.md",
  }), "notes/prior-notes/01-a.md");
  const taskDir = join(root, "task");
  mkdirSync(taskDir);
  writeFileSync(join(taskDir, "verifier.py"), "x");
  const paths = handle("validate_agent_task_paths", {
    task_dir: taskDir,
    entrypoint: "verifier.py",
  }) as Fields;
  assert.equal(paths["source"], taskDir);
  assert.equal(handle("reject_symlinked_verifier_path", {
    source: taskDir,
    entrypoint: "verifier.py",
  }), null);
  const viewRun = join(root, "view-run");
  mkdirSync(viewRun);
  assert.equal((handle("plan_task_view_paths", {
    source: taskDir,
    run_root: viewRun,
  }) as Fields)["destination"], join(viewRun, "agent-task-input"));
  assert.equal(handle("inspect_task_view_destination", {path: join(root, "absent")}), "absent");
  const plan = handle("plan_tree_manifest", {root: taskDir}) as Fields;
  assert.equal((plan["files"] as unknown[]).length, 1);
  const entries = [{
    relative: "verifier.py",
    digest: "digest",
    after: {
      ino: (plan["files"] as Array<Fields>)[0]?.["ino"],
      size: (plan["files"] as Array<Fields>)[0]?.["size"],
      mtime_ns: (plan["files"] as Array<Fields>)[0]?.["mtime_ns"],
    },
  }];
  const pairs = handle("finalize_tree_manifest", {plan, entries});
  assert.equal((pairs as unknown[]).length, 1);
  assert.equal(handle("verify_task_view_manifest", {expected: pairs, actual: pairs}), null);
  const copy = handle("plan_task_copy", {manifest: pairs}) as Fields;
  assert.equal((copy["entries"] as unknown[]).length, 1);
  assert.equal(handle("validate_copied_file", {
    before: {ino: "1", size: "1", mtime_ns: "1"},
    after: {ino: "1", size: "1", mtime_ns: "1"},
    copied: 1,
    expected_size: 1,
    digest: "d",
    expected_hash: "d",
  }), null);
  assert.throws(
    () => handle("validate_copied_file", {copied: 1, expected_size: 0}),
    /task input changed while copying/,
  );
  assert.deepEqual(handle("plan_task_copy", {}), manifest.planTaskCopy([]));
  assert.throws(() => handle("unknown", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
  const named = new Error("named");
  named.name = "ValueError";
  assert.deepEqual(encodeError(named), {name: "ValueError", message: "named"});
});

test("workspace fsops create, sync, permissions and error paths", (t) => {
  const root = temp(t);
  const runDir = join(root, "run");
  mkdirSync(runDir);
  const workspace = fsops.createWorkspace(runDir);
  assert.equal(workspace, join(runDir, "agent-workspace"));
  assert.equal((statSync(workspace).mode & 0o777), 0o700);
  assert.equal((statSync(join(workspace, "notes")).mode & 0o777), 0o700);
  assert.deepEqual(fsops.prepareWorkspaceForContainer(workspace), [0, 0]);
  writeFileSync(join(runDir, "world.context.txt"), "facts\n");
  writeFileSync(join(runDir, "progress.json"), "{}\n");
  assert.equal(fsops.syncWorkspace(runDir, workspace), null);
  const rendered = join(workspace, "world.context.txt");
  assert.equal(readFileSync(rendered, "utf8"), "facts\n");
  assert.equal((statSync(rendered).mode & 0o777), 0o644);
  const script = join(workspace, "run.sh");
  writeFileSync(script, "#!/bin/sh\n");
  chmodSync(script, 0o711);
  const link = join(workspace, "notes", "alias.md");
  symlinkSync("/etc/passwd", link);
  const locked = join(workspace, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  fsops.prepareWorkspaceForContainer(workspace);
  chmodSync(locked, 0o700);
  assert.equal((statSync(script).mode & 0o777), 0o711);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  const notDir = join(root, "not-a-dir");
  writeFileSync(notDir, "x");
  assert.throws(
    () => fsops.prepareWorkspaceForContainer(notDir),
    /agent workspace must be a real directory/,
  );
  const workspaceLink = join(root, "workspace-link");
  symlinkSync(workspace, workspaceLink);
  assert.throws(
    () => fsops.prepareWorkspaceForContainer(workspaceLink),
    /agent workspace must be a real directory/,
  );
  assert.throws(
    () => fsops.createWorkspace(join(root, "missing-parent")),
    /ENOENT/,
  );
  assert.throws(
    () => fsops.createWorkspace(runDir),
    (error: unknown) => error instanceof Error && error.name === "FileExistsError",
  );
  assert.equal(fsops.syncWorkspace(join(root, "absent"), workspace), null);
  assert.throws(
    () => fsops.syncWorkspace(runDir, join(root, "absent-workspace")),
    (error: unknown) => error instanceof Error && error.name === "FileNotFoundError",
  );
  assert.throws(
    () => fsops.syncWorkspace(runDir, workspaceLink),
    (error: unknown) => error instanceof Error && error.name === "NotADirectoryError",
  );
  const unreadableTask = join(root, "unreadable-task");
  mkdirSync(unreadableTask);
  writeFileSync(join(unreadableTask, "verifier.py"), "x");
  writeFileSync(join(unreadableTask, "secret.txt"), "x");
  chmodSync(join(unreadableTask, "secret.txt"), 0o000);
  assert.throws(
    () => fsops.validateTaskInputs(unreadableTask, "verifier.py"),
    /unsafe file/,
  );
  chmodSync(join(unreadableTask, "secret.txt"), 0o600);
  const writable = join(root, "writable-tree");
  mkdirSync(join(writable, "sub"), {recursive: true});
  writeFileSync(join(writable, "sub", "file.txt"), "x");
  writeFileSync(join(writable, "file.txt"), "x");
  chmodSync(join(writable, "sub"), 0o500);
  chmodSync(join(writable, "sub", "file.txt"), 0o400);
  chmodSync(join(writable, "file.txt"), 0o400);
  symlinkSync("/etc/passwd", join(writable, "alias"));
  fsops.makeWritableTree(writable);
  assert.equal(statSync(join(writable, "sub")).mode & 0o777, 0o700);
  assert.equal(statSync(join(writable, "sub", "file.txt")).mode & 0o777, 0o600);
  assert.equal(statSync(join(writable, "file.txt")).mode & 0o777, 0o600);
  fsops.makeWritableTree(join(root, "missing-writable"));
});

test("workspace fsops seeding preserves summary and bounded notes", (t) => {
  const root = temp(t);
  const previous = join(root, "previous");
  mkdirSync(join(previous, "notes"), {recursive: true});
  writeFileSync(join(previous, "agent.summary.md"), "summary");
  writeFileSync(join(previous, "notes", "b.md"), "B");
  writeFileSync(join(previous, "notes", "a.md"), "A");
  writeFileSync(join(previous, "notes", "ignored.txt"), "ignored");
  const workspace = join(root, "next");
  mkdirSync(workspace);
  const seeded = fsops.seedAttempt(workspace, previous);
  assert.equal(seeded.warned, false);
  assert.deepEqual(
    seeded.written.map((item) => basename(item)),
    ["prior-summary.md", "01-a.md", "02-b.md"],
  );
  assert.equal(readFileSync(join(workspace, "notes", "prior-summary.md"), "utf8"), "summary");

  const legacy = join(root, "legacy");
  mkdirSync(join(legacy, "agent-workspace", "notes"), {recursive: true});
  writeFileSync(join(legacy, "agent-workspace", "agent.summary.md"), "legacy-summary");
  writeFileSync(join(legacy, "agent-workspace", "notes", "one.md"), "ONE");
  writeFileSync(
    join(legacy, "agent-workspace", "notes", "huge.md"),
    "x".repeat(seed.MAX_PRIOR_NOTE_BYTES + 1),
  );
  symlinkSync("/etc/passwd", join(legacy, "agent-workspace", "notes", "link.md"));
  mkdirSync(join(legacy, "agent-workspace", "notes", "dir.md"));
  const workspaceTwo = join(root, "next-two");
  mkdirSync(workspaceTwo);
  const legacySeeded = fsops.seedAttempt(workspaceTwo, legacy);
  assert.equal(legacySeeded.warned, false);
  assert.deepEqual(
    legacySeeded.written.map((item) => basename(item)),
    ["prior-summary.md", "01-one.md"],
  );

  const notesOnly = join(root, "notes-only");
  mkdirSync(join(notesOnly, "notes"), {recursive: true});
  writeFileSync(join(notesOnly, "notes", "one.md"), "ONE");
  const workspaceThree = join(root, "next-three");
  mkdirSync(workspaceThree);
  const warned = fsops.seedAttempt(workspaceThree, notesOnly);
  assert.equal(warned.warned, true);
  assert.deepEqual(warned.written.map((item) => basename(item)), ["01-one.md"]);

  const empty = join(root, "empty");
  mkdirSync(empty);
  const workspaceFour = join(root, "next-four");
  mkdirSync(workspaceFour);
  assert.throws(
    () => fsops.seedSummary(workspaceFour, empty),
    /seed notes require an existing summary/,
  );
  const missing = fsops.seedAttempt(workspaceFour, join(root, "absent"));
  assert.equal(missing.warned, true);
  assert.deepEqual(missing.written, []);

  const previousDir = join(root, "previous-dir");
  mkdirSync(join(previousDir, "agent.summary.md"), {recursive: true});
  assert.throws(
    () => fsops.seedSummary(workspaceFour, previousDir),
    (error: unknown) => error instanceof Error && error.name === "OSError",
  );
  const destinationBlocked = join(root, "blocked");
  mkdirSync(join(destinationBlocked, "notes", "prior-summary.md"), {recursive: true});
  const goodPrevious = join(root, "good-previous");
  mkdirSync(goodPrevious);
  writeFileSync(join(goodPrevious, "agent.summary.md"), "summary");
  assert.throws(
    () => fsops.seedSummary(destinationBlocked, goodPrevious),
    (error: unknown) => error instanceof Error && error.name === "IsADirectoryError",
  );
  const destinationSymlink = join(root, "symlink-previous");
  mkdirSync(destinationSymlink);
  symlinkSync("/etc/passwd", join(destinationSymlink, "agent.summary.md"));
  const symlinkAttempt = fsops.seedAttempt(workspaceFour, destinationSymlink);
  assert.equal(symlinkAttempt.warned, true);
});

test("workspace fsops task view copies, verifies and rejects drift", (t) => {
  const root = temp(t);
  const taskDir = join(root, "task");
  mkdirSync(join(taskDir, "sub"), {recursive: true});
  writeFileSync(join(taskDir, "verifier.py"), "print('verify')\n");
  writeFileSync(join(taskDir, "sub", "data.txt"), "payload\n");
  const runRoot = join(root, "runs", "run");
  assert.equal(fsops.validateTaskInputs(taskDir, "verifier.py"), null);
  const destination = fsops.prepareTaskView(taskDir, runRoot, "verifier.py");
  assert.equal(destination, join(runRoot, "agent-task-input"));
  assert.equal(existsSync(join(destination, "verifier.py")), false);
  assert.equal(readFileSync(join(destination, "sub", "data.txt"), "utf8"), "payload\n");
  assert.equal((statSync(join(destination, "sub", "data.txt")).mode & 0o777), 0o444);
  assert.equal((statSync(join(destination, "sub")).mode & 0o777), 0o555);
  assert.equal(fsops.prepareTaskView(taskDir, runRoot, "verifier.py"), destination);

  makeWritable(join(destination, "sub"));
  writeFileSync(join(destination, "sub", "data.txt"), "tampered\n");
  assert.throws(
    () => fsops.prepareTaskView(taskDir, runRoot, "verifier.py"),
    /task input view does not match source/,
  );
});

test("workspace rpc exposed fsops operations", (t) => {
  const root = temp(t);
  const engine = new RpcEngine();
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  const runDir = join(root, "run");
  mkdirSync(runDir);
  const workspace = handle("create_workspace", {run_dir: runDir}) as string;
  assert.equal(workspace, join(runDir, "agent-workspace"));
  assert.deepEqual(
    handle("prepare_workspace_for_container", {workspace}),
    [0, 0],
  );
  writeFileSync(join(runDir, "progress.json"), "{}\n");
  assert.equal(handle("sync_workspace", {run_dir: runDir, workspace}), null);
  const taskDir = join(root, "task");
  mkdirSync(taskDir);
  writeFileSync(join(taskDir, "verifier.py"), "x");
  assert.equal(
    handle("validate_task_inputs", {task_dir: taskDir, entrypoint: "verifier.py"}),
    null,
  );
  const runRoot = join(root, "view");
  const view = handle("prepare_task_view", {
    task_dir: taskDir,
    run_root: runRoot,
    entrypoint: "verifier.py",
  });
  assert.equal(view, join(runRoot, "agent-task-input"));
  const previous = join(root, "prior");
  mkdirSync(previous);
  writeFileSync(join(previous, "agent.summary.md"), "prior");
  const next = join(root, "next");
  mkdirSync(next);
  assert.equal(
    handle("seed_summary", {workspace: next, previous_run_dir: previous}),
    join(next, "notes", "prior-summary.md"),
  );
  const seeded = handle("seed_attempt", {
    workspace: next,
    previous_run_dir: previous,
  }) as {written: string[]; warned: boolean};
  assert.equal(seeded.warned, false);
  assert.equal(seeded.written.length, 1);
});
