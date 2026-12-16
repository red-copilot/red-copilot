import assert from "node:assert/strict";
import {test} from "node:test";
import {
  auditRetrospective,
  parseNoteSections,
  priorSummaryFor,
  renderBlackboard,
  renderRetrospective,
  similarIntel,
  summaryQuality,
} from "../../src/harness/hosted/blackboard.mts";

const structured = {
  c1: `# c1
## Confirmed Facts
- port 8080 returns app version 2.2; flag{hidden}
## Ruled Out
- path /admin returned 404
## Current Hypothesis
- template injection in name
## Next Concrete Step
- run ffuf with the session wordlist`,
};

test("parseNoteSections extracts the four worker sections", () => {
  const sections = parseNoteSections(structured.c1);
  assert.match(sections.facts, /port 8080/);
  assert.match(sections.ruledOut, /\/admin/);
  assert.match(sections.hypothesis, /template injection/);
  assert.match(sections.nextStep, /ffuf/);
  assert.equal(parseNoteSections("plain unstructured note").facts, "");
});

test("blackboard merges structured notes with redaction and state", () => {
  const entries = [
    {unique_code: "c1", name: "Web 1", flag_count: 1, correct_flag_count: 0},
    {unique_code: "c2", name: "Web 2", flag_count: 1, correct_flag_count: 1},
  ];
  const text = renderBlackboard({
    entries,
    directions: new Map([["c1", "web"], ["c2", "web"]]),
    notes: new Map([["c1", structured.c1], ["c2", "## Confirmed Facts\nsolved fact"]]),
    activeCodes: new Set(["c1"]),
    families: "family tactic flag{hidden}",
    secretValues: ["hidden"],
  });
  assert.match(text, /Shared blackboard/);
  assert.match(text, /### c1/);
  assert.match(text, /\(active;/);
  assert.match(text, /\(solved;/);
  assert.match(text, /next step: run ffuf/);
  assert.match(text, /source: `notes\/c1.md`/);
  assert.match(text, /schema: harness\/hosted-blackboard\/v1/);
  assert.ok(!text.includes("flag{hidden}"));
});

test("similarIntel only shares structured same-direction notes", () => {
  const current = {unique_code: "c9", name: "Web 9"};
  const entries = [
    current,
    {unique_code: "c1", name: "Web 1", correct_flag_count: 1, flag_count: 1},
    {unique_code: "c2", name: "Pwn 2"},
    {unique_code: "c3", name: "Web 3"},
  ];
  const notes = new Map([
    ["c1", structured.c1],
    ["c2", "## Confirmed Facts\npwn fact"],
    ["c3", "unstructured secret-two"],
  ]);
  const text = similarIntel({
    current,
    entries,
    directions: new Map([["c9", "web"], ["c1", "web"], ["c2", "pwn"], ["c3", "web"]]),
    notes,
  });
  assert.match(text, /`c1` \(solved, web\)/);
  assert.match(text, /port 8080/);
  assert.ok(!text.includes("pwn fact"));
  assert.ok(!text.includes("secret-two"));
  assert.equal(
    similarIntel({
      current,
      entries: [current],
      directions: new Map([["c9", "web"]]),
      notes,
    }),
    "",
  );
});

test("retrospective prioritizes unsolved notes and next run steps", () => {
  const entries = [
    {unique_code: "c2", name: "Web 2", flag_count: 1, correct_flag_count: 1},
    {unique_code: "c1", name: "Web 1", flag_count: 1, correct_flag_count: 0},
    {unique_code: "c3", name: "Pwn 3", flag_count: 1, correct_flag_count: 0},
  ];
  const text = renderRetrospective({
    entries,
    directions: new Map([["c1", "web"], ["c2", "web"], ["c3", "pwn"]]),
    notes: new Map([["c1", structured.c1]]),
    attempts: new Map([["c1", 2]]),
    orderedCodes: ["c1", "c3"],
    families: "use padding",
  });
  assert.match(text, /Solved: 1\/3; unsolved: 2\./);
  assert.ok(text.indexOf("### c1") < text.indexOf("### c3"));
  assert.ok(text.indexOf("### c3") < text.indexOf("### c2"));
  assert.match(text, /attempts 2/);
  assert.match(text, /no structured note; start from the pwn playbook/);
  assert.match(text, /use padding/);
  assert.match(text, /schema: harness\/hosted-retrospective\/v1/);
  assert.match(text, /summary retention: 1\/3/);
  assert.match(text, /source-traceable notes: 1\/1/);
  assert.match(text, /distinct fact statements: 1/);
  assert.match(text, /source: `notes\/c1.md`#/);
});

test("summaryQuality reports retention, traceability and missing notes", () => {
  const quality = summaryQuality(
    [
      {unique_code: "c1", name: "Web 1"},
      {unique_code: "c3", name: "Pwn 3"},
    ],
    new Map([["c1", structured.c1], ["c3", "no headings"]]),
  );
  assert.equal(quality.total, 2);
  assert.equal(quality.structured, 1);
  assert.equal(quality.retentionRate, 0.5);
  assert.equal(quality.actionableNextSteps, 1);
  assert.equal(quality.sourceTraceable, 1);
  assert.equal(quality.provenanceRate, 1);
  assert.equal(quality.missing, 1);
  assert.equal(quality.missingRate, 0.5);
  assert.equal(quality.distinctFactStatements, 1);
  assert.equal(quality.driverVersion, "0.8.0");
});

test("priorSummaryFor selects matching code/direction and is bounded", () => {
  const prior = renderRetrospective({
    entries: [
      {unique_code: "c1", name: "Web 1"},
      {unique_code: "c2", name: "Web 2"},
    ],
    directions: new Map([["c1", "web"], ["c2", "web"]]),
    notes: new Map([["c1", structured.c1]]),
  });
  const selected = priorSummaryFor(prior, "c1", "web", 200);
  assert.match(selected, /### c1/);
  assert.ok([...selected].length <= 201);
  assert.equal(priorSummaryFor("", "c1", "web"), "");
  const fallback = priorSummaryFor("plain prior summary " + "x".repeat(500), "missing", "web", 80);
  assert.ok(fallback.startsWith("plain prior summary"));
  assert.ok([...fallback].length <= 81);
});


test("auditRetrospective independently verifies summaries against source notes", () => {
  const entries = [
    {unique_code: "c1", name: "Web 1", flag_count: 1, correct_flag_count: 0},
    {unique_code: "c2", name: "Web 2", flag_count: 1, correct_flag_count: 1},
  ];
  const directions = new Map([["c1", "web"], ["c2", "web"]]);
  const notes = new Map([
    ["c1", structured.c1],
    ["c2", "## Confirmed Facts\nsolved fact\n## Next Concrete Step\nnothing"],
  ]);
  const text = renderRetrospective({entries, directions, notes, secretValues: ["hidden"]});
  const report = auditRetrospective({text, entries, directions, notes, secretValues: ["hidden"]});
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.missingBlocks, 0);
  assert.equal(report.blocksWithSourceRef, 2);
  assert.equal(report.untraceableFields, 0);
  assert.ok(report.fieldsChecked >= 4);
  assert.equal(report.qualityClaimsConsistent, true);
  assert.equal(report.distinctSourceNotes, 2);

  const tampered = text.replace("port 8080 returns", "port 9999 returns");
  const bad = auditRetrospective({text: tampered, entries, directions, notes});
  assert.equal(bad.passed, false);
  assert.ok(bad.untraceableFields >= 1);
  assert.ok(bad.contradictions >= 1);

  const missing = auditRetrospective({text: "", entries, directions, notes});
  assert.equal(missing.missingBlocks, 2);
  assert.equal(missing.schemaPresent, false);
  assert.equal(missing.passed, false);
});
