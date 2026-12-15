import assert from "node:assert/strict";
import {test} from "node:test";
import {
  JsonSyntaxError,
  pythonJsonErrorMessage,
} from "../../src/harness/pi_adapter/jsonline.mts";

test("json syntax errors carry Python-compatible positions", () => {
  assert.equal(new JsonSyntaxError("bad").name, "JSONDecodeError");
  const cases: Array<[string, string]> = [
    ["", "Expecting value: line 1 column 1 (char 0)"],
    ["not-json", "Expecting value: line 1 column 1 (char 0)"],
    ["{", "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"],
    ['{"a":}', "Expecting value: line 1 column 6 (char 5)"],
    ['{"a":1,}', "Illegal trailing comma before end of object: line 1 column 7 (char 6)"],
    ['{"a":1}{"b":2}', "Extra data: line 1 column 8 (char 7)"],
    ['"abc', "Unterminated string starting at: line 1 column 1 (char 0)"],
    ["[1,2", "Expecting ',' delimiter: line 1 column 5 (char 4)"],
    ['{"a":1 "b":2}', "Expecting ',' delimiter: line 1 column 8 (char 7)"],
    ["nul", "Expecting value: line 1 column 1 (char 0)"],
    ["truex", "Extra data: line 1 column 5 (char 4)"],
    ['{"a": 01}', "Expecting ',' delimiter: line 1 column 8 (char 7)"],
    ['"a\\q"', "Invalid \\escape: line 1 column 3 (char 2)"],
    ['"a\\u12"', "Invalid \\uXXXX escape: line 1 column 4 (char 3)"],
    ['"a\nb"', "Invalid control character at: line 1 column 3 (char 2)"],
    ["[1,]", "Illegal trailing comma before end of array: line 1 column 3 (char 2)"],
    ["[1,2,]", "Illegal trailing comma before end of array: line 1 column 5 (char 4)"],
    ['{"a" 1}', "Expecting ':' delimiter: line 1 column 6 (char 5)"],
    ['{"a"', "Expecting ':' delimiter: line 1 column 5 (char 4)"],
    ["[", "Expecting value: line 1 column 2 (char 1)"],
    ["[1", "Expecting ',' delimiter: line 1 column 3 (char 2)"],
    ["falsee", "Extra data: line 1 column 6 (char 5)"],
    ["nullx", "Extra data: line 1 column 5 (char 4)"],
    ["-", "Expecting value: line 1 column 1 (char 0)"],
    ["--1", "Expecting value: line 1 column 1 (char 0)"],
    ["01", "Extra data: line 1 column 2 (char 1)"],
    ["-01", "Extra data: line 1 column 3 (char 2)"],
    ["1.", "Extra data: line 1 column 2 (char 1)"],
    ["1.e2", "Extra data: line 1 column 2 (char 1)"],
    ["1e", "Extra data: line 1 column 2 (char 1)"],
    ["1e+", "Extra data: line 1 column 2 (char 1)"],
    ["+1", "Expecting value: line 1 column 1 (char 0)"],
    [".1", "Expecting value: line 1 column 1 (char 0)"],
    ["  ", "Expecting value: line 1 column 3 (char 2)"],
    ["\n\n x", "Expecting value: line 3 column 2 (char 3)"],
    ["[1 2]", "Expecting ',' delimiter: line 1 column 4 (char 3)"],
    ['{"a":1, "b":}', "Expecting value: line 1 column 13 (char 12)"],
    ['["x",]', "Illegal trailing comma before end of array: line 1 column 5 (char 4)"],
    ['{"a":1}\n {"b":2}', "Extra data: line 2 column 2 (char 9)"],
    ['"a\\', "Unterminated string starting at: line 1 column 1 (char 0)"],
    ['"a\\"', "Unterminated string starting at: line 1 column 1 (char 0)"],
    ['{"a":1,', "Expecting property name enclosed in double quotes: line 1 column 8 (char 7)"],
    ["[1,", "Expecting value: line 1 column 4 (char 3)"],
    ['"a\\u123g"', "Invalid \\uXXXX escape: line 1 column 4 (char 3)"],
    ['{"a":1', "Expecting ',' delimiter: line 1 column 7 (char 6)"],
    ['{"a":1, ', "Expecting property name enclosed in double quotes: line 1 column 9 (char 8)"],
    ["[1, ]", "Illegal trailing comma before end of array: line 1 column 3 (char 2)"],
    ['{"a": 1, }', "Illegal trailing comma before end of object: line 1 column 8 (char 7)"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(pythonJsonErrorMessage(input), expected, JSON.stringify(input));
  }
});

test("valid JSON forms return the fallback", () => {
  const valid = [
    "{}",
    "[]",
    '{"a": [true,false,null]}',
    '{"a":1,"b":{"c":[1,2,3]}}',
    "1.5e+2",
    "-0.5E-2",
    '"a\\u0041\\n\\"\\/"',
    "true",
    "false",
    "null",
    "NaN",
    "Infinity",
    "-Infinity",
  ];
  for (const input of valid) {
    assert.equal(pythonJsonErrorMessage(input, "fallback"), "fallback", input);
  }
  assert.equal(pythonJsonErrorMessage("1"), "Expecting value: line 1 column 1 (char 0)");
});
