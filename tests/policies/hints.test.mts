import assert from "node:assert/strict";
import {test} from "node:test";
import {
  HINTS_FILE,
  MAX_HINT_LINE_BYTES,
  MAX_HINT_TEXT_CHARS,
  MAX_POLL_CHUNK_BYTES,
  appendHintPlan,
  parseHintLines,
} from "../../src/harness/hints/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/hints/rpc.mts";

test("append plans format ids, strip text and decide newline repair", () => {
  assert.equal(HINTS_FILE, "hints.jsonl");
  assert.equal(MAX_HINT_TEXT_CHARS, 16_000);
  assert.equal(MAX_HINT_LINE_BYTES, 256 * 1024);
  assert.equal(MAX_POLL_CHUNK_BYTES, 1024 * 1024);

  assert.deepEqual(
    appendHintPlan({
      line_count: 0,
      missing_trailing_newline: false,
      text: "  hello  ",
      created_at: "t",
    }),
    {
      leading_newline: false,
      record: {id: "hint_0001", text: "hello", created_at: "t"},
    },
  );
  assert.deepEqual(
    appendHintPlan({
      line_count: 9999,
      missing_trailing_newline: true,
      text: "\u00a0x\u2003",
      created_at: "t2",
    }),
    {
      leading_newline: true,
      record: {id: "hint_10000", text: "x", created_at: "t2"},
    },
  );
  const longText = `  ${"😀".repeat(MAX_HINT_TEXT_CHARS + 5)}  `;
  const plan = appendHintPlan({
    line_count: 2,
    missing_trailing_newline: false,
    text: longText,
    created_at: "t3",
  });
  assert.equal(Array.from(plan.record.text).length, MAX_HINT_TEXT_CHARS);
  assert.equal(plan.record.id, "hint_0003");
});

test("line parser skips malformed records and preserves python coercion", () => {
  const lines = [
    "",
    "not json",
    "[]",
    "{\"text\":1}",
    "{\"text\":\"   \"}",
    JSON.stringify({text: "first"}),
    JSON.stringify({id: "", text: "second", created_at: null}),
    JSON.stringify({id: false, text: "third", created_at: 0}),
    JSON.stringify({id: true, text: "fourth", created_at: 123}),
    JSON.stringify({id: 42, text: "fifth", created_at: true}),
    JSON.stringify({id: "x".repeat(80), text: "y".repeat(20_000), created_at: "now"}),
    JSON.stringify({id: ["a", 1, null, true, false], text: "array id"}),
    JSON.stringify({id: {a: "b"}, text: "object id"}),
    JSON.stringify({id: "a'b\\c\n\t", text: "escaped id"}),
    JSON.stringify({id: 'a"b', text: "double quote id"}),
    JSON.stringify({text: "é".repeat(MAX_HINT_TEXT_CHARS + 2)}),
    `${"z".repeat(MAX_HINT_LINE_BYTES + 1)}`,
    JSON.stringify({text: "last"}),
  ];
  const parsed = parseHintLines({lines, start_line: 3});
  assert.equal(parsed.line_number, 21);
  assert.equal(parsed.records.length, 12);
  assert.deepEqual(parsed.records[0], {
    id: "hint_0009",
    text: "first",
    created_at: "",
  });
  assert.deepEqual(parsed.records[1], {
    id: "hint_0010",
    text: "second",
    created_at: "",
  });
  assert.deepEqual(parsed.records[2], {
    id: "hint_0011",
    text: "third",
    created_at: "",
  });
  assert.deepEqual(parsed.records[3], {
    id: "True",
    text: "fourth",
    created_at: "123",
  });
  assert.deepEqual(parsed.records[4], {
    id: "42",
    text: "fifth",
    created_at: "True",
  });
  assert.equal(parsed.records[5]?.id.length, 64);
  assert.equal(Array.from(parsed.records[5]?.text ?? "").length, MAX_HINT_TEXT_CHARS);
  assert.equal(parsed.records[5]?.created_at, "now");
  assert.equal(parsed.records[6]?.id, "['a', 1, None, True, False]");
  assert.equal(parsed.records[7]?.id, "{'a': 'b'}");
  assert.equal(parsed.records[8]?.id, "a'b\\c\n\t");
  assert.equal(parsed.records[9]?.id, 'a"b');
  assert.equal(Array.from(parsed.records[10]?.text ?? "").length, MAX_HINT_TEXT_CHARS);
  assert.equal(parsed.records[10]?.id, "hint_0019");
  assert.deepEqual(parsed.records[11], {
    id: "hint_0021",
    text: "last",
    created_at: "",
  });
  assert.deepEqual(parseHintLines({lines: [], start_line: 0}), {
    line_number: 0,
    records: [],
  });
  const repr = parseHintLines({
    lines: [
      JSON.stringify({id: ["a'b\"c", "a'b\\c\n\t", "plain"], text: "x"}),
      JSON.stringify({id: [], text: "empty array id"}),
      JSON.stringify({id: {}, text: "empty object id"}),
      JSON.stringify({id: null, text: "null id"}),
    ],
    start_line: 0,
  });
  assert.equal(repr.records[0]?.id, "['a\\'b\"c', \"a'b\\\\c\\n\\t\", 'plain']");
  assert.equal(repr.records[1]?.id, "hint_0002");
  assert.equal(repr.records[2]?.id, "hint_0003");
  assert.equal(repr.records[3]?.id, "hint_0004");
});

test("hints RPC dispatches and encodes errors", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", null), {ok: true});
  assert.deepEqual(engine.handle("append_plan", null), {
    leading_newline: false,
    record: {id: "hint_0001", text: "", created_at: ""},
  });
  assert.deepEqual(engine.handle("parse_lines", null), {
    line_number: 0,
    records: [],
  });
  assert.deepEqual(
    engine.handle("parse_lines", {
      lines: [JSON.stringify({text: "x"})],
      start_line: 4,
    }),
    {
      line_number: 5,
      records: [{id: "hint_0005", text: "x", created_at: ""}],
    },
  );
  assert.deepEqual(engine.handle("parse_lines", {lines: "bad"}), {
    line_number: 0,
    records: [],
  });
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(encodeError(7), {name: "Error", message: "7"});
});
