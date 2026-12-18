import assert from "node:assert/strict";
import {test} from "node:test";
import {
  auditRetrospective,
  parseNoteSections,
  priorSummaryFor,
  renderBlackboard,
  renderRetrospective,
  retrospectiveAuditFailureLine,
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
  assert.equal(quality.substantive, 1);
  assert.equal(quality.hypothesisOnly, 0);
  assert.equal(quality.withFacts, 1);
  assert.equal(quality.retentionRate, 0.5);
  assert.equal(quality.actionableNextSteps, 1);
  assert.equal(quality.sourceTraceable, 1);
  assert.equal(quality.provenanceRate, 1);
  assert.equal(quality.missing, 1);
  assert.equal(quality.missingRate, 0.5);
  assert.equal(quality.distinctFactStatements, 1);
  assert.equal(quality.driverVersion, "0.8.0");
});

test("hypothesis-only notes do not inflate substantive retention or provenance", () => {
  const entries = [
    {unique_code: "h1", name: "Hypothesis only"},
    {unique_code: "c1", name: "Substantive"},
  ];
  const notes = new Map([
    ["h1", "## Current Hypothesis\n- maybe SSTI"],
    ["c1", "## Confirmed Facts\n- port 80 open\n## Next Concrete Step\n- fuzz"],
  ]);
  const quality = summaryQuality(entries, notes);
  assert.equal(quality.total, 2);
  assert.equal(quality.structured, 2);
  assert.equal(quality.substantive, 1);
  assert.equal(quality.hypothesisOnly, 1);
  assert.equal(quality.withFacts, 1);
  assert.equal(quality.retentionRate, 0.5);
  assert.equal(quality.sourceTraceable, 1);
  assert.equal(quality.provenanceRate, 1);
  assert.equal(quality.missing, 1);
  assert.equal(quality.missingRate, 0.5);
  const only = summaryQuality([entries[0]!], new Map([["h1", notes.get("h1")!]]));
  assert.equal(only.substantive, 0);
  assert.equal(only.retentionRate, 0);
  assert.equal(only.provenanceRate, 0);
  assert.equal(only.distinctFactStatements, 0);
  const text = renderRetrospective({
    entries: [entries[0]!],
    directions: new Map([["h1", "web"]]),
    notes,
  });
  assert.match(text, /summary retention: 0\/1/);
  assert.match(text, /hypothesis-only: 1/);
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

  const emptyBodies = text.replace(/^- (confirmed facts|ruled out|current hypothesis|next concrete step):.*$/gm, "");
  const stripped = auditRetrospective({text: emptyBodies, entries, directions, notes});
  assert.equal(stripped.passed, false);
  assert.ok(stripped.missingFields > 0 || stripped.blocksWithoutContent > 0);
  assert.equal(stripped.fieldsChecked, 0);

  const emptyUnstructured = renderRetrospective({
    entries: [{unique_code: "u1", name: "U1"}],
    directions: new Map([["u1", "web"]]),
    notes: new Map(),
  });
  const markerStripped = auditRetrospective({
    text: emptyUnstructured.replace(/^- no structured note.*$/gm, ""),
    entries: [{unique_code: "u1", name: "U1"}],
    notes: new Map(),
  });
  assert.equal(markerStripped.passed, false);
  assert.equal(markerStripped.blocksWithoutContent, 1);
});

test("long notes keep every retrospective block inside the budget and pass audit", () => {
  const entries = Array.from({length: 10}, (_, index) => ({
    unique_code: `c${index}`,
    name: `Challenge ${index}`,
    flag_count: 1,
    correct_flag_count: index < 5 ? 1 : 0,
  }));
  const notes = new Map(entries.map((entry, index) => [
    entry.unique_code,
    `## Confirmed Facts\n${`fact-${index} `.repeat(220)}\n` +
      `## Ruled Out\n${`ruled-${index} `.repeat(220)}\n` +
      `## Current Hypothesis\n${`hyp-${index} `.repeat(150)}\n` +
      `## Next Concrete Step\n${`next-${index} `.repeat(150)}`,
  ]));
  const text = renderRetrospective({
    entries,
    directions: new Map(entries.map((entry) => [entry.unique_code, "web"])),
    notes,
  });
  assert.ok(text.length <= 8000, `retrospective is ${text.length} chars`);
  for (const entry of entries) {
    assert.ok(text.includes(`### ${entry.unique_code} —`), entry.unique_code);
  }
  const report = auditRetrospective({
    text,
    entries,
    directions: new Map(entries.map((entry) => [entry.unique_code, "web"])),
    notes,
  });
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.missingBlocks, 0);
  assert.equal(report.presentBlocks, entries.length);
  assert.equal(report.missingFields, 0);
  assert.equal(report.untraceableFields, 0);
  assert.equal(report.blocksWithoutContent, 0);
});

test("family notes yield to required blocks when the retrospective limit is tight", () => {
  const entries = [
    {unique_code: "u1", name: "Unsolved", flag_count: 1, correct_flag_count: 0},
    {unique_code: "s1", name: "Solved", flag_count: 1, correct_flag_count: 1},
  ];
  const notes = new Map<string, string>();
  const text = renderRetrospective({
    entries,
    directions: new Map([["u1", "web"], ["s1", "web"]]),
    notes,
    families: "family-tactic ".repeat(100),
    maxChars: 1000,
  });
  assert.ok(text.length <= 1000, `retrospective is ${text.length} chars`);
  assert.ok(text.includes("### u1 —"));
  assert.ok(text.includes("### s1 —"));
  const report = auditRetrospective({text, entries, notes});
  assert.equal(report.passed, true, JSON.stringify(report));
});

test("retrospective audit failure line reports every counter", () => {
  const line = retrospectiveAuditFailureLine({
    schemaPresent: true,
    driverVersionPresent: true,
    expectedBlocks: 10,
    presentBlocks: 4,
    missingBlocks: 6,
    blocksWithSourceRef: 4,
    missingSourceRefs: 0,
    blocksWithContent: 4,
    blocksWithoutContent: 0,
    fieldsChecked: 16,
    expectedFields: 16,
    missingFields: 0,
    untraceableFields: 0,
    contradictions: 0,
    qualityClaimsConsistent: true,
    distinctSourceNotes: 4,
    distinctFactStatements: 4,
    passed: false,
  });
  for (const token of [
    "missing_blocks=6",
    "missing_source_refs=0",
    "missing_fields=0",
    "blocks_without_content=0",
    "untraceable=0",
    "contradictions=0",
    "schema=true",
    "version=true",
    "quality_claims=true",
  ]) {
    assert.ok(line.includes(token), token);
  }
});
