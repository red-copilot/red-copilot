import assert from "node:assert/strict";
import {test} from "node:test";
import {
  AgentError,
  codePointLength,
  codePointSlice,
  fieldOrNull,
  getField,
  hasOwn,
  headTailClip,
  isRecord,
  MAX_TRACE_STRING_CHARS,
  pythonRstrip,
  pythonStr,
  pythonStrip,
  pyTruthy,
  redactString,
  sanitizeObservabilityData,
} from "../../src/harness/pi_adapter/util.mts";
import type {Fields} from "../../src/harness/pi_adapter/util.mts";

test("record and field helpers preserve absent, null and undefined values", () => {
  assert.equal(new AgentError("boom").name, "AgentError");
  assert.equal(new AgentError("boom").message, "boom");
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord("text"), false);
  assert.equal(hasOwn({alpha: 1}, "alpha"), true);
  assert.equal(hasOwn({alpha: 1}, "beta"), false);
  assert.equal(getField({alpha: 1}, "alpha", 0), 1);
  assert.equal(getField({alpha: null}, "alpha", 0), null);
  assert.equal(getField({}, "alpha", "fallback"), "fallback");
  assert.equal(fieldOrNull({alpha: 1}, "alpha"), 1);
  assert.equal(fieldOrNull({alpha: null}, "alpha"), null);
  assert.equal(fieldOrNull({alpha: undefined}, "alpha"), null);
  assert.equal(fieldOrNull({}, "alpha"), null);
});

test("python truthiness matches empty containers and zero", () => {
  assert.equal(pyTruthy(null), false);
  assert.equal(pyTruthy(undefined), false);
  assert.equal(pyTruthy(false), false);
  assert.equal(pyTruthy(true), true);
  assert.equal(pyTruthy(0), false);
  assert.equal(pyTruthy(1), true);
  assert.equal(pyTruthy(Number.NaN), true);
  assert.equal(pyTruthy(""), false);
  assert.equal(pyTruthy("x"), true);
  assert.equal(pyTruthy(0n), false);
  assert.equal(pyTruthy(1n), true);
  assert.equal(pyTruthy([]), false);
  assert.equal(pyTruthy([1]), true);
  assert.equal(pyTruthy({}), false);
  assert.equal(pyTruthy({a: 1}), true);
  assert.equal(pyTruthy(() => 1), true);
});

test("python string and code point helpers handle unicode", () => {
  assert.equal(pythonStr("raw"), "raw");
  assert.equal(pythonStr(null), "None");
  assert.equal(pythonStr(undefined), "None");
  assert.equal(pythonStr(true), "True");
  assert.equal(pythonStr(false), "False");
  assert.equal(pythonStr(12), "12");
  assert.equal(pythonStr(7n), "7");
  assert.equal(pythonStr(["a", 1]), "['a', 1]");
  assert.equal(pythonStr({a: "it's\\ok"}), "{'a': 'it\\'s\\\\ok'}");
  assert.equal(pythonStr(() => 1), "() => 1");
  assert.equal(codePointLength("😀a"), 2);
  assert.equal(codePointSlice("😀ab", 2), "😀a");
  assert.equal(codePointSlice("abc", 0), "");
  assert.equal(codePointSlice("abc", 5), "abc");
  assert.equal(pythonStrip("\u3000 hi \t"), "hi");
  assert.equal(pythonRstrip("hi \u2028"), "hi");
  assert.equal(pythonRstrip("hi\u00a0"), "hi");
});

test("headTailClip bounds values and keeps line-aligned edges", () => {
  assert.equal(headTailClip("value", 0), "");
  assert.equal(headTailClip("value", -1), "");
  assert.equal(headTailClip("small", 10), "small");
  const head = "head-0\nhead-1\nhead-2\n";
  const tail = "tail-0\ntail-1\nSUMMARY\n";
  const value = head + "X".repeat(2000) + tail;
  const clipped = headTailClip(value, 200);
  assert.ok(clipped.startsWith("head-0\n"));
  assert.ok(clipped.endsWith("tail-1\nSUMMARY\n"));
  assert.match(clipped, /\[truncated \d+ chars\]/);
  assert.ok(codePointLength(clipped) <= 200);
  assert.ok(!clipped.includes("XXXX"));
  const noNewlines = headTailClip("a".repeat(500), 100);
  assert.match(noNewlines, /\[truncated 425 chars\]/);
  assert.equal(codePointLength(noNewlines), 100);
  const tailNoNewline = headTailClip("abc\ndef" + "Z".repeat(500) + "tail", 100);
  assert.ok(tailNoNewline.startsWith("abc\n"));
  assert.ok(tailNoNewline.endsWith("tail"));
  for (const limit of [1, 10, 30, 80]) {
    const tiny = headTailClip("😀abc\ndef\n" + "Q".repeat(300), limit);
    assert.ok(codePointLength(tiny) <= limit);
  }
  const unicode = headTailClip("😀".repeat(200), 60);
  assert.ok(codePointLength(unicode) <= 60);
  assert.match(unicode, /\[truncated 165 chars\]/);
});

test("redactString scrubs secrets and truncates long text", () => {
  assert.equal(redactString("api_key=SECRET, password: hunter2"), "[REDACTED], [REDACTED]");
  assert.equal(redactString("Authorization: Bearer abc.def"), "[REDACTED]");
  assert.equal(redactString("see Bearer abc.def and a@b.com"), "see Bearer [REDACTED] and [REDACTED_EMAIL]");
  assert.equal(redactString("token=one"), "[REDACTED]");
  const boundary = "a".repeat(MAX_TRACE_STRING_CHARS);
  assert.equal(redactString(boundary), boundary);
  const long = redactString("a".repeat(MAX_TRACE_STRING_CHARS + 1));
  assert.ok(long.endsWith("\u2026[TRUNCATED]"));
  assert.equal(long.length, MAX_TRACE_STRING_CHARS + "\u2026[TRUNCATED]".length);
});

test("sanitizeObservabilityData redacts keys, bounds containers and depth", () => {
  const sanitized = sanitizeObservabilityData({
    output: "hello",
    api_key: "secret",
    nested: {password: "hunter2", list: ["Bearer abc", 3, true, null]},
  });
  assert.deepEqual(sanitized, {
    output: "hello",
    api_key: "[REDACTED]",
    nested: {password: "[REDACTED]", list: ["Bearer [REDACTED]", 3, true, null]},
  });
  const manyList = Array.from({length: 101}, (_, index) => index);
  const listResult = sanitizeObservabilityData({items: manyList})["items"] as unknown[];
  assert.equal(listResult.length, 101);
  assert.equal(listResult[100], "[TRUNCATED 1 ITEMS]");
  const manyObject: Fields = {};
  for (let index = 0; index < 101; index += 1) manyObject[`field${index}`] = index;
  const objectResult = sanitizeObservabilityData(manyObject);
  assert.equal(objectResult["_truncated_fields"], 1);
  assert.equal(Object.keys(objectResult).length, 101);
  let nestedArray: unknown = "leaf";
  for (let index = 0; index < 9; index += 1) nestedArray = [nestedArray];
  assert.ok(JSON.stringify(sanitizeObservabilityData({deep: nestedArray})).includes("[MAX_DEPTH]"));
  let nestedObject: unknown = {leaf: "value"};
  for (let index = 0; index < 9; index += 1) nestedObject = {child: nestedObject};
  assert.ok(JSON.stringify(sanitizeObservabilityData({deep: nestedObject})).includes("[MAX_DEPTH]"));
  assert.deepEqual(sanitizeObservabilityData({fallback: undefined}), {fallback: "undefined"});
  assert.deepEqual(sanitizeObservabilityData([] as unknown as Fields), {});
});
