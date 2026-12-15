import assert from "node:assert/strict";
import {mkdirSync, symlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

import {EvidenceAccessError, parsePydanticDatetime, readEvidenceArtifact, validateObjectiveEvidence, validateObjectiveVerdict} from "../../src/harness/audit/objective.mts";
import {defaultLimits} from "../../src/harness/audit/types.mts";
import type {AuditIssue, AuditLimits, Fields} from "../../src/harness/audit/types.mts";
import {tempDir, writeVerifiedV2Run} from "./support.mts";

function limits(overrides: Partial<AuditLimits> = {}): AuditLimits {
  return {...defaultLimits(), ...overrides};
}

function baseVerdict(overrides: Record<string, unknown> = {}): Fields {
  return {
    schema_version: "harness/objective-verdict/v1",
    run_id: "r",
    producer: "task_verifier",
    captured_at: "2026-01-01T00:00:00Z",
    world_revision: 3,
    status: "inconclusive",
    evidence: [],
    ...overrides,
  };
}

function baseRef(overrides: Record<string, unknown> = {}): Fields {
  return {
    schema_version: "harness/evidence-ref/v1",
    evidence_id: `sha256:${"a".repeat(64)}`,
    run_id: "r",
    action_id: "action",
    producer: "task_verifier",
    captured_at: "2026-01-01T00:00:00Z",
    world_revision: 3,
    artifact_ref: `evidence/sha256/${"a".repeat(64)}.json`,
    artifact_hash: "a".repeat(64),
    ...overrides,
  };
}

test("datetime parsing matches pydantic normalization", () => {
  const utc = parsePydanticDatetime("2026-01-01T00:00:00Z");
  assert.equal(utc?.aware, true);
  assert.equal(utc?.isoformat, "2026-01-01T00:00:00+00:00");
  assert.equal(parsePydanticDatetime("2026-01-01t00:00:00z")?.isoformat, "2026-01-01T00:00:00+00:00");
  assert.equal(
    parsePydanticDatetime("2026-01-01 00:00:00.123000+00:00")?.isoformat,
    "2026-01-01T00:00:00.123000+00:00",
  );
  assert.equal(
    parsePydanticDatetime("2026-01-01T00:00:00.1234567Z")?.isoformat,
    "2026-01-01T00:00:00.123456+00:00",
  );
  assert.equal(
    parsePydanticDatetime("2026-01-01T00:00:00+0530")?.isoformat,
    "2026-01-01T00:00:00+05:30",
  );
  assert.equal(
    parsePydanticDatetime("2026-01-01T00:00:00+05:30:15")?.isoformat,
    "2026-01-01T00:00:00+05:30:15",
  );
  assert.equal(
    parsePydanticDatetime("2026-01-01T00:00:00-05:30")?.isoformat,
    "2026-01-01T00:00:00-05:30",
  );
  assert.equal(
    parsePydanticDatetime("2026-01-01T00:00:00+05:30")?.epochMicros,
    parsePydanticDatetime("2025-12-31T18:30:00Z")?.epochMicros,
  );
  const naive = parsePydanticDatetime("2026-01-01T00:00:00");
  assert.equal(naive?.aware, false);
  assert.equal(naive?.isoformat, "2026-01-01T00:00:00");
  assert.equal(parsePydanticDatetime("2026-01-01")?.isoformat, "2026-01-01T00:00:00");
  assert.equal(parsePydanticDatetime("2026-01-01T00:00")?.isoformat, "2026-01-01T00:00:00");
  assert.equal(parsePydanticDatetime("2024-02-29T00:00:00Z")?.isoformat, "2024-02-29T00:00:00+00:00");
  assert.equal(parsePydanticDatetime("0001-01-01T00:00:00Z")?.isoformat, "0001-01-01T00:00:00+00:00");
  assert.equal(
    parsePydanticDatetime(1767225600)?.isoformat,
    "2026-01-01T00:00:00+00:00",
  );
  assert.equal(
    parsePydanticDatetime(1767225600.5)?.isoformat,
    "2026-01-01T00:00:00.500000+00:00",
  );
  assert.equal(
    parsePydanticDatetime(1767225600000)?.isoformat,
    "2026-01-01T00:00:00+00:00",
  );
  assert.equal(
    parsePydanticDatetime("1767225600.5")?.isoformat,
    "2026-01-01T00:00:00.500000+00:00",
  );
  assert.equal(parsePydanticDatetime("3.0")?.isoformat, "1970-01-01T00:00:03+00:00");
  assert.equal(parsePydanticDatetime(-1)?.isoformat, "1969-12-31T23:59:59+00:00");
  assert.equal(parsePydanticDatetime(-1.5)?.isoformat, "1969-12-31T23:59:58.500000+00:00");
  assert.equal(
    parsePydanticDatetime("1767225600.1234567")?.isoformat,
    "2026-01-01T00:00:00.123457+00:00",
  );
  for (const bad of [
    "2025-02-29T00:00:00Z",
    "0000-01-01T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-00-01T00:00:00Z",
    "2026-01-00T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00+24:00",
    "2026-01-01T00:00:00+00:60",
    " 1767225600 ",
    "1e9",
    "not-a-date",
    true,
    null,
    {},
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1e20,
  ]) {
    assert.equal(parsePydanticDatetime(bad), null, `expected invalid ${String(bad)}`);
  }
});

test("objective verdict validation covers pydantic shape rules", () => {
  const ok = validateObjectiveVerdict(baseVerdict());
  assert.equal(ok?.status, "inconclusive");
  assert.equal(ok?.world_revision, 3);
  assert.equal(ok?.captured_at.isoformat, "2026-01-01T00:00:00+00:00");
  const withoutSchema = baseVerdict();
  delete withoutSchema["schema_version"];
  assert.equal(validateObjectiveVerdict(withoutSchema)?.run_id, "r");
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: " 3 "}))?.world_revision, 3);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: "3.0"}))?.world_revision, 3);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: "3_0"}))?.world_revision, 30);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: true}))?.world_revision, 1);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: false}))?.world_revision, 0);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: -0.0}))?.world_revision, 0);
  assert.equal(validateObjectiveVerdict(baseVerdict({world_revision: -0.0}))?.world_revision, 0);
  assert.equal(validateObjectiveVerdict(baseVerdict({captured_at: 1767225600}))?.captured_at.aware, true);
  assert.equal(
    validateObjectiveVerdict(
      baseVerdict({producer: "benchmark_evaluator", status: "contradicted"}),
    )?.producer,
    "benchmark_evaluator",
  );
  assert.equal(
    validateObjectiveVerdict(baseVerdict({run_id: "😀" + "x".repeat(255)}))?.run_id.length,
    "😀".length + 255,
  );
  const projected = validateObjectiveVerdict({
    run_id: "r",
    producer: "task_verifier",
    captured_at: "2026-01-01T00:00:00Z",
    world_revision: 3,
    status: "contradicted",
    evidence: [baseRef()],
  });
  assert.equal(projected?.evidence[0]?.artifact_hash, "a".repeat(64));
  const offsetEqual = validateObjectiveVerdict(
    baseVerdict({
      status: "contradicted",
      evidence: [baseRef({captured_at: "2025-12-31T19:00:00-05:00", world_revision: "3"})],
    }),
  );
  assert.equal(offsetEqual?.evidence[0]?.captured_at.isoformat, "2025-12-31T19:00:00-05:00");
  const uppercase = validateObjectiveVerdict(
    baseVerdict({
      status: "contradicted",
      evidence: [
        baseRef({
          artifact_hash: "A".repeat(64),
          evidence_id: `sha256:${"A".repeat(64)}`,
          artifact_ref: `evidence/sha256/${"A".repeat(64)}.json`,
        }),
      ],
    }),
  );
  assert.equal(uppercase?.evidence[0]?.artifact_hash, "A".repeat(64));
  const hashOnly = validateObjectiveVerdict(
    baseVerdict({
      status: "contradicted",
      evidence: [baseRef({artifact_ref: null})],
    }),
  );
  assert.equal(hashOnly?.evidence[0]?.artifact_ref, null);
  const refOnly = validateObjectiveVerdict(
    baseVerdict({
      status: "contradicted",
      evidence: [baseRef({artifact_hash: null})],
    }),
  );
  assert.equal(refOnly?.evidence[0]?.artifact_hash, null);

  const invalidCases: unknown[] = [
    null,
    [],
    "x",
    baseVerdict({extra: 1}),
    baseVerdict({schema_version: null}),
    baseVerdict({schema_version: "harness/objective-verdict/v2"}),
    baseVerdict({run_id: ""}),
    baseVerdict({run_id: "x".repeat(257)}),
    baseVerdict({run_id: 5}),
    baseVerdict({producer: "harness_verifier"}),
    baseVerdict({captured_at: "2026-01-01T00:00:00"}),
    baseVerdict({captured_at: "bad"}),
    baseVerdict({world_revision: undefined as never}),
    baseVerdict({world_revision: null}),
    baseVerdict({world_revision: -1}),
    baseVerdict({world_revision: 3.5}),
    baseVerdict({world_revision: "3.5"}),
    baseVerdict({world_revision: "3.0x"}),
    baseVerdict({world_revision: "+"}),
    baseVerdict({world_revision: "0x10"}),
    baseVerdict({status: "bogus"}),
    baseVerdict({status: true}),
    baseVerdict({status: undefined as never}),
    baseVerdict({evidence: null}),
    baseVerdict({evidence: {}}),
    baseVerdict({evidence: ["x"]}),
    baseVerdict({status: "verified", evidence: []}),
    baseVerdict({status: "verified", evidence: [{}]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({extra: 1})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({schema_version: "x"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({evidence_id: ""})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({evidence_id: "x".repeat(257)})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({run_id: ""})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({action_id: ""})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({producer: "bad"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({producer: "tool_adapter"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({captured_at: "2026-01-01T00:00:00"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({captured_at: "2026-01-01T00:00:01Z"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({run_id: "other"})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({world_revision: 4})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({world_revision: -1})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_ref: ""})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_ref: "x".repeat(2049)})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_ref: 5})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_hash: "a".repeat(63)})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_hash: "g".repeat(64)})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_hash: 5})]}),
    baseVerdict({status: "contradicted", evidence: [baseRef({artifact_ref: null, artifact_hash: null})]}),
  ];
  for (const invalid of invalidCases) {
    assert.equal(validateObjectiveVerdict(invalid), null, JSON.stringify(invalid));
  }
});

test("safe evidence artifact reads reject unsafe paths and symlinks", (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, "evidence", "sha256"), {recursive: true});
  writeFileSync(join(root, "evidence", "sha256", "a".repeat(64) + ".json"), "hello");
  writeFileSync(join(root, "root.txt"), "root");
  writeFileSync(join(root, "evidence", "sub.txt"), "sub");
  assert.equal(
    readEvidenceArtifact(root, `evidence/sha256/${"a".repeat(64)}.json`, limits()).toString(),
    "hello",
  );
  assert.equal(readEvidenceArtifact(root, "root.txt", limits()).toString(), "root");
  assert.equal(readEvidenceArtifact(root, "./evidence//sub.txt", limits()).toString(), "sub");
  const empty = join(root, "empty.txt");
  writeFileSync(empty, "");
  assert.equal(readEvidenceArtifact(root, "empty.txt", limits({max_evidence_bytes: 0})).length, 0);
  assert.throws(
    () => readEvidenceArtifact(root, "root.txt", limits({max_evidence_bytes: 1})),
    EvidenceAccessError,
  );
  for (const bad of ["", "/etc/passwd", "a\\b", "a\0b", "..", "a/../b", ".", "a/./.."]) {
    assert.throws(
      () => readEvidenceArtifact(root, bad, limits()),
      EvidenceAccessError,
      `expected unsafe reference rejection: ${bad}`,
    );
  }
  assert.throws(() => readEvidenceArtifact(root, "missing.txt", limits()), EvidenceAccessError);
  assert.throws(() => readEvidenceArtifact(root, "evidence", limits()), EvidenceAccessError);
  assert.throws(
    () => readEvidenceArtifact(join(root, "missing-root"), "root.txt", limits()),
    EvidenceAccessError,
  );
  const link = join(root, "link.txt");
  symlinkSync(join(root, "root.txt"), link);
  assert.throws(() => readEvidenceArtifact(root, "link.txt", limits()), EvidenceAccessError);
  const linkedDir = join(root, "linked");
  symlinkSync(join(root, "evidence"), linkedDir);
  assert.throws(
    () => readEvidenceArtifact(root, "linked/sub.txt", limits()),
    EvidenceAccessError,
  );
  const symlinkRoot = join(root, "root-link");
  symlinkSync(root, symlinkRoot);
  assert.throws(
    () => readEvidenceArtifact(symlinkRoot, "root.txt", limits()),
    EvidenceAccessError,
  );
});

test("objective evidence validation checks provenance and issues", (t) => {
  const root = tempDir(t);
  const info = writeVerifiedV2Run(join(root, "run"));
  const event = {
    event_id: "v1",
    type: "objective.verdict",
    actor: "harness",
    data: info.verdictData,
  };
  const result: Fields = {run_id: "run_verified"};
  const issues: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(root + "/run", event, info.verdictData, result, issues, 1, limits()),
    ["verified", true],
  );
  assert.deepEqual(issues, []);

  const invalidIssues: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(root + "/run", event, {}, result, invalidIssues, 2, limits()),
    [null, false],
  );
  assert.deepEqual(
    invalidIssues.map((item) => [item.code, item.file, item.line, item.event_id]),
    [["objective_verdict_invalid", "trace.jsonl", 2, null]],
  );

  const untrusted: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(
      root + "/run",
      {...event, actor: "agent"},
      info.verdictData,
      result,
      untrusted,
      3,
      limits(),
    ),
    ["verified", false],
  );
  assert.equal(untrusted[0]?.code, "objective_verdict_untrusted_actor");
  assert.equal(untrusted[0]?.event_id, "v1");

  const mismatch: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(
      root + "/run",
      event,
      info.verdictData,
      {run_id: "other"},
      mismatch,
      4,
      limits(),
    ),
    ["verified", false],
  );
  assert.equal(mismatch[0]?.code, "objective_verdict_run_mismatch");
  assert.equal(mismatch[0]?.field, "data.run_id");
  assert.equal(mismatch[0]?.event_id, "v1");

  const noFallback: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(
      root + "/run",
      event,
      info.verdictData,
      {},
      noFallback,
      5,
      limits(),
    ),
    ["verified", true],
  );
  const fallback: AuditIssue[] = [];
  assert.equal(
    validateObjectiveEvidence(
      root + "/run",
      {...event, run_id: "other"},
      info.verdictData,
      null,
      fallback,
      6,
      limits(),
    )[1],
    false,
  );
  assert.equal(fallback[0]?.code, "objective_verdict_run_mismatch");

  const inconclusive = baseVerdict();
  const inconclusiveEvent = {event_id: "v", actor: "harness", data: inconclusive};
  const inconclusiveIssues: AuditIssue[] = [];
  assert.deepEqual(
    validateObjectiveEvidence(
      root + "/run",
      inconclusiveEvent,
      inconclusive,
      {run_id: "r"},
      inconclusiveIssues,
      7,
      limits(),
    ),
    ["inconclusive", false],
  );
  assert.deepEqual(inconclusiveIssues, []);

  function evidenceIssues(mutator: (data: Fields) => void, directory = root + "/run"): AuditIssue[] {
    const data = structuredClone(info.verdictData) as Fields;
    mutator(data);
    const list: AuditIssue[] = [];
    validateObjectiveEvidence(
      directory,
      {event_id: "v1", actor: "harness"},
      data,
      result,
      list,
      8,
      limits(),
    );
    return list;
  }
  assert.equal(
    evidenceIssues((data) => {
      const evidence = (data["evidence"] as Fields[])[0]!;
      evidence["artifact_hash"] = "A".repeat(64);
      evidence["evidence_id"] = `sha256:${"A".repeat(64)}`;
      evidence["artifact_ref"] = `evidence/sha256/${"A".repeat(64)}.json`;
    })[0]?.code,
    "objective_evidence_hash_invalid",
  );
  assert.equal(
    evidenceIssues((data) => {
      (data["evidence"] as Fields[])[0]!["evidence_id"] = "wrong";
    })[0]?.code,
    "objective_evidence_id_mismatch",
  );
  assert.equal(
    evidenceIssues((data) => {
      (data["evidence"] as Fields[])[0]!["artifact_ref"] = "evidence/other.json";
    })[0]?.code,
    "objective_evidence_reference_mismatch",
  );
  const missingRoot = tempDir(t);
  assert.equal(
    evidenceIssues((data) => {
      void data;
    }, join(missingRoot, "absent"))[0]?.code,
    "objective_evidence_missing_or_unsafe",
  );
  const tamperedRoot = tempDir(t);
  const tampered = writeVerifiedV2Run(tamperedRoot);
  writeFileSync(tampered.artifactPath, "tampered");
  const tamperedIssues: AuditIssue[] = [];
  validateObjectiveEvidence(
    tamperedRoot,
    event,
    tampered.verdictData,
    result,
    tamperedIssues,
    9,
    limits(),
  );
  assert.equal(tamperedIssues[0]?.code, "objective_evidence_hash_mismatch");

  const badJsonRoot = tempDir(t);
  const badJson = writeVerifiedV2Run(badJsonRoot, {artifact_content: "{bad"});
  const badJsonIssues: AuditIssue[] = [];
  validateObjectiveEvidence(
    badJsonRoot,
    event,
    badJson.verdictData,
    result,
    badJsonIssues,
    10,
    limits(),
  );
  assert.equal(badJsonIssues[0]?.code, "objective_evidence_invalid");

  const arrayRoot = tempDir(t);
  const arrayArtifact = writeVerifiedV2Run(arrayRoot, {artifact_content: "[]\n"});
  const arrayIssues: AuditIssue[] = [];
  validateObjectiveEvidence(
    arrayRoot,
    event,
    arrayArtifact.verdictData,
    result,
    arrayIssues,
    11,
    limits(),
  );
  assert.equal(arrayIssues[0]?.code, "objective_evidence_provenance_mismatch");

  const provRoot = tempDir(t);
  const prov = writeVerifiedV2Run(provRoot, {artifact_schema: "wrong"});
  const provIssues: AuditIssue[] = [];
  validateObjectiveEvidence(
    provRoot,
    event,
    prov.verdictData,
    result,
    provIssues,
    12,
    limits(),
  );
  assert.equal(provIssues[0]?.code, "objective_evidence_provenance_mismatch");

  const boolArtifactRoot = tempDir(t);
  const boolArtifact = writeVerifiedV2Run(boolArtifactRoot, {
    world_revision: 1,
    artifact_world_revision: true,
  });
  const boolIssues: AuditIssue[] = [];
  assert.equal(
    validateObjectiveEvidence(
      boolArtifactRoot,
      event,
      boolArtifact.verdictData,
      {run_id: "run_verified"},
      boolIssues,
      13,
      limits(),
    )[1],
    true,
  );

  const multiRoot = tempDir(t);
  const multi = writeVerifiedV2Run(multiRoot);
  const multiData = structuredClone(multi.verdictData) as Fields;
  const secondRef: Fields = {
    ...((multiData["evidence"] as Fields[])[0]!),
    evidence_id: `sha256:${"b".repeat(64)}`,
    action_id: "second",
    artifact_hash: "b".repeat(64),
    artifact_ref: `evidence/sha256/${"b".repeat(64)}.json`,
  };
  (multiData["evidence"] as Fields[]).push(secondRef);
  const multiIssues: AuditIssue[] = [];
  assert.equal(
    validateObjectiveEvidence(
      multiRoot,
      event,
      multiData,
      result,
      multiIssues,
      14,
      limits(),
    )[1],
    false,
  );
  assert.equal(multiIssues[0]?.code, "objective_evidence_missing_or_unsafe");
});
