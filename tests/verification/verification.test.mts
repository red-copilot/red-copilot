import assert from "node:assert/strict";
import {test} from "node:test";
import {
  isAuthorized,
  newToken,
  validateActionVerdict,
  validateAuthority,
  validateEvidenceRef,
  validateObjectiveVerdict,
  validateObservation,
} from "../../src/harness/verification/logic.mts";
import {
  RpcEngine as VerificationRpc,
  encodeError as verificationEncodeError,
} from "../../src/harness/verification/rpc.mts";
import {verifyAction} from "../../src/harness/action_verifier/logic.mts";
import {
  RpcEngine as ActionVerifierRpc,
  encodeError as actionVerifierEncodeError,
} from "../../src/harness/action_verifier/rpc.mts";

const captured = "2026-01-02T03:04:05.123456Z";
const evidence = {
  evidence_id: "ev-1",
  run_id: "run-1",
  action_id: "call-1",
  producer: "tool_adapter",
  captured_at: captured,
  world_revision: 2,
  artifact_ref: "artifact://x",
  artifact_hash: null,
};
const verdict = {
  run_id: "run-1",
  action_id: "call-1",
  producer: "tool_adapter",
  captured_at: captured,
  world_revision: 2,
  execution_status: "succeeded",
  status: "verified",
  evidence: [evidence],
};
const objective = {
  run_id: "run-1",
  producer: "task_verifier",
  captured_at: captured,
  world_revision: 2,
  status: "verified",
  evidence: [{...evidence, producer: "task_verifier"}],
};

test("evidence and observation validation checks provenance and timezones", () => {
  assert.equal(validateEvidenceRef(evidence), null);
  assert.equal(validateEvidenceRef({...evidence, artifact_ref: null, artifact_hash: "a".repeat(64)}), null);
  assert.throws(
    () => validateEvidenceRef({...evidence, captured_at: "2026-01-02T03:04:05"}),
    /timezone-aware/,
  );
  assert.throws(
    () => validateEvidenceRef({...evidence, captured_at: "2026-01-02T03:04"}),
    /timezone-aware/,
  );
  assert.throws(
    () => validateEvidenceRef({...evidence, artifact_ref: null, artifact_hash: null}),
    /artifact_ref or artifact_hash/,
  );
  assert.equal(validateObservation({...evidence}), null);
  assert.equal(
    validateObservation({...evidence, captured_at: "2026-01-02T05:04:05.5+02:00"}),
    null,
  );
  assert.throws(
    () => validateObservation({...evidence, captured_at: "2026-01-02T03:04:05"}),
    /timezone-aware/,
  );
});

test("action verdict validation mirrors the Python contract", () => {
  assert.equal(validateActionVerdict(verdict), null);
  assert.equal(
    validateActionVerdict({
      ...verdict,
      producer: "harness_verifier",
      evidence: [{...evidence, producer: "task_verifier"}],
    }),
    null,
  );
  assert.equal(validateActionVerdict({...verdict, status: "pending", evidence: []}), null);
  assert.equal(validateActionVerdict({...verdict, status: "unavailable", evidence: []}), null);
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: null}),
    /verified action verdict requires evidence/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, captured_at: "2026-01-02T03:04:05"}),
    /timezone-aware/,
  );
  assert.throws(
    () => validateActionVerdict({
      ...verdict,
      execution_status: "failed",
      status: "verified",
    }),
    /failed execution cannot verify/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: []}),
    /verified action verdict requires evidence/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, status: "unavailable", evidence: [evidence]}),
    /unavailable verdict cannot carry evidence/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [evidence, {...evidence}]}),
    /duplicate evidence IDs/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [{...evidence, run_id: "other"}]}),
    /run_id and action_id/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [{...evidence, action_id: "other"}]}),
    /run_id and action_id/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [{...evidence, world_revision: 3}]}),
    /world_revision must match/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [{...evidence, producer: "task_verifier"}]}),
    /producer must match/,
  );
  assert.throws(
    () => validateActionVerdict({...verdict, evidence: [null]}),
    /verified action verdict requires evidence/,
  );
});

test("objective verdict validation checks evidence consistency and timestamps", () => {
  assert.equal(validateObjectiveVerdict(objective), null);
  assert.equal(
    validateObjectiveVerdict({
      ...objective,
      status: "unavailable",
      evidence: [],
    }),
    null,
  );
  assert.equal(
    validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], captured_at: "2026-01-01T22:04:05.123456-05:00"}],
    }),
    null,
  );
  assert.throws(
    () => validateObjectiveVerdict({...objective, captured_at: "2026-01-02T03:04:05"}),
    /timezone-aware/,
  );
  assert.throws(
    () => validateObjectiveVerdict({...objective, evidence: []}),
    /verified objective verdict requires evidence/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], run_id: "other"}],
    }),
    /run_id must match/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], producer: "benchmark_evaluator"}],
    }),
    /producer must match/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], world_revision: 3}],
    }),
    /world_revision must match/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], captured_at: "2026-01-02T03:04:06.123456Z"}],
    }),
    /captured_at must match/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], captured_at: null}],
    }),
    /captured_at must match/,
  );
  assert.throws(
    () => validateObjectiveVerdict({
      ...objective,
      evidence: [{...objective.evidence[0], captured_at: "2026-01-02T03:04:05.123456"}],
    }),
    /captured_at must match/,
  );
});

test("verifier authority tokens and checks", () => {
  const token = newToken();
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(
    validateAuthority({
      authority: {producer: "task_verifier", nonce: "n", capability: "c"},
      registry_nonce: "n",
      capabilities: {task_verifier: "c"},
      expected_producer: "task_verifier",
    }),
    null,
  );
  for (const payload of [
    {
      authority: {producer: "tool_adapter", nonce: "n", capability: "c"},
      registry_nonce: "n",
      capabilities: {task_verifier: "c"},
      expected_producer: "task_verifier",
    },
    {
      authority: {producer: "task_verifier", nonce: "x", capability: "c"},
      registry_nonce: "n",
      capabilities: {task_verifier: "c"},
      expected_producer: "task_verifier",
    },
    {
      authority: {producer: "task_verifier", nonce: "n", capability: "x"},
      registry_nonce: "n",
      capabilities: {task_verifier: "c"},
      expected_producer: "task_verifier",
    },
    {
      authority: null,
      registry_nonce: "n",
      capabilities: null,
      expected_producer: "task_verifier",
    },
  ]) {
    assert.throws(() => validateAuthority(payload), /verifier authority is invalid/);
  }
  assert.equal(isAuthorized({
    nonce: "n",
    capability: "c",
    producer: "task_verifier",
    registry_nonce: "n",
    capabilities: {task_verifier: "c"},
  }), true);
  assert.equal(isAuthorized({
    nonce: "x",
    capability: "c",
    producer: "task_verifier",
    registry_nonce: "n",
    capabilities: {task_verifier: "c"},
  }), false);
  assert.equal(isAuthorized({
    nonce: "n",
    capability: "x",
    producer: "task_verifier",
    registry_nonce: "n",
    capabilities: {task_verifier: "c"},
  }), false);
  assert.equal(isAuthorized({}), false);
});

test("verification RPC dispatches operations and encodes errors", () => {
  const engine = new VerificationRpc();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.match(String(engine.handle("new_token", {})), /^[0-9a-f]{32}$/);
  assert.equal(engine.handle("validate_evidence_ref", {payload: evidence}), null);
  assert.equal(engine.handle("validate_observation", {payload: evidence}), null);
  assert.equal(engine.handle("validate_action_verdict", {payload: verdict}), null);
  assert.equal(engine.handle("validate_objective_verdict", {payload: objective}), null);
  assert.equal(engine.handle("validate_authority", {
    authority: {producer: "task_verifier", nonce: "n", capability: "c"},
    registry_nonce: "n",
    capabilities: {task_verifier: "c"},
    expected_producer: "task_verifier",
  }), null);
  assert.equal(engine.handle("is_authorized", {
    nonce: "n", capability: "c", producer: "p",
    registry_nonce: "n", capabilities: {p: "c"},
  }), true);
  assert.throws(() => engine.handle("validate_observation", null), /timezone-aware/);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(verificationEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(verificationEncodeError(1), {name: "Error", message: "1"});
});

function actionInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    expected_observation: "service reachable",
    actual_observation: "agent text",
    last_action: {status: "succeeded", tool_call_id: "call-1"},
    run_id: "run-1",
    planned_world_revision: 2,
    current_world_revision: 2,
    evidence_world_revision: 2,
    trusted_verdict: null,
    observations: [],
    captured_at: captured,
    ...overrides,
  };
}

test("action verifier rejects malformed action identities and failed executions", () => {
  assert.equal(verifyAction({}), null);
  assert.equal(verifyAction(actionInput({last_action: {tool_call_id: ""}})), null);
  assert.equal(verifyAction(actionInput({last_action: {tool_call_id: 5}})), null);
  assert.equal(
    verifyAction(actionInput({last_action: {tool_call_id: "x".repeat(257)}})),
    null,
  );
  const failed = verifyAction(actionInput({
    last_action: {status: "failed", tool_call_id: "call-1"},
    planned_world_revision: 1,
    current_world_revision: 2,
  }));
  assert.deepEqual(failed, {
    run_id: "run-1",
    action_id: "call-1",
    producer: "harness_verifier",
    captured_at: captured,
    world_revision: 2,
    execution_status: "failed",
    status: "pending",
    expected_observation: "service reachable",
    actual_observation: "agent text",
    observation: null,
    evidence: [],
    replan_required: true,
    replan_reasons: ["action_failed"],
  });
  assert.equal(
    verifyAction(actionInput({planned_world_revision: null, current_world_revision: null}))
      ?.world_revision,
    0,
  );
  assert.equal(
    verifyAction(actionInput({planned_world_revision: 1, current_world_revision: 2}))
      ?.status,
    "unavailable",
  );
});

test("action verifier trusts only matching authorized verdicts", () => {
  const trusted = verifyAction(actionInput({
    trusted_verdict: {
      ...verdict,
      actual_observation: "independent probe",
      replan_reasons: ["needs review"],
    },
    observations: [],
  }));
  assert.equal(trusted?.["status"], "verified");
  assert.equal(trusted?.["actual_observation"], "independent probe");
  assert.deepEqual(trusted?.["evidence"], [evidence]);
  assert.equal(trusted?.["replan_required"], false);
  assert.deepEqual(trusted?.["replan_reasons"], ["needs review"]);

  const contradicted = verifyAction(actionInput({
    trusted_verdict: {...verdict, status: "contradicted", actual_observation: ""},
  }));
  assert.equal(contradicted?.["status"], "contradicted");
  assert.equal(contradicted?.["actual_observation"], "agent text");
  assert.equal(contradicted?.["replan_required"], true);
  assert.deepEqual(contradicted?.["replan_reasons"], ["trusted_evidence_contradicted"]);

  const benchmark = verifyAction(actionInput({
    trusted_verdict: {
      ...verdict,
      producer: "benchmark_evaluator",
      evidence: [{...evidence, producer: "benchmark_evaluator"}],
    },
  }));
  assert.equal(benchmark?.["status"], "verified");
  const zeroActual = verifyAction(actionInput({
    trusted_verdict: {...verdict, actual_observation: 0, replan_reasons: ["a", "a"]},
  }));
  assert.equal(zeroActual?.["actual_observation"], "agent text");
  assert.deepEqual(zeroActual?.["replan_reasons"], ["a"]);
  const falseActual = verifyAction(actionInput({
    trusted_verdict: {...verdict, actual_observation: false},
  }));
  assert.equal(falseActual?.["actual_observation"], "agent text");
  const trueActual = verifyAction(actionInput({
    trusted_verdict: {...verdict, actual_observation: true},
  }));
  assert.equal(trueActual?.["actual_observation"], true);

  const staleVerdict = verifyAction(actionInput({
    trusted_verdict: {...verdict, world_revision: 1},
    current_world_revision: 3,
    evidence_world_revision: 3,
  }));
  assert.equal(staleVerdict?.["status"], "pending");
  assert.equal(staleVerdict?.["world_revision"], 3);
  assert.deepEqual(staleVerdict?.["replan_reasons"], ["stale_evidence_revision"]);
  assert.equal(staleVerdict?.["replan_required"], true);

  const staleRef = verifyAction(actionInput({
    trusted_verdict: {...verdict, evidence: [{...evidence, world_revision: 1}]},
    evidence_world_revision: 3,
  }));
  assert.equal(staleRef?.["world_revision"], 3);
  assert.deepEqual(staleRef?.["replan_reasons"], ["stale_evidence_revision"]);

  const otherAction = verifyAction(actionInput({
    trusted_verdict: {...verdict, action_id: "other", world_revision: 1},
    evidence_world_revision: 3,
  }));
  assert.equal(otherAction?.["status"], "unavailable");
  assert.equal(otherAction?.["replan_required"], false);

  const wrongProducer = verifyAction(actionInput({
    trusted_verdict: {
      ...verdict,
      producer: "harness_verifier",
      evidence: [{...evidence, producer: "harness_verifier"}],
    },
  }));
  assert.equal(wrongProducer?.["status"], "unavailable");

  const emptyEvidence = verifyAction(actionInput({
    trusted_verdict: {...verdict, status: "pending", evidence: []},
  }));
  assert.equal(emptyEvidence?.["status"], "unavailable");

  const pendingTrusted = verifyAction(actionInput({
    trusted_verdict: {...verdict, status: "pending"},
  }));
  assert.equal(pendingTrusted?.["status"], "pending");
  assert.equal(pendingTrusted?.["replan_required"], false);

  assert.equal(
    verifyAction(actionInput({trusted_verdict: verdict, planned_world_revision: 1}))
      ?.["status"],
    "verified",
  );
});

test("action verifier compares against Harness observations", () => {
  const observation = {
    observation_id: "obs-1",
    run_id: "run-1",
    producer: "benchmark_evaluator",
    captured_at: captured,
    world_revision: 2,
    kind: "submission.verdict",
    summary: "platform rejected candidate",
    artifact_hash: null,
  };
  const pending = verifyAction(actionInput({observations: [observation]}));
  assert.equal(pending?.["status"], "pending");
  assert.equal(pending?.["actual_observation"], "platform rejected candidate");
  assert.deepEqual(pending?.["observation"], observation);
  assert.deepEqual(pending?.["replan_reasons"], ["observation_recorded"]);
  assert.equal(pending?.["replan_required"], false);

  const unavailable = verifyAction(actionInput({
    planned_world_revision: 1,
    current_world_revision: 2,
    observations: [{
      ...observation,
      observation_id: "other-run",
      run_id: "run-other",
    }],
  }));
  assert.equal(unavailable?.["status"], "unavailable");
  assert.deepEqual(unavailable?.["replan_reasons"], [
    "world_revision_changed",
    "observation_unavailable",
  ]);
  assert.equal(unavailable?.["replan_required"], false);

  const older = {
    ...observation,
    observation_id: "obs-old",
    observed: true,
    captured_at: "2026-01-02T03:04:05Z",
    world_revision: 1,
    summary: "old",
  };
  const newer = {
    ...observation,
    observation_id: "obs-new",
    captured_at: "2026-01-02T03:04:05.999999Z",
    world_revision: 2,
    summary: "new",
  };
  const later = {
    ...observation,
    observation_id: "obs-later",
    captured_at: "2026-01-02T03:04:06Z",
    world_revision: 2,
    summary: "later",
  };
  const picked = verifyAction(actionInput({
    observations: [newer, older, {summary: "ignored", run_id: "run-1", world_revision: 2, captured_at: 5}, later],
  }));
  assert.equal(picked?.["actual_observation"], "later");
  const pickedTie = verifyAction(actionInput({observations: [newer, older]}));
  assert.equal(pickedTie?.["actual_observation"], "new");

  const noExpected = verifyAction(actionInput({
    expected_observation: null,
    observations: [observation],
  }));
  assert.equal(noExpected, null);
  const emptyExpected = verifyAction(actionInput({
    expected_observation: "",
    observations: [observation],
  }));
  assert.equal(emptyExpected?.["status"], "pending");
});

test("action verifier RPC dispatches verification and encodes errors", () => {
  const engine = new ActionVerifierRpc();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  const verified = engine.handle("verify", actionInput()) as Record<string, unknown>;
  assert.equal(verified["status"], "unavailable");
  assert.equal(engine.handle("verify", null), null);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(actionVerifierEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(actionVerifierEncodeError(1), {name: "Error", message: "1"});
});
