// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as net from "node:net";
import { test } from "node:test";
import { profileFor } from "../../src/config.ts";
import { ModelUnavailableError } from "../../src/errors.ts";
import { Http } from "../../src/model/http.ts";
import { withLlm } from "../support/fake-llm.ts";
import { InlineThinking, type Piece, Stream, type StreamResult } from "../../src/model/stream.ts";
import * as wire from "../../src/model/wire.ts";
import { testConfig } from "../support/helpers.ts";

/** A raw TCP server; handler gets each connection. */
async function withTcp(handler: (socket: net.Socket) => void, body: (url: string) => Promise<void>): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
    handler(s);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await body(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
}
const reply = (body: string, extra = ""): string => `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extra}\r\n${body}`;

test("http: a timed-out request closes its connection and says what that means", async () => {
  let closed = false;
  await withTcp((s) => s.resume().on("close", () => { closed = true; }), async (url) => {
    await assert.rejects(new Http().post(url, { x: 1 }, { timeoutSec: 0.3 }), (e: Error) => e instanceof ModelUnavailableError && /timed out after 0.3s; the connection was closed/.test(e.message));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(closed);
  });
});

test("http: connections are kept, a stale one is replaced once, Retry-After is read", async () => {
  let connections = 0;
  const handler = (s: net.Socket): void => {
    connections += 1;
    let served = 0;
    const mine = connections;
    s.on("data", () => {
      served += 1;
      if (mine === 1 && served === 3) s.resetAndDestroy();
      else s.write(reply(JSON.stringify({ n: mine * 10 + served }), "Retry-After: 5\r\n"));
    });
  };
  await withTcp(handler, async (url) => {
    const http = new Http();
    const seen = [];
    for (let i = 0; i < 3; i += 1) seen.push(await http.get(url));
    assert.deepEqual(seen.map((r) => (r.json as { n: number }).n), [11, 12, 21]);
    assert.equal(seen[0]?.retryAfter, "5");
    http.close();
  });
});

const profile = (url: string) => profileFor(testConfig(url, { timeoutSec: 5 }), "planner");
const sse = (payload: unknown): string => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
const delta = (d: unknown, finish?: string): string => sse({ choices: [{ delta: d, ...(finish ? { finish_reason: finish } : {}) }] });
const HEAD = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";

async function stream(chunks: (string | Buffer)[], signal?: AbortSignal, seen: () => void = () => {}): Promise<{ result: StreamResult; pieces: Piece[] }> {
  const pieces: Piece[] = [];
  let result: StreamResult | undefined;
  await withTcp((s) => s.once("data", () => {
    chunks.forEach((c, i) => setTimeout(() => (c === "wait" ? undefined : s.write(c)), i * 15));
    if (!chunks.includes("wait")) setTimeout(() => s.end(), chunks.length * 15);
  }), async (url) => {
    result = await new Stream({}).call({ profile: profile(url), model: "m", messages: [], maxTokens: 50, signal, onPiece: (p) => {
      pieces.push(p);
      seen();
    } });
  });
  assert.ok(result);
  return { result, pieces };
}

test("stream: characters cut across chunks, and a last line without a line break", async () => {
  const bytes = Buffer.from(delta({ content: "hi 😀" }));
  const at = bytes.indexOf(0xf0) + 2;
  const { result, pieces } = await stream([HEAD, bytes.subarray(0, at), bytes.subarray(at), delta({ content: " end" }, "stop").trim()]);
  assert.deepEqual([result.finish, pieces.map((p) => p.text).join("")], ["stop", "hi 😀 end"]);
});

test("stream: errors in an event or a status are raised without the key they echo", async () => {
  const key = `s${""}k-${"z".repeat(24)}`;
  const body = JSON.stringify({ error: { message: `boom ${key}` } });
  for (const chunks of [[HEAD, sse({ error: { message: `boom ${key}` } })], [`HTTP/1.1 500 X\r\nContent-Length: ${body.length}\r\n\r\n${body}`]]) {
    await assert.rejects(stream(chunks), (e: Error) => e instanceof ModelUnavailableError && /boom \[REDACTED\]/.test(e.message));
  }
});

test("stream: reasoning in its own field, tool calls without an index, and arguments that grow too long", async () => {
  const call = (id: string, name: string, args: string): string => delta({ tool_calls: [{ id, function: { name, arguments: args } }] });
  const { result, pieces } = await stream([HEAD, delta({ reasoning_content: "", reasoning: "thought" }), call("c1", "f1", "{}"), call("c2", "f2", "a".repeat(20_005)), sse("[DONE]")]);
  assert.deepEqual(pieces, [{ kind: "thinking", text: "thought" }]);
  assert.deepEqual(result, { finish: "length", calls: [{ id: "c1", name: "f1", arguments: "{}" }, { id: "c2", name: "f2", arguments: "" }] });
  const parts = await stream([HEAD, call("c1", "read", '{"a"'), delta({ tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, "tool_calls")]);
  assert.deepEqual(parts.result, { finish: "tool_calls", calls: [{ id: "c1", name: "read", arguments: '{"a":1}' }] });
});

test("stream: Stop ends it at once with what has arrived", async () => {
  const controller = new AbortController();
  const { result, pieces } = await stream([HEAD, delta({ content: "so far" }), "wait"], controller.signal, () => controller.abort());
  assert.deepEqual([result.finish, pieces.map((p) => p.text)], ["stopped", ["so far"]]);
});

test("inline thinking tags may be cut anywhere, in any letter case, and opened by the template", () => {
  const all = (...parts: string[]): Piece[] => {
    const s = new InlineThinking();
    return [...parts.flatMap((p) => s.feed(p)), ...s.flush()];
  };
  assert.deepEqual(all("pre</THINK>ok <THI", "NK>more"), [{ kind: "thinking", text: "pre" }, { kind: "text", text: "ok " }, { kind: "thinking", text: "more" }]);
  assert.equal(all("a</TH", "INK>b").map((p) => p.text).join(""), "ab");
  assert.equal(all("1 < 2 and <thi", "s").map((p) => p.text).join(""), "1 < 2 and <this");
});

test("wire: JSON is found in fences and prose; only harmless mistakes are repaired", () => {
  for (const [text, value] of [
    ['{"a":1}', { a: 1 }],
    ['```json\n{"a":1}\n```', { a: 1 }],
    ['Here:\n```\nnot json\n```\n```JSON\n{"a":1}\n```', { a: 1 }],
    ['{"s":"```json\\nnot a fence\\n```"}', { s: "```json\nnot a fence\n```" }],
    ['Preamble {not json} then {"a": 1} and {trailing}', { a: 1 }],
    ['Note {"s": "} not closing {"} done', { s: "} not closing {" }],
    ["Sure, here:\n[1, 2]\nHope that helps.", [1, 2]],
    ['{"edits": [1, 2,], }', { edits: [1, 2] }],
    ['{"a": 1,, "b": 2}', { a: 1, b: 2 }],
    ['{"s": "keep ,] and ,, here",}', { s: "keep ,] and ,, here" }],
    ['{"s": "one\ntwo\t\\"x\\""}', { s: 'one\ntwo\t"x"' }],
  ] as const) assert.deepEqual(wire.extractJson(text), value, text);
  for (const text of ["no json here", '{"edits": [{"op": "create", "content": "half', '{"a": "x" "b": 2}']) assert.throws(() => wire.extractJson(text), SyntaxError, text);
});

test("wire: thinking is split from the answer", () => {
  for (const [text, answer, reasoning, open] of [
    ["<think>a</think> answer", "answer", "<think>a</think>", false],
    ["<THINK>a</THINK> answer", "answer", "<THINK>a</THINK>", false],
    ["pre-opened</think> answer", "answer", "pre-opened</think>", false],
    ['{"a":"<think>x</think>"}', '{"a":"<think>x</think>"}', "", false],
    ["<think>still going", "", "<think>still going", true],
    [null, "", "", false],
  ] as const) assert.deepEqual(wire.splitThinking(text), { answer, reasoning, open });
  assert.deepEqual(['<think>hm</think>\n{"a": "x ', 'hm</think>\n{"a": "x ', "abc <think>still going", ""].map(wire.rawAnswer), ['{"a": "x ', '{"a": "x ', "abc ", ""]);
});

test("wire: thinking off replaces every thinking field, on follows the profile", () => {
  const body = { model: "m", reasoning_effort: "high", thinking_budget_tokens: 900 };
  assert.deepEqual(wire.thinkingOff(body, "chat_template_kwargs"), { model: "m", chat_template_kwargs: { enable_thinking: false } });
  assert.deepEqual(wire.thinkingOff(body, "none"), { model: "m" });
  const t = { control: "probe", effort: "low", budgetTokens: 256 } as const;
  assert.deepEqual([wire.thinkingOn(t, "reasoning_effort"), wire.thinkingOn(t, "budget"), wire.thinkingOn(t, "chat_template_kwargs")],
    [{ reasoning_effort: "low" }, { thinking_budget_tokens: 256 }, {}]);
});

test("wire: tool history as text keeps ids, names and parts", () => {
  assert.deepEqual(wire.flattenToolHistory([
    { role: "assistant", content: [{ type: "text", text: "reading" }, { type: "image_url", image_url: { url: "data:..." } }],
      tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: '{"path":"a.rb"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "ok" }] },
    { role: "tool", content: "src/Card.astro:3" },
    { role: "user", content: "go on" },
  ]), [
    { role: "assistant", content: 'reading\n[image]\nI called: read_file({"path":"a.rb"}) [id=call_1]' },
    { role: "user", content: "Tool result (read_file, id=call_1):\nok" },
    { role: "user", content: "Tool result:\nsrc/Card.astro:3" },
    { role: "user", content: "go on" },
  ]);
});

test("stream: token counts are read from an event without a choice, or from timings, and never made up", async () => {
  const counts = { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 80 } };
  const { result, pieces } = await stream([HEAD, delta({ content: "hi" }, "stop"), sse({ choices: [], usage: counts }), sse("[DONE]")]);
  assert.deepEqual([result.finish, result.usage, pieces.length], ["stop", { in: 100, out: 7, cached: 80 }, 1]);
  const timed = await stream([HEAD, delta({ content: "hi" }), sse({ choices: [{ delta: {}, finish_reason: "stop" }], timings: { cache_n: 90, prompt_n: 10, predicted_n: 3 } })]);
  assert.deepEqual(timed.result.usage, { in: 100, out: 3, cached: 90 });
  assert.equal("usage" in (await stream([HEAD, delta({ content: "hi" }, "stop"), sse({ choices: [], usage: null })])).result, false);
});

test("stream: a server is asked to count only when it is known to do that", () => withLlm({ chat: () => [200, sse("[DONE]")] }, async (llm) => {
  const call = (countTokens?: boolean): Promise<StreamResult> => new Stream({}).call({ profile: profile(llm.baseUrl), model: "m", messages: [], maxTokens: 5, onPiece: () => {}, ...(countTokens === undefined ? {} : { countTokens }) });
  await call();
  await call(false);
  await call(true);
  assert.deepEqual(llm.chats.map((b) => b["stream_options"]), [undefined, undefined, { include_usage: true }]);
}));

test("stream: per-chat thinking level maps to reasoning_effort, budget, or off", () => withLlm({ chat: () => [200, sse("[DONE]")] }, async (llm) => {
  const call = (thinking: { level: string; control: "reasoning_effort" | "budget" | "chat_template_kwargs" | "none" }): Promise<StreamResult> =>
    new Stream({}).call({ profile: profile(llm.baseUrl), model: "m", messages: [], maxTokens: 5, thinking, onPiece: () => {} });
  await call({ level: "high", control: "reasoning_effort" });
  await call({ level: "low", control: "budget" });
  await call({ level: "off", control: "chat_template_kwargs" });
  assert.equal(llm.chats[0]?.["reasoning_effort"], "high");
  assert.equal(llm.chats[1]?.["thinking_budget_tokens"], 2048);
  assert.deepEqual(llm.chats[2]?.["chat_template_kwargs"], { enable_thinking: false });
}));
