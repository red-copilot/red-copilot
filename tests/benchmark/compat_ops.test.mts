import assert from "node:assert/strict";
import {test} from "node:test";
import * as arena from "../../src/harness/benchmark/arena_logic.mts";
import {arenaClientMethodParams} from "../../src/harness/benchmark/arena_requests.mts";
import * as tsec from "../../src/harness/benchmark/tsec_logic.mts";
import {RpcEngine} from "../../src/harness/benchmark/rpc.mts";
import type {Fields} from "../../src/harness/benchmark/arena_logic.mts";

test("arena client method metadata matches the TypeScript request specs", () => {
  const params = arenaClientMethodParams();
  assert.deepEqual(params["whoami"], []);
  assert.deepEqual(params["get_competition"], ["competition_id"]);
  assert.deepEqual(params["control_environment"], ["attempt_id", "action"]);
  assert.deepEqual(params["solver_download_file"], ["unique_code", "path"]);
  assert.equal(Object.keys(params).length, 26);
  const independent = arenaClientMethodParams();
  independent["whoami"] = ["mutated"];
  assert.deepEqual(arenaClientMethodParams()["whoami"], []);
});

test("arena handout planning validates identifiers and paths", () => {
  assert.deepEqual(
    arena.handoutPlan({
      competition_id: "c",
      case_id: "case",
      has_materials_root: false,
      listing: [{path: "a.txt"}],
      max_files: 32,
    }),
    {error: "materials directory not configured", relative_paths: []},
  );
  assert.deepEqual(
    arena.handoutPlan({
      competition_id: "../bad",
      case_id: "case",
      has_materials_root: true,
      listing: [],
      max_files: null,
    }),
    {error: "invalid materials directory identifier", relative_paths: []},
  );
  assert.deepEqual(
    arena.handoutPlan({
      competition_id: "c",
      case_id: "bad/id",
      has_materials_root: true,
      listing: [],
      max_files: 1,
    }),
    {error: "invalid materials directory identifier", relative_paths: []},
  );
  assert.deepEqual(
    arena.handoutPlan({
      competition_id: "c",
      case_id: "case",
      has_materials_root: true,
      listing: [{path: "a.txt"}, {path: "../escape"}, {path: "b.txt"}],
      max_files: 1,
    }),
    {error: null, relative_paths: ["a.txt"]},
  );
  assert.deepEqual(
    arena.handoutPlan({
      competition_id: "c",
      case_id: "case",
      has_materials_root: true,
      listing: [{path: "a.txt"}, {path: "b.txt"}],
      max_files: null,
    }),
    {error: null, relative_paths: ["a.txt", "b.txt"]},
  );
});

test("tsec config planning reports missing values and parses the vpn flag", () => {
  const missingBase = tsec.tsecConfigPlan({
    base_url: "",
    token: "",
    skip_vpn: "",
    base_url_env: "BENCHMARK_BASE_URL",
    token_env: "BENCHMARK_TOKEN",
  });
  assert.equal(missingBase.error, "missing BENCHMARK_BASE_URL");
  const missingToken = tsec.tsecConfigPlan({
    base_url: "https://b",
    token: "",
    skip_vpn: "1",
    base_url_env: "BENCHMARK_BASE_URL",
    token_env: "BENCHMARK_TOKEN",
  });
  assert.equal(missingToken.error, "missing BENCHMARK_TOKEN");
  assert.equal(missingToken.check_vpn, false);
  const ok = tsec.tsecConfigPlan({
    base_url: "https://b",
    token: "secret",
    skip_vpn: "",
    base_url_env: "BENCHMARK_BASE_URL",
    token_env: "BENCHMARK_TOKEN",
  });
  assert.deepEqual(ok, {
    error: null,
    base_url: "https://b",
    token: "secret",
    check_vpn: true,
  });
});

test("RPC dispatches compat metadata and planning operations", () => {
  const engine = new RpcEngine();
  const handle = (op: string, args: unknown = {}): unknown => engine.handle(op, args);
  const methods = handle("arena.client_methods") as Record<string, string[]>;
  assert.deepEqual(methods["submit_flag"], ["attempt_id"]);
  assert.deepEqual(
    handle("arena.handout_plan", {
      competition_id: "c",
      case_id: "case",
      has_materials_root: true,
      listing: [{path: "a.txt"}],
      max_files: null,
    }),
    {error: null, relative_paths: ["a.txt"]},
  );
  const plan = handle("tsec.config_plan", {
    base_url: "https://b",
    token: "t",
    skip_vpn: "1",
    base_url_env: "BENCHMARK_BASE_URL",
    token_env: "BENCHMARK_TOKEN",
  }) as Fields;
  assert.equal(plan["check_vpn"], false);
  assert.equal(plan["error"], null);
});
