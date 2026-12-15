import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {readPuzzles, parsePuzzles, requireValid} from "../../src/harness/offline/ctf/input.mts";
import {solve} from "../../src/harness/offline/ctf/solver.mts";
import {transform} from "../../src/harness/offline/ctf/codecs.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "ctf-unit-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("offline puzzle package validation rejects unsafe shapes and bounds", (t) => {
  assert.throws(() => requireValid(false, "bad"), /bad/);
  for (const raw of [
    "not-json",
    "[]",
    JSON.stringify({version: 2, challenges: []}),
    JSON.stringify({version: 1, challenges: []}),
    JSON.stringify({version: 1, challenges: [{id: "a"}]}),
    JSON.stringify({version: 1, challenges: [{id: "bad id", text: "x"}]}),
    JSON.stringify({version: 1, challenges: [{id: "a", text: " "}]}),
    JSON.stringify({version: 1, challenges: [{id: "a", text: "x", prefix: "1bad"}]}),
    JSON.stringify({version: 1, challenges: [{id: "a", text: "x", answerSha256: "bad"}]}),
    JSON.stringify({version: 1, challenges: [{id: "a", text: "x", extra: 1}]}),
  ]) {
    assert.throws(() => parsePuzzles(raw));
  }
  const parsed = parsePuzzles(JSON.stringify({
    version: 1,
    challenges: [{id: "a", text: " flag{x} ", answerSha256: "A".repeat(64)}],
  }));
  assert.equal(parsed[0]?.text, "flag{x}");
  assert.equal(parsed[0]?.answerSha256, "a".repeat(64));
  const dir = temp(t);
  const path = join(dir, "puzzles.json");
  writeFileSync(path, JSON.stringify({version: 1, challenges: [{id: "a", text: "flag{one}"}]}));
  assert.equal(readPuzzles(path)[0]?.id, "a");
  const textPath = join(dir, "plain.txt");
  writeFileSync(textPath, "flag{plain}");
  assert.equal(readPuzzles(textPath, true)[0]?.text, "flag{plain}");
  assert.throws(() => readPuzzles(join(dir, "missing")));
});

test("transform decodes supported encodings and rejects malformed values", () => {
  const text = "flag{codec}";
  const cases: Array<[string, string]> = [
    ["hex", Buffer.from(text).toString("hex")],
    ["base64", Buffer.from(text).toString("base64")],
    ["binary", [...Buffer.from(text)].map((b) => b.toString(2).padStart(8, "0")).join("")],
    ["decimal", [...Buffer.from(text)].join(",")],
    ["percent", encodeURIComponent(text)],
    ["html", "flag&#123;codec&#125;"],
    ["unicode", [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")],
    ["hexEscape", [...text].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")],
    ["ascii85", "<~Ao(mgHXgu)ARg,~>"],
    ["rot13", "synt{pbqrp}"],
    ["reverse", "}cedoc{galf"],
  ];
  for (const [codec, encoded] of cases) {
    assert.ok(
      transform(encoded).some((step) => step.codec === codec && step.text === text),
      `${codec}: ${JSON.stringify(transform(encoded))}`,
    );
  }
  // Base32 and invalid encodings.
  assert.ok(transform("MZWGCZ33MFRH2===").some((s) => s.text === "flag{ab}"));
  assert.ok(transform("%zz").every((s) => s.codec !== "percent"));
  assert.ok(transform("flag{").every((s) => s.codec !== "hex"));
  assert.ok(transform("<~u~>").every((s) => s.codec !== "ascii85"));
  assert.ok(transform("666c6167").some((s) => s.codec === "hex" && s.text === "flag"));
  assert.ok(transform("256,1").every((s) => s.codec !== "decimal"));
});

test("offline solver verifies, reports candidates and respects rounds", () => {
  const find = "flag{verified}";
  const digest = createHash("sha256").update(find).digest("hex");
  const verified = solve([{
    id: "a",
    text: Buffer.from(find).toString("base64"),
    answerSha256: digest,
  }]);
  assert.equal(verified.verified, 1);
  assert.equal(verified.results[0]?.status, "verified");
  const candidate = solve([{id: "b", text: "flag{candidate}"}]);
  assert.equal(candidate.results[0]?.status, "candidate");
  const mismatch = solve([{id: "c", text: "flag{candidate}", answerSha256: digest}]);
  assert.equal(mismatch.results[0]?.status, "mismatch");
  const ambiguous = solve([{id: "d", text: "flag{one} flag{two}"}]);
  assert.equal(ambiguous.results[0]?.status, "ambiguous");
  const prefixed = solve([{id: "e", text: "ctf{fixed}", prefix: "ctf", answerSha256:
    createHash("sha256").update("ctf{fixed}").digest("hex")}]);
  assert.equal(prefixed.results[0]?.status, "verified");
  const limited = solve([{id: "f", text: "flag{" + "a".repeat(300) + "}"}]);
  assert.equal(limited.results[0]?.status, "unsolved");
  assert.equal(limited.stats.decodedTexts >= 0, true);
});
