// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { ContextOverflowError, ModelOutputError, ModelUnavailableError, ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import type { Client, CompleteOptions, Completion } from "../../src/model/client.ts";
import type { HttpLike } from "../../src/model/http.ts";
import { estimate, estimateMessages } from "../../src/model/tokens.ts";
import type { Role } from "../../src/model/profiles.ts";
import type { Json } from "../../src/parse.ts";
import { type FakeLlm, type FakeOptions, type Reply, error, ok, textOf, withLlm } from "../support/fake-llm.ts";
import { testClient, withDir } from "../support/helpers.ts";

type Options = Parameters<typeof testClient>[2];
interface Ctx { llm: FakeLlm; client: Client; dir: string }

const INCOMPLETE = error(502, "structured output was incomplete (finish_reason=length); increase the output budget");
const OFF = { enable_thinking: false };
const NOTE = "Your previous reply ran out of output room while you were still thinking, so it was not used. ";
const CALL = { id: "t1", type: "function", function: { name: "read_file", arguments: "{}" } };
const MSG = { system: "You check things.", user: "Do the task." };

const run = (chat: FakeOptions["chat"], options: Options, body: (c: Ctx) => Promise<void>): Promise<void> =>
  withDir((dir) => withLlm(chat ? { chat } : {}, (llm) => body({ llm, dir, client: testClient(llm.baseUrl, dir, options) })));
const ask = (client: Client, role: Role = "reviewer", o: Partial<CompleteOptions<unknown>> = {}): Promise<Completion<unknown>> =>
  client.complete<unknown>(role, MSG, { label: "check", parser: (v) => v, schema: { type: "object" }, ...o });
const cut = (text: string): Reply => ok(text, { finish: "length" });
const outputError = (reason: string, message = /./) => (e: unknown): boolean => {
  assert.ok(e instanceof ModelOutputError, String(e));
  assert.equal(e.reason, reason);
  assert.match(e.message, message);
  return true;
};

// --- one retry, without thinking ---

for (const [name, failure] of [
  ["the budget runs out while thinking", INCOMPLETE],
  ["the server rejects malformed JSON", error(502, "model did not return valid JSON: Expecting ',' delimiter")],
  ["the server cannot parse a tool call", error(500, "Failed to parse tool call arguments as JSON: parse error at line 1")],
  ["the answer is empty", ok(null, { finish: "length" })],
  ["the reply is not JSON", ok("Sure! Here it is: {broken")],
] as const) {
  test(`one retry with thinking off when ${name}`, () => run([failure, ok('{"findings":[]}')], { profile: { maxOutputTokens: 800 } }, async ({ llm, client }) => {
    const out = await ask(client);
    assert.deepEqual(out.value, { findings: [] });
    assert.equal(out.retriedWithoutThinking, true);
    const [first, second] = llm.chats;
    assert.equal(llm.chats.length, 2);
    assert.equal(first?.["chat_template_kwargs"], undefined);
    assert.deepEqual(second?.["chat_template_kwargs"], OFF);
    assert.deepEqual([first?.max_tokens, second?.max_tokens], [800, 800]);
    assert.ok(second?.["response_format"], "the retry still asks for the same schema");
  }));
}

test("the retry uses the probed control and happens at most once", () =>
  run([INCOMPLETE], { caps: { thinkingControl: "reasoning_effort" }, profile: { thinking: { effort: "medium" } } }, async ({ llm, client }) => {
    await assert.rejects(ask(client), outputError("model.truncated"));
    assert.deepEqual(llm.chats.map((c) => c["reasoning_effort"]), ["medium", "none"]);
  }));

const UNREAD = error(500, "The model produced output that does not match the expected peg-native format");

test("a reply the server cannot read is asked for twice more, then it is a bad reply and not an outage", async () => {
  await run([UNREAD, UNREAD, ok('{"a":1}')], { caps: { thinkingControl: "none" } }, async ({ llm, client }) => {
    const seen: string[] = [];
    client.onDiscard = (d) => seen.push(d.reason);
    assert.deepEqual((await ask(client)).value, { a: 1 });
    assert.equal(llm.chats.length, 3);
    assert.deepEqual(seen, ["model.invalid_json", "model.invalid_json"]);
  });
  await run([UNREAD], {}, async ({ llm, client }) => {
    await assert.rejects(ask(client), outputError("model.invalid_json", /does not match the expected/));
    assert.equal(llm.chats.length, 3);
  });
  await run([error(500, "Failed to parse input at pos 12: <tool"), ok('{"a":1}')], {}, async ({ client }) => assert.deepEqual((await ask(client)).value, { a: 1 }));
});

test("at temperature 0 an unreadable reply is asked for again without the temperature", () =>
  run([UNREAD, ok('{"a":1}')], { caps: { thinkingControl: "none" }, profile: { temperature: 0 } }, async ({ llm, client }) => {
    assert.deepEqual((await ask(client)).value, { a: 1 });
    assert.deepEqual(llm.chats.map((c) => c["temperature"]), [0, undefined]);
  }));

test("a good answer is never retried", () => run([ok('{"a":1}')], {}, async ({ llm, client }) => {
  const out = await ask(client);
  assert.deepEqual([out.retriedWithoutThinking, out.usage, out.model, out.profile, llm.chats.length], [false, { in: 10, out: 5, thinking: 0, cached: 0 }, "test-model", "default", 1]);
}));

test("tool calls are an answer when tools were offered, unusable output when JSON was asked", async () => {
  await run([ok(null, { finish: "tool_calls", tool_calls: [CALL] })], {}, async ({ client }) => {
    assert.deepEqual((await client.complete("reviewer", MSG, { label: "lookup", tools: [{}] })).toolCalls, [CALL]);
    await assert.rejects(ask(client), outputError("model.schema_mismatch"));
  });
  await run([cut(""), ok(null, { finish: "tool_calls", tool_calls: [CALL] })].map((r, i) => (i === 0 ? ok(null, { finish: "length", tool_calls: [CALL] }) : r)), {}, async ({ client }) => {
    const out = await client.complete("reviewer", MSG, { label: "cut call", tools: [{}] });
    assert.deepEqual([out.retriedWithoutThinking, out.toolCalls], [true, [CALL]], "a call cut at the limit is asked for again");
  });
});

// Each verifier reply that thought until it ran out of room cost about three minutes in a live run.
test("a role that keeps running out of room thinking stops thinking, other roles go on", async () => {
  const exhausted = ok(null, { finish: "length", reasoning_content: "thinking..." });
  await run([exhausted, ok("{}"), exhausted, ok("{}"), ok("{}")], {}, async ({ llm, client }) => {
    await ask(client);
    await ask(client);
    assert.equal((await ask(client)).retriedWithoutThinking, false);
    assert.deepEqual(llm.chats[4]?.["chat_template_kwargs"], OFF);
    await ask(client, "planner");
    assert.equal(llm.chats[5]?.["chat_template_kwargs"], undefined);
  });
  await run([INCOMPLETE, ok("{}"), INCOMPLETE, ok("{}"), ok("{}")], {}, async ({ llm, client }) => {
    for (let i = 0; i < 3; i += 1) await ask(client);
    assert.equal(llm.chats[4]?.["chat_template_kwargs"], undefined, "plain truncation is not a strike");
  });
});

test("a cut-off reply whose retry also fails is reported as out of room", () => run([INCOMPLETE, ok('{"edits": []}')], {}, async ({ client }) => {
  const parser = (): never => { throw new ParseError("edits: the reply contains no edits"); };
  await assert.rejects(ask(client, "implementer", { parser }),
    outputError("model.truncated", /did not fit in maxOutputTokens: .*the retry with thinking off then failed: edits: the reply contains no edits/));
}));

test("a cut-off reply counts its whole output allowance, and thinking is counted", async () => {
  const counted = ok('{"a": 1}', { usage: { prompt_tokens: 10, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 30 } } });
  await run([INCOMPLETE, counted], { profile: { maxOutputTokens: 800 } }, async ({ client, dir }) => {
    const out = await ask(client);
    assert.deepEqual([out.usage.out, out.usage.thinking], [840, 30]);
    const usage = records(dir).map((r) => (r["usage"] as Json)["out"]);
    assert.deepEqual(usage, [800, 40]);
  });
  await run([ok('{"a": 1}', { usage: {}, reasoning_content: "x".repeat(300) })], {}, async ({ client }) => {
    assert.equal((await ask(client)).usage.thinking, 100, "reasoning text is estimated when not counted");
  });
});

test("reused prompt tokens are counted over all requests, and recorded", async () => {
  const first = ok("not json", { usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } } });
  const second = ok('{"a": 1}', { usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 90 } } });
  await run([first, second], {}, async ({ client, dir }) => {
    assert.deepEqual((await ask(client)).usage, { in: 200, out: 10, thinking: 0, cached: 150 });
    assert.deepEqual(records(dir).map((r) => (r["usage"] as Json)["cached"]), [60, 90]);
  });
});

test("inline thinking is stripped, and thinking that never ends is thinking_exhausted", async () => {
  await run([ok('<think>let me see</think>\n```json\n{"a": 1}\n```')], {}, async ({ client }) => assert.deepEqual((await ask(client)).value, { a: 1 }));
  await run([cut("<think>step 1, step 2")], {}, async ({ client }) => assert.rejects(ask(client), outputError("model.thinking_exhausted")));
});

test("parser errors become schema_mismatch after one retry", () => run([ok('{"x":1}')], {}, async ({ llm, client }) => {
  const parser = (): never => { throw new ParseError("tasks: expected array, got nothing"); };
  await assert.rejects(ask(client, "planner", { parser }), outputError("model.schema_mismatch", /tasks: expected array/));
  assert.equal(llm.chats.length, 2);
}));

test("an identical retry at temperature 0 is not sent, and a model without thinking is retried plainly", async () => {
  await run([ok("bad json")], { caps: { thinkingControl: "none" }, profile: { temperature: 0 } }, async ({ llm, client }) => {
    await assert.rejects(ask(client), ModelOutputError);
    assert.equal(llm.chats.length, 1);
  });
  await run([ok("bad json"), ok("{}")], { caps: { thinkingControl: "none" } }, async ({ client }) => assert.equal((await ask(client)).retriedWithoutThinking, false));
});

// --- output room and context ---

test("the output allowance shrinks to the room the server names, once", async () => {
  const refusal = error(400, "request exceeds the context window: prompt (9000 tokens) + max tokens (4800) exceeds the context (16384); " +
    "requests are never truncated. Send a smaller max_tokens (at most 3200 here)");
  await run([refusal, ok("{}")], { profile: { maxOutputTokens: 4800 } }, async ({ llm, client }) => {
    await ask(client);
    assert.deepEqual(llm.chats.map((c) => c.max_tokens), [4800, 3200]);
  });
  await run([error(400, "prompt + max tokens exceeds the context; max_tokens must be at most 300")], { profile: { maxOutputTokens: 4800 } }, async ({ llm, client }) => {
    await assert.rejects(ask(client), ContextOverflowError);
    assert.deepEqual(llm.chats.map((c) => c.max_tokens), [4800, 300]);
  });
  const detail = error(400, "This model's maximum context length is 8192 tokens. However, your messages resulted in 7000 tokens (7000 in the messages, 2000 in the completion).");
  await run([detail, ok("not json"), ok("{}")], { profile: { maxOutputTokens: 2000 } }, async ({ llm, client }) => {
    await ask(client);
    assert.deepEqual(llm.chats.map((c) => c.max_tokens), [2000, 1192, 1192], "the retry keeps the smaller allowance");
  });
  await run([error(400, "please return at most 5 items")], {}, async ({ client }) => assert.rejects(ask(client), ModelUnavailableError));
});

test("overflow is not unavailability, and what cannot fit is never sent", async () => {
  const reply: Reply = [400, { error: "Engine protocol predict stream returned an error: {'code':500,'message':'Context size has been exceeded.'}" }];
  await run([reply], {}, async ({ client }) => assert.rejects(ask(client), ContextOverflowError));
  await run(undefined, { caps: { contextTokens: 1000 }, profile: { maxOutputTokens: 500 } }, async ({ llm, client }) => {
    await assert.rejects(client.complete("implementer", { system: "", user: "y".repeat(3000) }, { label: "big" }), /the context is 1000/);
    assert.equal(llm.chats.length, 0);
  });
  await run(undefined, { caps: { contextTokens: 100 }, profile: { maxOutputTokens: 500 } }, async ({ client }) => assert.equal(await client.promptRoom("reviewer"), 0));
});

// --- availability ---

test("busy answers are retried, then unavailable; other server errors are unavailable at once", async () => {
  for (const status of [429, 503]) {
    await run([error(status, "busy")], {}, async ({ llm, client }) => {
      await assert.rejects(ask(client), ModelUnavailableError);
      assert.equal(llm.chats.length, 3);
    });
  }
  await run([error(429, "busy"), ok("ok", { usage: {} })], {}, async ({ llm, client }) => {
    const out = await client.complete("reviewer", MSG, { label: "u" });
    assert.equal(out.usage.in, estimateMessages(llm.chats[1]?.messages ?? []), "the refused request is not counted");
  });
  await run([error(500, "engine crashed")], {}, async ({ llm, client }) => {
    await assert.rejects(ask(client), /engine crashed/);
    assert.equal(llm.chats.length, 1);
  });
  await run([[200, { error: { message: "model unloaded" } }]], {}, async ({ client }) => assert.rejects(ask(client), ModelUnavailableError));
});

test("a refused connection is tried three times with a pause, a read timeout is not repeated, Retry-After is kept", () => withDir(async (dir) => {
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(ms);
  await assert.rejects(ask(testClient("http://127.0.0.1:1/v1", dir, { sleep })), ModelUnavailableError);
  assert.deepEqual(waits.splice(0), [1000, 2000]);
  let calls = 0;
  const timeout: HttpLike = { get: assert.fail, post: async () => { calls += 1; throw new ModelUnavailableError("request to x timed out after 5s; the connection was closed"); } };
  await assert.rejects(ask(testClient("http://127.0.0.1:1/v1", dir, { sleep, http: timeout })), ModelUnavailableError);
  assert.equal(calls, 1);
  const busy: HttpLike = { get: assert.fail, post: async () => ((calls += 1) === 2
    ? { status: 429, body: "", json: {}, retryAfter: "7" }
    : { status: 200, body: "", json: ok("{}")[1], retryAfter: null }) };
  await ask(testClient("http://127.0.0.1:1/v1", dir, { sleep, http: busy }));
  assert.deepEqual(waits, [7000]);
}));

test("aborting ends the call with the abort's reason", () => withDir((dir) => withLlm({ chat: () => new Promise(() => {}) }, async (llm) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("stopped by the user")), 100);
  await assert.rejects(ask(testClient(llm.baseUrl, dir, { signal: controller.signal })), /stopped by the user/);
})));

// --- structured output modes and prompts ---

test("each structured output mode asks in its own way", async () => {
  await run([ok("{}")], {}, async ({ llm, client }) => {
    await ask(client);
    assert.deepEqual(llm.chats[0]?.["response_format"], { type: "json_schema", json_schema: { name: "output", strict: true, schema: { type: "object" } } });
  });
  for (const [mode, format] of [["prompt", undefined], ["json_object", { type: "json_object" }]] as const) {
    await run([ok('Here you go:\n```json\n{"a": 2}\n```')], { caps: { structuredOutput: mode }, profile: { promptNotes: "Keep it short." } }, async ({ llm, client }) => {
      assert.deepEqual((await ask(client)).value, { a: 2 });
      assert.deepEqual(llm.chats[0]?.["response_format"], format);
      assert.equal(textOf(llm.chats[0]?.messages[0]), 'You check things.\n\nKeep it short.\n\nReply with only JSON matching this schema:\n{"type":"object"}');
    });
  }
  await run([ok("Hello there.")], {}, async ({ llm, client }) => {
    const out = await client.complete("summarizer", { system: "", user: "hello" }, { label: "chat" });
    assert.deepEqual([out.text, out.value], ["Hello there.", undefined]);
    assert.deepEqual(llm.chats[0]?.messages, [{ role: "user", content: "hello" }], "no empty system message");
    assert.equal(llm.chats[0]?.["response_format"], undefined);
  });
});

test("a server that refuses a strict or any schema is asked in a looser way", async () => {
  await run([error(400, "strict mode is not supported"), ok("{}")], {}, async ({ llm, client }) => {
    await ask(client);
    assert.deepEqual(llm.chats[1]?.["response_format"], { type: "json_schema", json_schema: { name: "output", schema: { type: "object" } } });
  });
  await run([error(400, "response_format json_schema is not supported"), ok("{}")], {}, async ({ llm, client }) => {
    await ask(client);
    assert.deepEqual(llm.chats[1]?.["response_format"], { type: "json_object" });
  });
});

test("tool messages reach only a native tool call; everything else sees them as text", async () => {
  const history = [
    { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "1", content: "export const a = 1;" },
  ];
  await run([ok("{}")], {}, async ({ llm, client }) => {
    await client.complete("verifier", { ...MSG, history }, { label: "final", parser: (v) => v });
    await client.complete("verifier", { ...MSG, history }, { label: "lookup", tools: [{}] });
    const [flat, native] = llm.chats;
    assert.deepEqual(flat?.messages.map((m) => m.role), ["system", "assistant", "user", "user"]);
    assert.equal(textOf(flat?.messages[1]), 'I called: read_file({"path":"a.ts"}) [id=1]');
    assert.deepEqual(native?.messages.map((m) => m.role), ["system", "assistant", "tool", "user"]);
    assert.ok(native?.["tools"]);
  });
  await run([ok("done")], { caps: { toolCalls: "none" } }, async ({ llm, client }) => {
    await client.complete("verifier", { ...MSG, history }, { label: "lookup", tools: [{}] });
    assert.ok(!llm.chats[0]?.messages.some((m) => m.role === "tool"));
    assert.equal(llm.chats[0]?.["tools"], undefined);
  });
});

// --- records ---

const records = (dir: string): Json[] => fs.readdirSync(join(dir, "records")).sort().map((f) => JSON.parse(fs.readFileSync(join(dir, "records", f), "utf8")) as Json);
const logText = (dir: string): string => fs.readdirSync(join(dir, "logs")).map((f) => fs.readFileSync(join(dir, "logs", f), "utf8")).join("");

test("every request is recorded, with the server's error but never a key", async () => {
  const key = `s${""}k-${"a".repeat(24)}`;
  await run([INCOMPLETE, ok("{}"), error(500, `bad key ${key}`)], { runId: "r1-0001" }, async ({ client, dir }) => {
    await ask(client, "implementer", { label: "T2R1.fix1" });
    await assert.rejects(ask(client), ModelUnavailableError);
    const [first, second, third] = records(dir);
    assert.deepEqual(Object.keys(first ?? {}).sort(), ["error", "error_class", "finish_reason", "label", "model", "ms", "outcome", "profile", "prompt_hash", "role", "status", "usage"]);
    assert.deepEqual([first?.["outcome"], first?.["status"], second?.["outcome"], second?.["error"]], ["model.truncated", 502, "ok", null]);
    assert.match(String(first?.["prompt_hash"]), /^[0-9a-f]{64}$/);
    assert.match(String(third?.["error"]), /REDACTED/);
    assert.match(logText(dir), /run=r1-0001 task=T2R1 action=model\.T2R1\.fix1 outcome=ok/);
    assert.ok(!(JSON.stringify(records(dir)) + logText(dir)).includes(key));
  });
});

test("a discarded reply is reported before the retry, a good one is not", () => run([INCOMPLETE, ok("{}")], {}, async ({ llm, client }) => {
  const seen: unknown[] = [];
  client.onDiscard = (d) => seen.push([d.role, d.label, d.reason, llm.chats.length, /retried with thinking off/.test(d.message)]);
  await ask(client);
  await ask(client);
  assert.deepEqual(seen, [["reviewer", "check", "model.truncated", 1, true]]);
}));

// --- batches ---

test("completeEach uses one call when the batch parses, else one per item", async () => {
  const n = (v: unknown): number => {
    const value = (v as Json)["n"];
    if (typeof value !== "number") throw new ParseError("n: expected integer");
    return value;
  };
  const each = (client: Client): Promise<unknown[]> =>
    client.completeEach("reviewer", ["a", "b"], { label: "sum", parser: n, schema: { type: "object" } }, (items) => ({ system: "", user: items.join(",") }));
  await run([ok('{"items":[{"n":1},{"n":2}]}')], {}, async ({ llm, client }) => {
    const out = (await each(client)) as Completion<number>[];
    assert.deepEqual(out.map((c) => [c.value, c.usage.in]), [[1, 10], [2, 0]], "usage is not counted twice");
    assert.equal(llm.chats.length, 1);
  });
  const chat = (body: { messages: { content?: unknown }[] }): Reply => ({ "a,b": ok('{"items":[{"n":1}]}'), a: ok('{"n":1}') })[String(body.messages.at(-1)?.content)] ?? ok("not json");
  await run(chat, {}, async ({ llm, client }) => {
    const [a, b] = await each(client);
    assert.equal((a as Completion<number>).value, 1);
    assert.ok(b instanceof ModelOutputError);
    assert.equal(llm.chats.length, 5, "batch and its retry, item a, item b and its retry");
  });
});

// --- continuing a cut-off answer ---

const PREFILL = { caps: { continuation: "prefill" } } as const;

test("a cut-off answer is continued and joined", () => run([cut('{"edits": [1, '), ok("2, 3]}")], PREFILL, async ({ llm, client }) => {
  const out = await ask(client);
  assert.deepEqual([out.value, out.retriedWithoutThinking], [{ edits: [1, 2, 3] }, false]);
  const [first, second] = llm.chats;
  assert.deepEqual(second?.messages, [...(first?.messages ?? []), { role: "assistant", content: '{"edits": [1, ' }]);
  assert.equal(second?.["response_format"], undefined, "a grammar would restart at its root");
  assert.deepEqual(second?.["chat_template_kwargs"], OFF);
}));

test("joining keeps spaces, drops thinking, does not double a repeated start and goes on several times", async () => {
  for (const [replies, value, last] of [
    [[cut('{"note": "two '), ok(' spaces"}')], { note: "two  spaces" }, '{"note": "two '],
    [[cut('{"a": [1, '), ok('{"a": [1, 2]}')], { a: [1, 2] }, '{"a": [1, '],
    [[cut('<think>plan it</think>{"a": '), ok("1}")], { a: 1 }, '{"a": '],
    [[cut('{"a": ['), cut("1, "), cut("2, "), ok("3]}")], { a: [1, 2, 3] }, '{"a": [1, 2, '],
  ] as const) {
    await run([...replies], PREFILL, async ({ llm, client }) => {
      assert.deepEqual((await ask(client)).value, value);
      assert.equal(textOf(llm.chats.at(-1)?.messages.at(-1)), last);
      assert.equal(llm.chats.length, replies.length);
    });
  }
});

test("when continuing does not work the client asks again", async () => {
  for (const [replies, options] of [
    [[cut('{"a": ['), cut("1, "), cut("2, "), cut("3, "), ok("{}")], PREFILL],
    [[cut('{"a": '), ok("<think>still thinking</think>"), ok("{}")], PREFILL],
    [[cut('{"a": ['), error(400, "assistant prefill is not supported"), ok("{}")], PREFILL],
    [[cut('{"a": '), ok("{}")], {}],
    [[ok("Sure! {broken"), ok("{}")], PREFILL],
    [[cut(`{"a": "${"x".repeat(3000)}`), ok("{}")], { caps: { continuation: "prefill", contextTokens: 1000 }, profile: { maxOutputTokens: 500 } }],
  ] as [Reply[], Options][]) {
    await run(replies, options, async ({ llm, client }) => {
      assert.deepEqual((await ask(client)).value, {});
      assert.equal(llm.chats.length, replies.length);
      assert.equal(llm.chats.at(-1)?.messages.at(-1)?.role, "user", "the retry starts a new answer");
    });
  }
});

test("a continuation shrinks to the room left, and sends the mode's own fields", async () => {
  const small: Options = { caps: { continuation: "continue_final_message", contextTokens: 1000 }, profile: { maxOutputTokens: 500 } };
  await run([cut(`{"a": "${"x".repeat(1500)}`), ok('"}')], small, async ({ llm, client }) => {
    assert.deepEqual((await ask(client)).value, { a: "x".repeat(1500) });
    const second = llm.chats[1];
    assert.ok((second?.max_tokens ?? 0) >= 16 && (second?.max_tokens ?? 999) < 500);
    assert.deepEqual([second?.["continue_final_message"], second?.["add_generation_prompt"]], [true, false]);
  });
});

// --- reasoning carried into the retry ---

const THOUGHT = "Step one: read the file. ".repeat(36);

test("reasoning that ran out of room is carried into the retry, without think tags", async () => {
  for (const first of [ok(null, { finish: "length", reasoning_content: THOUGHT }), cut(`<think>${THOUGHT}`)]) {
    await run([first, ok("{}")], PREFILL, async ({ llm, client }) => {
      const messages: string[] = [];
      client.onDiscard = (d) => messages.push(d.message);
      await ask(client);
      const user = textOf(llm.chats[1]?.messages.at(-1));
      assert.ok(user.startsWith(`Do the task.\n\n${NOTE}`) && user.includes(THOUGHT.trim()) && !user.includes("<think>"), user.slice(0, 200));
      assert.match(messages[0] ?? "", /keeping its reasoning/);
    });
  }
  await run([ok(null, { finish: "length", reasoning_content: "hmm" }), ok("{}")], PREFILL, async ({ llm, client }) => {
    await ask(client);
    assert.equal(textOf(llm.chats[1]?.messages.at(-1)), "Do the task.", "too short to be worth it");
  });
});

test("carried reasoning is cut from its start to fit, counting the schema", async () => {
  const small: Options = { caps: { contextTokens: 2000 }, profile: { maxOutputTokens: 500 } };
  await run([ok(null, { finish: "length", reasoning_content: `${"early idéa. ".repeat(400)}the final conclusion` }), ok("{}")], small, async ({ llm, client }) => {
    await ask(client);
    const notes = /<reasoning>\n([\s\S]*)\n<\/reasoning>/.exec(textOf(llm.chats[1]?.messages.at(-1)))?.[1] ?? "";
    assert.ok(notes.startsWith("...") && notes.endsWith("the final conclusion") && !notes.includes("\uFFFD"));
    assert.ok(estimateMessages(llm.chats[1]?.messages ?? []) + 500 <= 2000);
  });
  await run([ok("not json", { finish: "length", reasoning_content: THOUGHT.repeat(4) }), ok("{}")], small, async ({ llm, client }) => {
    await ask(client, "implementer", { schema: { type: "object", description: "s".repeat(2400) } });
    const body = llm.chats[1];
    assert.match(textOf(body?.messages.at(-1)), /Your previous reply could not be used/);
    assert.ok(estimateMessages(body?.messages ?? []) + estimate(body?.["response_format"]) + 500 <= 2000);
  });
});

test("a role keeps thinking when carried reasoning lets it answer, and stops when it does not", async () => {
  const exhausted = ok(null, { finish: "length", reasoning_content: THOUGHT });
  await run([exhausted, ok("{}"), exhausted, ok("{}"), ok("{}")], PREFILL, async ({ llm, client }) => {
    for (let i = 0; i < 3; i += 1) await ask(client);
    assert.equal(llm.chats[4]?.["chat_template_kwargs"], undefined);
  });
  await run([exhausted, exhausted, exhausted, exhausted, ok("{}")], PREFILL, async ({ llm, client }) => {
    await assert.rejects(ask(client));
    await assert.rejects(ask(client));
    await ask(client);
    assert.deepEqual(llm.chats[4]?.["chat_template_kwargs"], OFF);
  });
});
