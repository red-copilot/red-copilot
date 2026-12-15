import assert from "node:assert/strict";
import {test} from "node:test";
import {
  collapseWhitespace,
  codePointLength,
  errorDescription,
  errorName,
  isRecord,
  isSystemError,
  parseIntegerStrict,
  pyTruthy,
  quotePython,
  requiredEnv,
  sliceCodePoints,
  sliceCodePointsEnd,
  sleepSeconds,
  systemError,
  toInteger,
} from "../../src/harness/hosted/util.mts";

test("hosted util functions mirror Python value handling", async () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);
  for (const value of [null, undefined, false, 0, ""]) assert.equal(pyTruthy(value), false);
  assert.equal(pyTruthy(Number.NaN), true);
  assert.equal(pyTruthy([]), false);
  assert.equal(pyTruthy([1]), true);
  assert.equal(pyTruthy({}), false);
  assert.equal(pyTruthy({a: 1}), true);
  assert.equal(pyTruthy("x"), true);
  assert.equal(errorName(new TypeError("x")), "TypeError");
  assert.equal(errorName("oops"), "string");
  assert.equal(errorDescription(new SyntaxError("bad")), "malformed JSON response");
  const solverError = new Error("HTTP 500");
  solverError.name = "SolverError";
  assert.equal(errorDescription(solverError), "HTTP 500");
  const commanderError = new Error("commander failed");
  commanderError.name = "CommanderError";
  assert.equal(errorDescription(commanderError), "commander failed");
  assert.equal(errorDescription(new RangeError("x")), "RangeError");
  assert.equal(errorDescription("plain"), "unknown error");
  assert.equal(isSystemError(systemError("x", "EPIPE")), true);
  assert.equal(isSystemError(new Error("x")), false);
  assert.equal(isSystemError(null), false);
  assert.throws(() => requiredEnv({}, "MISSING"), (error: unknown) =>
    (error as Error).name === "KeyError");
  assert.equal(requiredEnv({X: ""}, "X"), "");
  assert.equal(toInteger(true, 9), 1);
  assert.equal(toInteger(false, 9), 0);
  assert.equal(toInteger(3.9, 9), 3);
  assert.equal(toInteger(Number.POSITIVE_INFINITY, 9), 9);
  assert.equal(toInteger(" 42 ", 9), 42);
  assert.equal(toInteger("bad", 9), 9);
  assert.equal(toInteger(null, 9), 9);
  assert.equal(parseIntegerStrict(" -7 "), -7);
  assert.throws(() => parseIntegerStrict("1.5"), /invalid integer/);
  assert.equal(codePointLength("😀a"), 2);
  assert.equal(sliceCodePoints("😀abc", 2), "😀a");
  assert.equal(sliceCodePoints("abc", 0), "");
  assert.equal(sliceCodePointsEnd("abc", 2), "bc");
  assert.equal(sliceCodePointsEnd("abc", 0), "");
  assert.equal(sliceCodePointsEnd("abc", 10), "abc");
  assert.equal(collapseWhitespace("  a\t b\n c "), "a b c");
  assert.equal(quotePython("a b!'()*"), "a%20b%21%27%28%29%2A");
  const started = Date.now();
  await sleepSeconds(0);
  assert.ok(Date.now() - started >= 0);
});
