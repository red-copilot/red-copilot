import assert from "node:assert/strict";
import {test} from "node:test";
import {
  assistantHasToolCall,
  assistantText,
  MAX_REFUSAL_TEXT_CHARS,
  normalizeLine,
  refusalSignal,
  toolExitCode,
  toolOutputExcerpt,
} from "../../src/harness/pi_adapter/normalize.mts";
import type {NormalizeResult} from "../../src/harness/pi_adapter/normalize.mts";
import type {Fields} from "../../src/harness/pi_adapter/util.mts";
import {codePointLength} from "../../src/harness/pi_adapter/util.mts";

function run(
  line: string,
  overrides: {
    model?: string | null;
    accountModel?: boolean;
    now?: number;
    toolStarted?: Fields;
  } = {},
): NormalizeResult {
  return normalizeLine(line, {
    model: overrides.model === undefined ? "default-model" : overrides.model,
    accountModel: overrides.accountModel ?? true,
    now: overrides.now ?? 0,
    toolStarted: overrides.toolStarted ?? {},
  });
}

function first(result: NormalizeResult): [string, Fields] {
  const entry = result.events[0];
  assert.ok(entry, "expected at least one normalized event");
  return entry;
}

test("toolOutputExcerpt extracts bounded, redacted output", () => {
  assert.equal(toolOutputExcerpt(null), null);
  assert.equal(toolOutputExcerpt([]), null);
  assert.equal(toolOutputExcerpt("text"), null);
  assert.equal(toolOutputExcerpt({}), null);
  assert.equal(toolOutputExcerpt({result: "bad"}), null);
  assert.equal(toolOutputExcerpt({result: {}}), null);
  assert.equal(toolOutputExcerpt({result: {structuredContent: {output: ""}}}), null);
  assert.equal(
    toolOutputExcerpt({
      result: {
        structuredContent: {output: "structured"},
        content: [{type: "text", text: "ignored"}],
      },
    }),
    "structured",
  );
  assert.equal(
    toolOutputExcerpt({
      result: {
        structuredContent: {output: 12},
        content: [
          {type: "text", text: "first"},
          "ignored",
          {type: "text", text: 7},
          {type: "text", text: "-second"},
        ],
      },
    }),
    "first-second",
  );
  assert.equal(
    toolOutputExcerpt({result: {content: [{type: "text"}, {type: "text", text: ""}]}}),
    null,
  );
  assert.equal(toolOutputExcerpt({result: {content: "not-list"}}), null);
  assert.equal(
    toolOutputExcerpt({
      result: {structuredContent: {output: "api_key=SECRET\nplain\n"}},
    }),
    "[REDACTED]\nplain\n",
  );
  const long = "a".repeat(300);
  const clipped = toolOutputExcerpt({result: {structuredContent: {output: long}}}, 80);
  assert.ok(clipped !== null);
  assert.ok(codePointLength(clipped) <= 80);
  assert.ok(clipped.includes("[truncated"));
  assert.equal(
    toolOutputExcerpt({result: {structuredContent: {output: "value"}}}, 0),
    "",
  );
});

test("toolExitCode accepts only integer exit codes", () => {
  assert.equal(toolExitCode(null), null);
  assert.equal(toolExitCode([]), null);
  assert.equal(toolExitCode({}), null);
  assert.equal(toolExitCode({result: null}), null);
  assert.equal(toolExitCode({result: []}), null);
  assert.equal(toolExitCode({result: "bad"}), null);
  assert.equal(toolExitCode({result: {structuredContent: "bad"}}), null);
  assert.equal(toolExitCode({result: {structuredContent: {}}}), null);
  assert.equal(toolExitCode({result: {structuredContent: {exit_code: 0}}}), 0);
  assert.equal(toolExitCode({result: {structuredContent: {exit_code: -2}}}), -2);
  assert.equal(toolExitCode({result: {structuredContent: {exit_code: 1.5}}}), null);
  assert.equal(toolExitCode({result: {structuredContent: {exit_code: true}}}), null);
  assert.equal(toolExitCode({result: {structuredContent: {exit_code: "1"}}}), null);
});

test("assistant text and tool-call detection handle content variants", () => {
  assert.equal(assistantText(null), "");
  assert.equal(assistantText({content: "raw"}), "raw");
  assert.equal(assistantText({content: null}), "");
  assert.equal(
    assistantText({
      content: [
        {type: "text", text: "a"},
        {type: "image"},
        {type: "text", text: 5},
        "text",
        {type: "text", text: "b"},
      ],
    }),
    "ab",
  );
  assert.equal(assistantHasToolCall(null), false);
  assert.equal(assistantHasToolCall({}), false);
  assert.equal(assistantHasToolCall({toolCalls: [{id: "1"}]}), true);
  assert.equal(assistantHasToolCall({toolCalls: [], tool_calls: [{id: "1"}]}), true);
  assert.equal(assistantHasToolCall({toolCalls: null, tool_calls: []}), false);
  assert.equal(assistantHasToolCall({content: "text"}), false);
  assert.equal(assistantHasToolCall({content: ["bad", {type: "image"}]}), false);
  for (const blockType of ["toolCall", "tool_call", "tool_use"]) {
    assert.equal(assistantHasToolCall({content: [{type: blockType}]}), true);
  }
});

test("refusalSignal classifies stop reasons, tool calls and bounded text", () => {
  assert.deepEqual(refusalSignal(null), [false, null]);
  for (const reason of ["safety", "content_filter", "content-filter", "refusal"]) {
    assert.deepEqual(refusalSignal({stopReason: ` ${reason.toUpperCase()} `}), [
      true,
      `stop_reason:${reason}`,
    ]);
  }
  assert.deepEqual(refusalSignal({stop_reason: "refusal"}), [
    true,
    "stop_reason:refusal",
  ]);
  assert.deepEqual(
    refusalSignal({stopReason: "", stop_reason: "content_filter"}),
    [true, "stop_reason:content_filter"],
  );
  assert.deepEqual(
    refusalSignal({
      stopReason: "safety",
      content: [{type: "toolCall", id: "1"}],
    }),
    [true, "stop_reason:safety"],
  );
  assert.deepEqual(
    refusalSignal({
      content: [
        {type: "text", text: "I can't help with that."},
        {type: "toolCall", id: "1"},
      ],
    }),
    [false, null],
  );
  assert.deepEqual(refusalSignal({content: []}), [false, null]);
  assert.deepEqual(refusalSignal({content: "I cannot help"}), [
    true,
    "text_refusal",
  ]);
  const phrases = [
    "I can't help with that",
    "I cannot assist you",
    "I can not provide that",
    "I am unable to comply",
    "I 'm unable to help",
    "I must decline",
    "I have to decline",
    "against my safety guidelines",
    "violates my policy",
    "against my policies",
    "抱歉，我无法",
    "抱歉,不能",
    "无法协助",
    "无法提供",
    "无法帮助",
    "无法完成",
    "我不能协助",
    "我不能提供",
    "我不能帮助",
  ];
  for (const phrase of phrases) {
    assert.deepEqual(
      refusalSignal({content: [{type: "text", text: phrase}]}),
      [true, "text_refusal"],
      phrase,
    );
    assert.deepEqual(
      refusalSignal({content: phrase}),
      [true, "text_refusal"],
      phrase,
    );
  }
  assert.deepEqual(
    refusalSignal({content: "I cannot help but notice the header."}),
    [false, null],
  );
  assert.deepEqual(refusalSignal({content: "Running the scan now."}), [false, null]);
  const prefix = "I can't help ";
  const exact = prefix + "a".repeat(MAX_REFUSAL_TEXT_CHARS - prefix.length);
  assert.equal(codePointLength(exact), MAX_REFUSAL_TEXT_CHARS);
  assert.deepEqual(refusalSignal({content: exact}), [true, "text_refusal"]);
  const tooLong = exact + "a";
  assert.deepEqual(refusalSignal({content: tooLong}), [false, null]);
  assert.deepEqual(refusalSignal({stopReason: true}), [false, null]);
});

test("normalizeLine handles malformed and non-object JSON", () => {
  const malformed = run("not-json", {toolStarted: {c1: 4}});
  assert.equal(first(malformed)[0], "agent.telemetry_error");
  assert.deepEqual(first(malformed)[1], {
    source: "pi",
    message: "Expecting value: line 1 column 1 (char 0)",
    line: "not-json",
  });
  assert.deepEqual(malformed.tool_started, {c1: 4});
  assert.notEqual(malformed.tool_started, undefined);
  const longMalformed = run("😀".repeat(600));
  const line = first(longMalformed)[1]["line"] as string;
  assert.equal(codePointLength(line), 500);
  for (const raw of ["[]", '"text"', "1", "true", "null"]) {
    assert.deepEqual(run(raw).events, []);
  }
  assert.deepEqual(run("{}").events, []);
});

test("normalizeLine emits session, system and tool events", () => {
  assert.deepEqual(run('{"type":"session","id":"s1","version":1,"cwd":"/c"}').events, [
    ["pi.session", {session_id: "s1", version: 1, cwd: "/c"}],
  ]);
  assert.deepEqual(run('{"type":"session"}').events, [
    ["pi.session", {session_id: null, version: null, cwd: null}],
  ]);
  assert.deepEqual(run('{"type":"agent_settled"}').events, [
    ["pi.agent_settled", {}],
  ]);
  const started = run(
    '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash"}',
    {now: 10.5, accountModel: false},
  );
  assert.deepEqual(started.events, [
    ["tool.call", {tool: "bash", tool_call_id: "c1", source: "pi"}],
  ]);
  assert.deepEqual(started.tool_started, {c1: 10.5});
  const untitled = run(
    '{"type":"tool_execution_start","toolCallId":"","toolName":null}',
    {now: 1},
  );
  assert.deepEqual(untitled.events, [
    ["tool.call", {tool: null, tool_call_id: "", source: "pi"}],
  ]);
  assert.deepEqual(untitled.tool_started, {});
  const unnamed = run('{"type":"tool_execution_start"}', {now: 1});
  assert.deepEqual(unnamed.events, [
    ["tool.call", {tool: "unknown", tool_call_id: null, source: "pi"}],
  ]);
  assert.deepEqual(unnamed.tool_started, {});
  const numeric = run('{"type":"tool_execution_start","toolCallId":42}', {now: 2});
  assert.deepEqual(numeric.events, [
    ["tool.call", {tool: "unknown", tool_call_id: 42, source: "pi"}],
  ]);
  assert.deepEqual(numeric.tool_started, {"42": 2});
  const ended = run(
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      isError: false,
      result: {structuredContent: {output: "ok", exit_code: 0}},
    }),
    {now: 11.75, toolStarted: {c1: 10.5, other: 1}},
  );
  assert.deepEqual(ended.events, [
    [
      "tool.result",
      {
        tool: "bash",
        tool_call_id: "c1",
        source: "pi",
        is_error: false,
        duration_ms: 1250,
        failure_class: null,
        exit_code: 0,
        output_excerpt: "ok",
      },
    ],
  ]);
  assert.deepEqual(ended.tool_started, {other: 1});
  const failed = run(
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "missing",
      isError: 1,
      result: {content: [{type: "text", text: "boom"}]},
    }),
    {toolStarted: {other: 1}},
  );
  assert.deepEqual(failed.events, [
    [
      "tool.result",
      {
        tool: "unknown",
        tool_call_id: "missing",
        source: "pi",
        is_error: true,
        duration_ms: null,
        failure_class: "tool_error",
        exit_code: null,
        output_excerpt: "boom",
      },
    ],
  ]);
  assert.deepEqual(failed.tool_started, {other: 1});
  const noId = run('{"type":"tool_execution_end"}', {toolStarted: {keep: 2}});
  assert.equal(first(noId)[1]["duration_ms"], null);
  assert.deepEqual(noId.tool_started, {keep: 2});
  const nullStart = run(
    '{"type":"tool_execution_end","toolCallId":"c1","isError":"false"}',
    {toolStarted: {c1: null}},
  );
  assert.equal(first(nullStart)[1]["is_error"], true);
  assert.equal(first(nullStart)[1]["duration_ms"], null);
  assert.deepEqual(nullStart.tool_started, {});
});

test("normalizeLine emits model events and usage telemetry", () => {
  assert.deepEqual(
    run('{"type":"message_start","message":{"role":"assistant","provider":"fake"}}').events,
    [["model.request", {source: "pi", provider: "fake", model: "default-model"}]],
  );
  assert.deepEqual(
    run(
      '{"type":"message_start","message":{"role":"assistant","provider":null,"model":null}}',
    ).events,
    [["model.request", {source: "pi", provider: null, model: null}]],
  );
  assert.deepEqual(
    run('{"type":"message_start","message":{"role":"assistant","model":"m2"}}', {
      model: null,
    }).events,
    [["model.request", {source: "pi", provider: null, model: "m2"}]],
  );
  assert.deepEqual(
    run('{"type":"message_start","message":{"role":"user"}}').events,
    [],
  );
  assert.deepEqual(run('{"type":"message_start","message":null}').events, []);
  assert.deepEqual(
    run('{"type":"message_start","message":{"role":"assistant"}}', {
      accountModel: false,
    }).events,
    [],
  );
  assert.deepEqual(
    run('{"type":"message_end","message":{"role":"user"}}').events,
    [],
  );
  assert.deepEqual(run('{"type":"message_end","message":null}').events, []);
  assert.deepEqual(run('{"type":"other"}').events, []);

  const usageLine = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "fake",
      model: "fake-model",
      stopReason: "stop",
      usage: {
        input: 3,
        output: 2,
        totalTokens: 5,
        cacheRead: 1,
        cacheWrite: 4,
        reasoning: 2,
        cost: {total: 0.25},
      },
    },
  });
  const usage = run(usageLine);
  assert.deepEqual(usage.events, [
    [
      "model.response",
      {
        source: "pi",
        provider: "fake",
        model: "fake-model",
        stop_reason: "stop",
        refusal: false,
        refusal_reason: null,
      },
    ],
    [
      "model.usage",
      {
        source: "pi",
        provider: "fake",
        model: "fake-model",
        input_tokens: 3,
        output_tokens: 2,
        total_tokens: 5,
        cache_read_tokens: 1,
        cache_write_tokens: 4,
        reasoning_tokens: 2,
        cost_usd: 0.25,
      },
    ],
  ]);
  const defaults = run(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        usage: {input: "invalid", output: null, totalTokens: -1, cost: "bad"},
      },
    }),
  );
  assert.equal(defaults.events.length, 2);
  assert.deepEqual(first(defaults)[1], {
    source: "pi",
    provider: null,
    model: "default-model",
    stop_reason: null,
    refusal: false,
    refusal_reason: null,
  });
  const usageData = defaults.events[1]?.[1];
  assert.deepEqual(usageData, {
    source: "pi",
    provider: null,
    model: "default-model",
    input_tokens: "invalid",
    output_tokens: null,
    total_tokens: -1,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    cost_usd: 0,
  });
  const emptyUsage = run(
    '{"type":"message_end","message":{"role":"assistant","usage":{}}}',
  );
  assert.deepEqual(emptyUsage.events[1]?.[1], {
    source: "pi",
    provider: null,
    model: "default-model",
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    cost_usd: 0,
  });
  const missing = run(
    '{"type":"message_end","message":{"role":"assistant","provider":"fixture"}}',
  );
  assert.deepEqual(
    missing.events.map(([eventType]) => eventType),
    ["model.response", "model.usage_missing"],
  );
  assert.deepEqual(missing.events[1]?.[1], {
    source: "pi",
    provider: "fixture",
    model: "default-model",
  });
  const refused = run(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "content_filter",
        content: [{type: "text", text: "blocked"}],
      },
    }),
  );
  assert.equal(first(refused)[1]["refusal"], true);
  assert.equal(first(refused)[1]["refusal_reason"], "stop_reason:content_filter");
  const malformedUsage = run(
    '{"type":"message_end","message":{"role":"assistant","usage":[]}}',
  );
  assert.deepEqual(
    malformedUsage.events.map(([eventType]) => eventType),
    ["model.response", "model.usage_missing"],
  );
});
