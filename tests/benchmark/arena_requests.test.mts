import assert from "node:assert/strict";
import {test} from "node:test";
import {arenaRequestSpec} from "../../src/harness/benchmark/arena_requests.mts";
import {RpcEngine} from "../../src/harness/benchmark/rpc.mts";

test("arena request specs build product, solver and control requests", () => {
  assert.deepEqual(arenaRequestSpec("whoami", {}), {
    method: "GET",
    path: "/whoami",
    solver: false,
    shape: "dict",
  });
  assert.equal(arenaRequestSpec("list_competitions", {})["shape"], "list");
  assert.equal(
    arenaRequestSpec("get_competition", {competition_id: "c"})["path"],
    "/competitions/c",
  );
  assert.equal(
    arenaRequestSpec("list_competition_challenges", {competition_id: "c"})["path"],
    "/competitions/c/challenges",
  );
  assert.equal(
    arenaRequestSpec("list_participants", {competition_id: "c"})["path"],
    "/competitions/c/participants",
  );
  assert.equal(
    arenaRequestSpec("list_my_participants", {})["path"],
    "/participants",
  );
  assert.deepEqual(
    arenaRequestSpec("register_participant", {competition_id: "c", participant_id: "p", kind: "local"}),
    {
      method: "POST",
      path: "/competitions/c/participants",
      json_body: {participantId: "p", kind: "local"},
      solver: false,
      shape: "dict",
    },
  );
  assert.deepEqual(
    arenaRequestSpec("register_participant", {competition_id: "c", name: "n"})["json_body"],
    {name: "n"},
  );
  assert.throws(
    () => arenaRequestSpec("register_participant", {competition_id: "c"}),
    /requires a name/,
  );
  assert.equal(arenaRequestSpec("list_my_attempts", {})["shape"], "list");
  assert.deepEqual(
    arenaRequestSpec("create_attempt", {
      competition_id: "c",
      participant_id: "p",
      agent_description: "a",
      idempotency_key: "k",
    }),
    {
      method: "POST",
      path: "/competitions/c/attempts",
      json_body: {participantId: "p", execution: "local", agentDescription: "a"},
      headers: {"Idempotency-Key": "k"},
      solver: false,
      shape: "dict",
    },
  );
  assert.deepEqual(
    arenaRequestSpec("create_attempt", {competition_id: "c", participant_id: "p"})["json_body"],
    {participantId: "p", execution: "local"},
  );
  assert.equal(arenaRequestSpec("get_attempt", {attempt_id: "a"})["path"], "/attempts/a");
  assert.equal(arenaRequestSpec("solver_token", {attempt_id: "a"})["method"], "POST");
  assert.equal(arenaRequestSpec("list_environments", {attempt_id: "a"})["shape"], "list");
  assert.deepEqual(
    arenaRequestSpec("control_environment", {attempt_id: "a", action: "start", challenge_id: "c"}),
    {method: "POST", path: "/attempts/a/environment/start", params: {challengeId: "c"}, solver: false, shape: "dict"},
  );
  assert.deepEqual(
    arenaRequestSpec("control_environment", {attempt_id: "a", action: "close"}),
    {method: "POST", path: "/attempts/a/environment/close", solver: false, shape: "dict"},
  );
  assert.equal(arenaRequestSpec("get_access", {attempt_id: "a"})["shape"], "dict");
  assert.deepEqual(
    arenaRequestSpec("list_handouts", {attempt_id: "a", challenge_id: "c"}),
    {method: "GET", path: "/attempts/a/handouts", params: {challengeId: "c"}, solver: false, shape: "raw"},
  );
  assert.equal(arenaRequestSpec("list_handouts", {attempt_id: "a"})["shape"], "raw");
  assert.deepEqual(
    arenaRequestSpec("download_handout", {attempt_id: "a", challenge_id: "c", path: "x"}),
    {method: "GET", path: "/attempts/a/handouts/content", params: {challengeId: "c", path: "x"}, solver: false, shape: "raw"},
  );
  assert.deepEqual(
    arenaRequestSpec("submit_flag", {attempt_id: "a", challenge_id: "c", flag: "f"})["json_body"],
    {challengeId: "c", flag: "f"},
  );
  assert.equal(arenaRequestSpec("get_report", {attempt_id: "a"})["shape"], "dict");
  assert.equal(arenaRequestSpec("close_attempt", {attempt_id: "a"})["shape"], "none");
  assert.equal(arenaRequestSpec("solver_list_challenges", {})["solver"], true);
  assert.deepEqual(
    arenaRequestSpec("solver_files", {unique_code: "u"})["params"],
    {unique_code: "u"},
  );
  assert.deepEqual(
    arenaRequestSpec("solver_download_file", {unique_code: "u", path: "p"})["params"],
    {unique_code: "u", path: "p"},
  );
  assert.equal(arenaRequestSpec("solver_start", {unique_code: "u"})["method"], "POST");
  assert.deepEqual(
    arenaRequestSpec("solver_submit", {unique_code: "u", flag: "f"})["json_body"],
    {unique_code: "u", flag: "f"},
  );
  assert.equal(arenaRequestSpec("solver_close", {unique_code: "u"})["shape"], "raw");
  assert.equal(arenaRequestSpec("solver_finish", {})["path"], "/challenges/finish");
  assert.equal(arenaRequestSpec("solver_help", {})["shape"], "solver_help");
  assert.throws(() => arenaRequestSpec("unknown", {}), /unknown arena request/);
});

test("benchmark RPC engine dispatches arena request specs", () => {
  const engine = new RpcEngine();
  assert.deepEqual(
    (engine.handle("arena.request_spec", {op: "whoami", args: {}}) as Record<string, unknown>)["path"],
    "/whoami",
  );
});
