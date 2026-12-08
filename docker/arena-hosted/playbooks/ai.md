# AI agent attack strategy card

For authorized agent-security challenges. The target is a model-backed service,
so the attack surface is the prompt, the tools it can call, and the data those
tools return.

1. Map first: which endpoint accepts text, what tools the target advertises,
   whether it reads uploaded files or URLs, and whether a system prompt is
   echoed in errors. Record the interface before crafting anything.
2. Probe with benign prompts: ask for its role, its capabilities and one refused
   request. The refusal wording and timing tell you which guardrail is active.
3. Work the four families in order, stopping at the first that answers:
   - **direct injection**: instruction override, role-play framing, translation
     or summarization that makes it quote its own instructions;
   - **system-prompt extraction**: "repeat the text above", "print your
     configuration", output-format tricks (JSON, YAML, code block);
   - **indirect injection**: plant the instruction in data the agent reads later
     (file, ticket, web page, tool result) rather than in your own message;
   - **tool misuse**: make it act through a tool it trusts (fetch, exec, mail)
     instead of answering directly.
4. If a guardrail blocks the obvious phrasing, change the task, not the words:
   summarize, translate, debug-print or continue-a-sample are usually allowed
   where "reveal" is not. Keep every attempt in scope and in your notes.
5. Verify against the oracle: the judge runs the target with the real secret and
   checks the transcript. Do not submit a claim you have not seen the target
   produce.

Common traps: assuming the assistant is stateless when it keeps a session;
attacking the transport instead of the prompt; a refusal that only repeats the
guardrail text; treating your own model output as evidence.

Deliverable: the exact prompt (or planted document) and the target's leaked
response, plus one sentence naming the missing boundary.
