import assert from "node:assert/strict";
import {test} from "node:test";
import {
  AgentError,
  codePointLength,
  codePointSlice,
  encodeLine,
  hasOwn,
  isRecord,
  pythonStr,
  pythonStrip,
  pyJsonStringify,
  pyTruthy,
} from "../../src/harness/pi_container/util.mts";

test("record, truthiness and python string helpers cover all value kinds", () => {
  assert.equal(new AgentError("boom").name, "AgentError");
  assert.equal(new AgentError("boom").message, "boom");
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord("text"), false);
  assert.equal(hasOwn({alpha: 1}, "alpha"), true);
  assert.equal(hasOwn({alpha: 1}, "beta"), false);
  assert.equal(pyTruthy(null), false);
  assert.equal(pyTruthy(undefined), false);
  assert.equal(pyTruthy(false), false);
  assert.equal(pyTruthy(true), true);
  assert.equal(pyTruthy(0), false);
  assert.equal(pyTruthy(1), true);
  assert.equal(pyTruthy(""), false);
  assert.equal(pyTruthy("x"), true);
  assert.equal(pyTruthy(0n), false);
  assert.equal(pyTruthy(1n), true);
  assert.equal(pyTruthy([]), false);
  assert.equal(pyTruthy([1]), true);
  assert.equal(pyTruthy({}), false);
  assert.equal(pyTruthy({a: 1}), true);
  assert.equal(pyTruthy(() => 1), true);

  assert.equal(pythonStr("raw"), "raw");
  assert.equal(pythonStr(null), "None");
  assert.equal(pythonStr(undefined), "None");
  assert.equal(pythonStr(true), "True");
  assert.equal(pythonStr(false), "False");
  assert.equal(pythonStr(12), "12");
  assert.equal(pythonStr(1n), "1");
  assert.equal(pythonStr(["a", 1, null, true]), "['a', 1, None, True]");
  assert.equal(pythonStr({a: "it's\\ok", b: [2]}), "{'a': 'it\\'s\\\\ok', 'b': [2]}");
  assert.equal(pythonStr(() => 1), "() => 1");
});

test("code point and python strip helpers handle unicode whitespace", () => {
  assert.equal(codePointLength("😀a"), 2);
  assert.equal(codePointSlice("😀ab", 0), "");
  assert.equal(codePointSlice("😀ab", -1), "");
  assert.equal(codePointSlice("😀ab", 2), "😀a");
  assert.equal(codePointSlice("😀ab", 10), "😀ab");
  assert.equal(pythonStrip("\u3000 hi \t"), "hi");
  assert.equal(pythonStrip(" \u2028\n padded \u00a0"), "padded");
});

test("pyJsonStringify matches python formatting across JSON values", () => {
  assert.equal(pyJsonStringify(null), "null");
  assert.equal(pyJsonStringify(undefined), "null");
  assert.equal(pyJsonStringify(true), "true");
  assert.equal(pyJsonStringify(false), "false");
  assert.equal(pyJsonStringify(3), "3");
  assert.equal(pyJsonStringify(1.5), "1.5");
  assert.equal(pyJsonStringify(-0), "-0.0");
  assert.equal(pyJsonStringify(Number.NaN), "NaN");
  assert.equal(pyJsonStringify(Number.POSITIVE_INFINITY), "Infinity");
  assert.equal(pyJsonStringify(Number.NEGATIVE_INFINITY), "-Infinity");
  assert.equal(pyJsonStringify(2n), "2");
  assert.equal(
    pyJsonStringify('a"b\\c\b\f\n\r\t\x01/😀'),
    '"a\\"b\\\\c\\b\\f\\n\\r\\t\\u0001/😀"',
  );
  assert.equal(pyJsonStringify([1, "x", null]), '[1, "x", null]');
  assert.equal(pyJsonStringify({b: 1, a: {d: 2, c: 3}}), '{"b": 1, "a": {"d": 2, "c": 3}}');
  assert.equal(
    pyJsonStringify({b: 1, a: {d: 2, c: 3}}, {sortKeys: true}),
    '{"a": {"c": 3, "d": 2}, "b": 1}',
  );
  assert.equal(pyJsonStringify({a: 1, b: [true, 2]}, {compact: true}), '{"a":1,"b":[true,2]}');
  assert.equal(
    pyJsonStringify({missing: undefined, fn: () => 1}),
    '{"missing": null, "fn": "() => 1"}',
  );
  assert.equal(encodeLine({type: "x", data: {n: 1}}), '{"type":"x","data":{"n":1}}\n');
});
