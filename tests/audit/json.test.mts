import assert from "node:assert/strict";
import {test} from "node:test";

import {
  codePointLength,
  decodeJsonBytes,
  isPythonInt,
  isRecord,
  parseJsonBytes,
  parseJsonText,
  pyEqual,
  pyGet,
  pyTruthy,
} from "../../src/harness/audit/json.mts";
import type {Fields} from "../../src/harness/audit/types.mts";

test("json parser handles primitives, escapes and nesting", () => {
  assert.equal(parseJsonText(" true "), true);
  assert.equal(parseJsonText("false"), false);
  assert.equal(parseJsonText("null"), null);
  assert.equal(parseJsonText('"a\\"\\\\\\/\\b\\f\\n\\r\\t"'), 'a"\\/\b\f\n\r\t');
  assert.equal(parseJsonText('"\\u0041\\u00e9\\ud83d\\ude00"'), "Aé😀");
  assert.deepEqual(parseJsonText("{}"), {});
  assert.deepEqual(parseJsonText("[]"), []);
  assert.deepEqual(parseJsonText("[1, true, null, {\"a\": [2]}]"), [
    1,
    true,
    null,
    {a: [2]},
  ]);
});

test("json parser copies Python number semantics and token kinds", () => {
  const parsed = parseJsonText(
    '{"int":3,"negzero":-0,"float":3.0,"exp":1.2e+3,"neg":-2,"big":1e999}',
    {rejectNonFinite: false},
  ) as Fields;
  assert.equal(parsed["int"], 3);
  assert.equal(parsed["float"], 3);
  assert.equal(parsed["exp"], 1200);
  assert.equal(parsed["neg"], -2);
  assert.equal(parsed["big"], Number.POSITIVE_INFINITY);
  assert.equal(Object.is(parsed["negzero"], 0), true);
  assert.equal(isPythonInt(parsed["int"], parsed, "int"), true);
  assert.equal(isPythonInt(parsed["float"], parsed, "float"), false);
  assert.equal(isPythonInt(parsed["big"], parsed, "big"), false);
  assert.equal(isPythonInt(true, parsed, "int"), false);
  assert.equal(isPythonInt(3), true);
  assert.equal(isPythonInt(3.5), false);
  assert.equal(isPythonInt(Number.NaN), false);
  assert.equal(isPythonInt("3"), false);

  const constants = parseJsonText('{"n":NaN,"i":Infinity,"m":-Infinity}', {
    allowConstants: true,
  }) as Fields;
  assert.equal(Number.isNaN(constants["n"]), true);
  assert.equal(constants["i"], Number.POSITIVE_INFINITY);
  assert.equal(constants["m"], Number.NEGATIVE_INFINITY);
  assert.equal(isPythonInt(constants["n"], constants, "n"), false);
  assert.equal(isPythonInt(constants["i"], constants, "i"), false);
});

test("json parser rejects malformed documents and constants by default", () => {
  for (const bad of [
    "",
    " ",
    "tru",
    "truex",
    "nul",
    "nullx",
    "falsex",
    "x",
    "[",
    "[1 2]",
    "[1,]",
    "{",
    "{a:1}",
    '{"a" 1}',
    '{"a":1 "b":2}',
    '{"a":1,}',
    '{"a":}',
    '"unterminated',
    '"\\',
    '"\\x"',
    '"\\u12"',
    '"\\u123g"',
    '"\n"',
    "01",
    "-01",
    "-x",
    "+1",
    ".5",
    "1.",
    "1e",
    "1e+",
    "1e999",
    "NaN",
    "Infinity",
    "-Infinity",
  ]) {
    assert.throws(() => parseJsonText(bad), Error, `expected error for ${bad}`);
  }
  assert.equal(Object.is(parseJsonText("-0"), 0), true);
  assert.equal(
    parseJsonText("-Infinity", {allowConstants: true}),
    Number.NEGATIVE_INFINITY,
  );
  assert.equal(parseJsonText("1e999", {rejectNonFinite: false}), Infinity);
  assert.equal(Number.isNaN(parseJsonText("NaN", {allowConstants: true}) as number), true);
});

test("json parser stores duplicate keys and __proto__ safely", () => {
  const parsed = parseJsonText('{"dup":1,"dup":2,"__proto__":{"polluted":true}}') as Fields;
  assert.equal(parsed["dup"], 2);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true);
  assert.deepEqual(parsed["__proto__"], {polluted: true});
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  const nested = parseJsonText('{"x":{"y":1.0}}') as Fields;
  assert.equal(isPythonInt((nested["x"] as Fields)["y"], nested["x"] as Fields, "y"), false);
  const overwritten = parseJsonText('{"x":1,"x":1.5}') as Fields;
  assert.equal(isPythonInt(overwritten["x"], overwritten, "x"), false);
});

test("json bytes decode UTF-8, BOM and UTF-16 inputs", () => {
  assert.deepEqual(parseJsonBytes(Buffer.from('{"a":1}')), {a: 1});
  assert.deepEqual(parseJsonBytes(Buffer.from("[]")), []);
  assert.deepEqual(parseJsonBytes(Buffer.from("\ufeff{}")), {});
  const utf16le = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('{"a":1}', "utf16le"),
  ]);
  assert.deepEqual(parseJsonBytes(utf16le), {a: 1});
  const utf16beBody = Buffer.from('{"a":1}', "utf16le").swap16();
  const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16beBody]);
  assert.deepEqual(parseJsonBytes(utf16be), {a: 1});
  assert.throws(() => decodeJsonBytes(Buffer.from([0xff, 0xfe, 0x00])));
  assert.throws(() => decodeJsonBytes(Buffer.from([0xff])));
  assert.throws(() => decodeJsonBytes(Buffer.from([0xff, 0xfe, 0x00, 0x00])));
  assert.throws(() => decodeJsonBytes(Buffer.from([0x00, 0x00, 0xfe, 0xff])));
  assert.equal(decodeJsonBytes(Buffer.from("ok")), "ok");
});

test("python equality, truthiness and field helpers match legacy semantics", () => {
  assert.equal(pyEqual(null, undefined), true);
  assert.equal(pyEqual(null, 0), false);
  assert.equal(pyEqual(true, true), true);
  assert.equal(pyEqual(true, false), false);
  assert.equal(pyEqual(true, 1), true);
  assert.equal(pyEqual(false, 0), true);
  assert.equal(pyEqual(1, true), true);
  assert.equal(pyEqual(0, false), true);
  assert.equal(pyEqual(true, "1"), false);
  assert.equal(pyEqual("1", true), false);
  assert.equal(pyEqual(1, 1.0), true);
  assert.equal(pyEqual(1, "1"), false);
  assert.equal(pyEqual("1", 1), false);
  assert.equal(pyEqual("a", "a"), true);
  assert.equal(pyEqual("a", "b"), false);
  assert.equal(pyEqual([1, true], [1, 1]), true);
  assert.equal(pyEqual([1], [1, 2]), false);
  assert.equal(pyEqual([1], {0: 1}), false);
  assert.equal(pyEqual({a: 1, b: true}, {b: 1, a: 1}), true);
  assert.equal(pyEqual({a: 1}, {a: 1, b: 2}), false);
  assert.equal(pyEqual({a: 1}, {b: 1}), false);
  assert.equal(pyEqual({a: 1}, {a: 2}), false);
  assert.equal(pyEqual({a: 1}, [1]), false);
  assert.equal(pyEqual(1n, 1n), false);
  assert.equal(pyEqual(Number.NaN, Number.NaN), false);

  assert.equal(pyTruthy(null), false);
  assert.equal(pyTruthy(undefined), false);
  assert.equal(pyTruthy(false), false);
  assert.equal(pyTruthy(true), true);
  assert.equal(pyTruthy(0), false);
  assert.equal(pyTruthy(-0), false);
  assert.equal(pyTruthy(Number.NaN), true);
  assert.equal(pyTruthy(""), false);
  assert.equal(pyTruthy("x"), true);
  assert.equal(pyTruthy([]), false);
  assert.equal(pyTruthy([1]), true);
  assert.equal(pyTruthy({}), false);
  assert.equal(pyTruthy({a: 1}), true);
  assert.equal(pyTruthy(() => undefined), true);

  assert.equal(pyGet({a: 1}, "a"), 1);
  assert.equal(pyGet({a: 1}, "missing"), null);
  assert.equal(pyGet({a: null}, "a"), null);
  assert.equal(isRecord({}), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord("x"), false);
  assert.equal(codePointLength("😀é"), 2);
});
