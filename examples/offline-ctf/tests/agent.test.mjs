import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";

const binary = fileURLToPath(new URL("../run.sh", import.meta.url));
const sha = s => createHash("sha256").update(s).digest("hex");
const canIsolate = spawnSync("/usr/bin/unshare", ["-Ur", "true"], {encoding:"utf8"}).status === 0;
function isolated(name, fn) {
  return test(name, {skip: canIsolate ? false : "unprivileged user/network namespaces unavailable"}, fn);
}
function run(challenges) {
  const input = JSON.stringify({version:1, challenges});
  const result = spawnSync(binary, ["-"], {input, encoding:"utf8", timeout:10000});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function puzzle(text, id = "demo") {
  return {id, text};
}

isolated("TypeScript selects successive codecs, digest confirms only the expected answer", () => {
  const answer = "flag{离线测试}";
  const text = Buffer.from(Buffer.from(answer).toString("hex")).toString("base64");
  const report = run([{id:"test", text, answerSha256:sha(answer)}]);
  assert.equal(report.results[0].status, "verified");
  assert.equal(report.results[0].answers[0].value, answer);
  assert.deepEqual(report.results[0].answers[0].steps, ["base64", "hex"]);
});

isolated("unconfirmed answers, conflicting answers and unsolved puzzles stay distinct", () => {
  const a = "flag{one}";
  const b = "flag{two}";
  const report = run([
    puzzle(a, "p1"), puzzle(a+" "+b, "p2"), puzzle("hello", "p3"),
    {...puzzle(a, "p4"), answerSha256:sha(b)},
    {...puzzle(a+" "+b, "p5"), answerSha256:sha(b)},
  ]);
  assert.deepEqual(report.results.map(r => r.status),
    ["candidate", "ambiguous", "unsolved", "mismatch", "verified"]);
  assert.equal(report.results[4].answers[0].value, b);
});

isolated("input cannot supply commands, hosts, paths, duplicate IDs or excess data", () => {
  for (const tasks of [
    [{...puzzle("hello"), command:"noop"}], [{...puzzle("x"), url:"https://example.invalid"}],
    [{...puzzle("hello"), file:"x"}], [puzzle("x"),puzzle("y")], [puzzle("x".repeat(4097))],
    [{...puzzle("x"),prefix:".*"}], [{...puzzle("x"),answerSha256:"x"}], [],
  ]) {
    const r = spawnSync(binary, ["-"], {input:JSON.stringify({version:1, challenges:tasks})});
    assert.equal(r.status, 2);
    assert.equal(r.stdout.length, 0);
  }
});

isolated("demo runs disconnected with all expected answers", () => {
  const run = spawnSync(binary, ["--demo"], {encoding:"utf8"});
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.verified, 6);
  assert.equal(report.stats.adapterStarts, 0);
  assert.deepEqual(report.results.flatMap(r => r.answers[0].steps),
    ["base64","hex","rot13","reverse","binary","decimal","base32","percent"]);
});

isolated("HTML, UTF-16 escapes, escaped bytes and ASCII85 are decoded as data", () => {
  const inputs = ["flag&#123;hello&#125;", "flag\\u007b\\ud83c\\udf1f\\u007d",
    "\\x66\\x6c\\x61\\x67\\x7bhello\\x7d", "<~Ao(mgHY?u,Ci=_~>"];
  const report = run(inputs.map((s,i) => puzzle(s, "p"+i)));
  assert.deepEqual(report.results.map(r => r.answers[0].steps[0]),
    ["html","unicode","hexEscape","ascii85"]);
  assert.equal(report.results[1].answers[0].value, "flag{🌟}");
});

isolated("identical inputs share transformations but never another puzzle's verification", () => {
  const text = Buffer.from("flag{one} flag{two}").toString("base64");
  const report = run(["one","two","absent"].map((id) =>
    ({text, id, answerSha256:sha("flag{"+id+"}")})));
  assert.equal(report.stats.adapterStarts, 0);
  assert.ok(report.stats.reusedTexts >= 2);
  assert.deepEqual(report.results.map(r => r.status), ["verified","verified","mismatch"]);
  assert.equal(report.results[0].answers[0].value, "flag{one}");
  assert.equal(report.results[1].answers[0].value, "flag{two}");
});

isolated("a direct match needs no Python adapter", () => {
  const report = run([puzzle("flag{one}")]);
  assert.equal(report.stats.adapterStarts, 0);
});

isolated("five layers are processed and the sixth is explicitly bounded", () => {
  let x = "flag{five}";
  for (let i = 0; i < 5; i++) x = Buffer.from(x).toString("base64");
  const report = run([puzzle(x, "five"), puzzle(Buffer.from(x).toString("base64"), "six")]);
  assert.equal(report.results[0].answers[0].steps.length, 5);
  assert.equal(report.results[1].status, "unsolved");
  assert.equal(report.results[1].limited, true);
  assert.ok(report.results[1].textsChecked <= 48);
});

isolated("plain UTF-8 text on stdin needs no JSON", () => {
  const r = spawnSync(binary, ["--text", "-"], {input:"synt{grfg}\n", encoding:"utf8"});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).results[0].answers[0].value, "flag{test}");
});

isolated("non-regular files, invalid UTF-8 and truncated JSON produce no answers", () => {
  for (const [args, input] of [[["/dev/null"], ""], [["-"],Buffer.from([255])], [["-"],"{"]]) {
    const result = spawnSync(binary, args, {input});
    assert.equal(result.status, 2);
    assert.equal(result.stdout.length, 0);
  }
});

isolated("the bundled text solver runs without permission to spawn a decoder", () => {
  const entry = fileURLToPath(new URL("../agent.mjs", import.meta.url));
  const fixture = fileURLToPath(new URL("../demo.json", import.meta.url));
  const r = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=" + entry, "--allow-fs-read=" + fixture, entry, "--demo",
  ], {encoding:"utf8", timeout:5000});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).verified, 6);
});

isolated("strict bytes, padding and Unicode checks reject partially valid input", () => {
  const inputs = [
    Buffer.from("flag{good}").toString("base64").slice(0, -1),
    "102,108,97,103,123,321,125", "flag%7B%c0%af%7D", "flag\\u007b\\ud800\\u007d",
    "flag%7B%00%7D", "<~uuuuu~>", "666c61677bff7d",
  ];
  for (const result of run(inputs.map((s, i) => puzzle(s, "p" + i))).results) {
    assert.equal(result.status, "unsolved", result.id);
  }
});

isolated("named HTML entities, percent literals and URL-safe Base64 retain Unicode", () => {
  const inputs = [
    "flag&lbrace;A&amp;B&rbrace;", "flag%7B75%🌟%7D",
    Buffer.from("flag{🌟}").toString("base64url"), "flag\\x7B\\xe4\\xbd\\xa0\\x7D",
  ];
  const report = run(inputs.map((v,i) => puzzle(v,"s"+i)));
  assert.deepEqual(report.results.map(r => r.answers[0].value),
    ["flag{A&B}", "flag{75%🌟}", "flag{🌟}", "flag{你}"]);
});
