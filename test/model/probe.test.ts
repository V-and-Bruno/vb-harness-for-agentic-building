// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { profileFor } from "../../src/config.ts";
import { ModelUnavailableError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { Http, type HttpLike } from "../../src/model/http.ts";
import { type Capabilities, Probe, describeCapabilities } from "../../src/model/probe.ts";
import { THINKING_OFF } from "../../src/model/wire.ts";
import { type Json, isObject } from "../../src/parse.ts";
import { type ChatBody, type FakeOptions, type Reply, error, ok, textOf, withLlm } from "../support/fake-llm.ts";
import { CAPS, testConfig, withDir } from "../support/helpers.ts";

const TOOL_CALL = { id: "1", type: "function", function: { name: "record_value", arguments: '{"value":42}' } };

interface Fake {
  schema?: boolean; object?: boolean; tools?: boolean; args?: string;
  /** the control that turns its thinking off; absent: it never thinks */
  thinking?: "chat_template_kwargs" | "reasoning_effort";
  overflow?: string;
  /** "prefill" continues a started reply, "continue_final_message" only when asked with that field */
  continuation?: string;
  images?: (content: Json[]) => string;
  models?: unknown[];
}

function fake(o: Fake = {}): FakeOptions {
  const chat = (body: ChatBody): Reply => {
    const last = body.messages.at(-1);
    const prompt = last?.content;
    const format = isObject(body["response_format"]) ? body["response_format"]["type"] : null;
    if (Array.isArray(prompt)) return o.images ? ok(o.images(prompt as Json[])) : error(400, "image input is not supported");
    if (last?.role === "assistant") {
      return ok(o.continuation === "prefill" || (o.continuation && body["continue_final_message"] === true) ? "13 14 15 16" : "1 2 3 4 5 6");
    }
    if (String(prompt).startsWith("x x x")) return o.overflow ? error(400, o.overflow) : ok("fine");
    if (format === "json_schema") return o.schema ?? true ? ok('{"yes":true}') : error(400, "response_format json_schema is not supported");
    if (format === "json_object") return o.object ?? true ? ok('{ "yes": true }') : error(400, "response_format is not supported");
    if (body["tools"]) {
      return o.tools ?? true ? ok(null, { finish: "tool_calls", tool_calls: [{ ...TOOL_CALL, function: { ...TOOL_CALL.function, arguments: o.args ?? '{"value":42}' } }] })
        : ok("I would call it with 42.");
    }
    if (prompt === "Reply with OK") {
      const off = o.thinking === undefined || Object.entries(THINKING_OFF[o.thinking]).every(([k, v]) => JSON.stringify(body[k]) === JSON.stringify(v));
      return off ? ok("OK", { usage: { completion_tokens: 2 } }) : ok("OK", { usage: { completion_tokens: 350 }, reasoning_content: "Let me think about how to say OK..." });
    }
    const reply = ok("1 2 3", { usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    return [200, { ...(reply[1] as Json), timings: { prompt_per_second: 812.54, predicted_per_second: 21.3 } }];
  };
  return { chat, ...(o.models ? { models: o.models } : {}) };
}

const probe = (dir: string, baseUrl: string, profile: Json = {}, refresh = false, http: HttpLike = new Http({ connectTimeoutSec: 2 })): Promise<Capabilities> =>
  new Probe({ http, cacheDir: dir, env: {}, timeoutSec: 10 }).call(profileFor(testConfig(baseUrl, profile), "planner"), refresh);
const found = (o: Fake, profile: Json = {}): Promise<Capabilities> => withDir((dir) => withLlm(fake(o), (llm) => probe(dir, llm.baseUrl, profile)));
const cacheFiles = (dir: string): string[] => fs.readdirSync(join(dir, "probe")).map((f) => join(dir, "probe", f));

test("structured output: the strictest mode the server really honours", async () => {
  assert.equal((await found({})).structuredOutput, "json_schema");
  assert.equal((await found({ schema: false })).structuredOutput, "json_object");
  assert.equal((await found({ schema: false, object: false })).structuredOutput, "prompt");
  const ignores = await withDir((dir) => withLlm({ chat: (b) => ok(b["response_format"] ? "Yes, water is wet." : "OK") }, (llm) => probe(dir, llm.baseUrl)));
  assert.equal(ignores.structuredOutput, "prompt", "a server that ignores response_format");
});

test("tools: native only when the call has the right arguments", async () => {
  assert.equal((await found({})).toolCalls, "native");
  assert.equal((await found({ tools: false })).toolCalls, "none");
  assert.equal((await found({ args: '{"value":7}' })).toolCalls, "none");
});

test("thinking: the control that shortens the answer, none for a model that never thinks", async () => {
  for (const thinking of ["chat_template_kwargs", "reasoning_effort"] as const) {
    const r = await found({ thinking });
    assert.deepEqual([r.thinkingControl, r.reasoning], [thinking, "separate"]);
  }
  await withDir((dir) => withLlm(fake(), async (llm) => {
    const r = await probe(dir, llm.baseUrl);
    assert.deepEqual([r.thinkingControl, r.reasoning], ["none", "none"]);
    assert.equal(llm.chats.filter((c) => c.messages[0]?.content === "Reply with OK").length, 1, "a short plain reply settles it");
  }));
});

test("context: from the listing, the overflow error, or 8192", async () => {
  for (const [meta, n] of [[{ meta: { n_ctx: 32_768 } }, 32_768], [{ context_length: 8000 }, 8000], [{ max_model_len: 65_536 }, 65_536], [{ max_context_length: 24_576 }, 24_576]] as const) {
    const r = await found({ models: [{ id: "m", ...meta }] });
    assert.deepEqual([r.contextTokens, r.contextSource], [n, "models"]);
  }
  for (const [overflow, n] of [["prompt (400000 tokens) + max tokens (1) exceeds the context (12288)", 12_288], ["input exceeds exceeding limit of 16384", 16_384]] as const) {
    const r = await found({ overflow });
    assert.deepEqual([r.contextTokens, r.contextSource], [n, "overflow"]);
  }
  const r = await found({});
  assert.deepEqual([r.contextTokens, r.contextSource, r.promptTps, r.genTps], [8192, "default", 812.5, 21.3]);
});

test("model choice: auto skips embedding models and bad entries, a named model must be listed", async () => {
  const models = ["bad", { id: "text-embed-v1" }, { id: "chat-model" }, { id: "second" }];
  assert.equal((await found({ models })).modelId, "chat-model");
  assert.equal((await found({ models }, { model: "second" })).modelId, "second");
  await assert.rejects(found({ models }, { model: "missing" }), ModelUnavailableError);
});

test("profile values override the probe and are not probed until needed", () => withDir((dir) => withLlm(fake({ continuation: "prefill" }), async (llm) => {
  const own = { contextTokens: 4096, structuredOutput: "prompt", toolCalls: "none", thinking: { control: "reasoning_effort" }, continuation: "none" };
  const r = await probe(dir, llm.baseUrl, own);
  assert.deepEqual([r.contextTokens, r.contextSource, r.structuredOutput, r.toolCalls, r.thinkingControl, r.continuation],
    [4096, "profile", "prompt", "none", "reasoning_effort", "none"]);
  assert.ok(!llm.chats.some((c) => c["tools"] || c.messages[0]?.content === "Reply with OK"));
  const all = await probe(dir, llm.baseUrl);
  assert.deepEqual([all.toolCalls, all.continuation, all.structuredOutput], ["native", "prefill", "json_schema"]);
})));

test("results are cached by server and model, whatever time the listing carries", () => withDir(async (dir) => {
  const models = [{ id: "test-model", created: 1, context_length: 4096 }];
  await withLlm(fake({ models }), async (llm) => {
    const first = await probe(dir, llm.baseUrl);
    const asked = llm.chats.length;
    (models[0] as { created: number }).created = 2;
    assert.deepEqual(await probe(dir, llm.baseUrl), first);
    assert.equal(llm.chats.length, asked, "a cached probe sends no chat request");
    await probe(dir, llm.baseUrl, {}, true);
    assert.ok(llm.chats.length > asked, "refresh asks again");
    assert.equal(cacheFiles(dir).length, 1);
    (models[0] as { context_length: number }).context_length = 8192;
    assert.equal((await probe(dir, llm.baseUrl)).contextTokens, 8192);
    assert.equal(cacheFiles(dir).length, 2, "changed metadata is another model");
  });
}));

test("a damaged cache file, or one from before a field existed, is probed again", () => withDir((dir) => withLlm(fake({ continuation: "prefill" }), async (llm) => {
  await probe(dir, llm.baseUrl);
  const [file = ""] = cacheFiles(dir);
  const good = JSON.parse(fs.readFileSync(file, "utf8")) as Json;
  for (const damaged of ["{", '{"modelId": 3}', JSON.stringify({ ...good, continuation: undefined })]) {
    fs.writeFileSync(file, damaged);
    assert.equal((await probe(dir, llm.baseUrl)).continuation, "prefill");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), good);
  }
})));

test("an unreachable server is unavailable, and an all-failed probe is not cached", () => withDir(async (dir) => {
  await assert.rejects(probe(dir, "http://127.0.0.1:1/v1"), ModelUnavailableError);
  const dead: HttpLike = {
    get: async () => ({ status: 200, body: "", json: { data: [{ id: "dead" }] }, retryAfter: null }),
    post: async () => { throw new ModelUnavailableError("connection reset"); },
  };
  await assert.rejects(probe(dir, "http://127.0.0.1:1/v1", {}, false, dead), /all chat probes/);
  assert.ok(!fs.existsSync(join(dir, "probe")));
}));

test("pictures: only a model that names both colours sees them", async () => {
  const colour = (content: Json[]): string => (JSON.stringify(content).includes("R42u3PQQkAAAgEsOsf1") ? "Yellow" : "Green");
  assert.equal((await found({ images: (c) => `The picture is ${colour(c)}.` })).images, "native");
  for (const images of [undefined, () => "Yellow", () => "It could be red, orange, yellow or green.", () => "I cannot see pictures."]) {
    assert.equal((await found(images ? { images } : {})).images, "none");
  }
});

test("continuation: which way the server goes on with a started reply", async () => {
  for (const continuation of ["prefill", "continue_final_message"]) assert.equal((await found({ continuation })).continuation, continuation);
  assert.equal((await found({})).continuation, "none");
  await withDir((dir) => withLlm(fake({ continuation: "prefill" }), async (llm) => {
    await probe(dir, llm.baseUrl);
    assert.equal(textOf(llm.chats.find((c) => c.messages[1])?.messages[1]), "1 2 3 4 5 6 7 8 9 10 11 12");
  }));
});

test("describe in plain words", () => {
  assert.equal(describeCapabilities({ ...CAPS, structuredOutput: "json_object", toolCalls: "none" }), "16K context, JSON mode: yes, tools: no, thinking can be turned off");
  assert.equal(describeCapabilities({ ...CAPS, continuation: "prefill", images: "native" }),
    "16K context, JSON mode: yes, tools: yes, thinking can be turned off, long replies can be continued, can see images");
});

test("token counts of a stream: only where the server sends them and does not refuse the question", async () => {
  const counted = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":1}}\n\ndata: [DONE]\n\n';
  const says = (reply: Reply): Promise<Capabilities> => withDir((dir) => withLlm({ chat: (b) => (b["stream_options"] ? reply : ok("OK")) }, (llm) => probe(dir, llm.baseUrl)));
  assert.equal((await says([200, counted])).streamUsage, "native");
  assert.equal((await says([200, 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'])).streamUsage, "none");
  assert.equal((await says(error(400, "unknown field stream_options"))).streamUsage, "none");
});
