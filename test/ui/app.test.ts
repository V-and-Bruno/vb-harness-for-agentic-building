// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseConfig } from "../../src/config.ts";
import { DEMO_REQUEST } from "../../src/demo.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { Http } from "../../src/model/http.ts";
import { IMAGES } from "../../src/model/probe.ts";
import { Stream } from "../../src/model/stream.ts";
import { Notes } from "../../src/state/notes.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { Chats } from "../../src/ui/chats.ts";
import { Conversation, ThinkingTimer, UNSEEN } from "../../src/ui/conversation.ts";
import { type ChatBody, type FakeOptions, type Reply, isChatStream, error, ok, withLlm } from "../support/fake-llm.ts";
import type { FakeLlm } from "../support/fake-llm.ts";
import { CAPS, NODE, git, parallelTest as test, withDir } from "../support/helpers.ts";
import { PRICE, TAX, type Fixture, lastOf, planReply, replace, scripted, systemOf, task, withFixture } from "../support/run-fixture.ts";
import { Recorder, type Ui, rawConfig, streamed, withUi } from "../support/ui.ts";

const JPEG = `data:image/jpeg;base64,${Buffer.from("ffd8ffe0112233445566", "hex").toString("base64")}`;
const isSummary = (b: ChatBody): boolean => systemOf(b).startsWith("You summarize");
const RUN = "r20260101-000000-abcd";

type Chatting = Ui & { llm: FakeLlm; chat: string; say(text: string, more?: object): Promise<[string, any][]>; saved(): Promise<any>; streams(): ChatBody[] };
/** The app with one model and an open chat. */
const withChat = (o: { llm?: FakeOptions; profile?: object; config?: (baseUrl: string) => object }, body: (c: Chatting) => Promise<void>) => () =>
  withDir((tmp) => withLlm(o.llm ?? {}, (llm) => withUi(tmp, { config: o.config?.(llm.baseUrl) ?? rawConfig(llm.baseUrl, { ...o.profile }) }, async (ui) => {
    const chat = (await ui.post("/api/chats")).json.id;
    await body({ ...ui, llm, chat, saved: async () => (await ui.get(`/api/chats/${chat}`)).json, streams: () => llm.chats.filter(isChatStream),
      say: async (text, more = {}) => ui.events(`/api/streams/${(await ui.post(`/api/chats/${chat}/send`, { text, mode: "chat", ...more })).json.stream}`) });
  })));
const joined = (events: [string, any][], name: string): string => events.filter(([n]) => n === name).map(([, d]) => d.text).join("");

const COUNTS = { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 80 } };
const counted = (): Reply => [200, `${String(streamed([{ content: "Sure." }])[1])}data: ${JSON.stringify({ choices: [], usage: COUNTS })}\n\n`];

test("each message only adds to the end of the prompt, and what was reused is kept with the reply", withChat({ llm: { chat: (b) => (b["stream_options"] ? counted() : b["stream"] ? streamed([{ content: "Sure." }]) : ok("OK")) } }, async ({ say, saved, streams, get }) => {
  const first = await say("One");
  await say("Two");
  await say("Three");
  const sent = streams().map((b) => b.messages);
  assert.equal(sent.length, 3);
  for (const [i, now] of sent.slice(1).entries()) assert.deepEqual(now.slice(0, sent[i]!.length), sent[i], "the prompt before is the start of this one, unchanged");
  const use = { in: 100, out: 7, cached: 80 };
  assert.deepEqual([first.at(-1)![1].usage, (await saved()).messages.at(-1).usage], [use, use]);
  assert.equal((await get("/api/progress")).json.reused, 240);
}));

test("a server that does not count is not asked to, and no number is made up", withChat({ llm: { chat: (b) => (b["stream_options"] ? error(400, "unknown field") : b["stream"] ? streamed([{ content: "Sure." }]) : ok("OK")) } }, async ({ say, saved, streams }) => {
  const events = await say("One");
  assert.deepEqual(["usage" in events.at(-1)![1], "usage" in (await saved()).messages.at(-1), "stream_options" in streams()[0]!], [false, false, false]);
}));

test("chats: rename, switch the model, clear, delete", withChat({ llm: { models: [{ id: "model-a" }, { id: "model-b" }] } }, async ({ get, post }) => {
  const state = (await get("/api/state")).json;
  assert.deepEqual(state.models.map((m: any) => m.label), ["default · model-a", "default · model-b"]);
  assert.equal(state.reasons["verify.refuted_by_code"], "claim refuted by code");
  assert.deepEqual(state.efforts.map((e: any) => e.id), ["careful", "balanced", "quick"]);
  const { id, model } = (await post("/api/chats", { model: { profile: "default", model: "model-a" } })).json;
  assert.deepEqual(model, { profile: "default", model: "model-a" });
  assert.equal((await post(`/api/chats/${id}/rename`, { title: " Pricing " })).json.title, "Pricing");
  await post(`/api/chats/${id}/send`, { text: "hello", mode: "chat" });
  assert.equal((await post(`/api/chats/${id}/model`, { profile: "default", model: "model-b" })).json.messages.at(-1).content, "Handed over from model-a to model-b, with the whole conversation");
  const cleared = (await post(`/api/chats/${id}/clear`)).json;
  assert.deepEqual([cleared.messages, cleared.summary, cleared.title], [[], null, "Pricing"]);
  assert.equal((await get(`/api/context?profile=default&model=model-b&chat=${id}`)).json.used, 0);
  assert.equal((await post(`/api/chats/${id}/model`, { profile: "nope", model: "x" })).status, 400);
  assert.equal((await get("/api/chats")).json.length, 2);
  assert.equal((await post(`/api/chats/${id}/delete`)).status, 200);
  assert.equal((await get("/api/chats")).json.length, 1);
  for (const path of [`/api/chats/${id}`, "/api/chats/..%2Fconfig"]) assert.equal((await get(path)).status, 404);
}));

test("a chat asks the model it was switched to, not an unloaded default", withChat({ llm: { models: [{ id: "model-b" }], chat: (b) => (b["stream"] ? streamed([{ content: "From B." }]) : ok("OK")) },
  config: (url) => ({ profiles: { default: { baseUrl: url, model: "unloaded-a" } } }) }, async ({ post, events }) => {
  const { id } = (await post("/api/chats", { model: { profile: "default", model: "model-b" } })).json;
  const { stream } = (await post(`/api/chats/${id}/send`, { text: "Hello", mode: "chat" })).json;
  const got = await events(`/api/streams/${stream}`);
  assert.deepEqual([joined(got, "text"), got.at(-1)?.[0]], ["From B.", "done"]);
}));

test("the whole config is saved only when it is valid", withChat({}, async ({ get, post, home }) => {
  const file = join(home, "config.json");
  const before = fs.readFileSync(file, "utf8");
  assert.equal((await get("/api/config")).json.text, before);
  for (const [text, message] of [["{ not json", /not valid JSON/], [JSON.stringify({ ...JSON.parse(before), colour: "blue" }), /colour/], ["[1, 2]", /./]] as const) {
    const r = await post("/api/config", { text });
    assert.equal(r.status, 400);
    assert.match(r.json.error, message);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing invalid was written");
  assert.equal((await post("/api/config", { text: JSON.stringify({ ...JSON.parse(before), requireGreenBaseline: true }) })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).requireGreenBaseline, true);
  fs.writeFileSync(file, "{broken json");
  const broken = (await get("/api/settings")).json;
  assert.equal(broken.configured, false);
  assert.match(broken.error, /not valid JSON/);
}));

test("a chat whose build is still going is not deleted", withChat({}, async ({ get, post, home, chat }) => {
  new Chats(join(home, "chats")).append(chat, { role: "build", runId: RUN, project: "p" });
  const store = new RunStore(join(home, "runs"), RUN);
  store.writeRun({ status: "running" });
  fs.writeFileSync(store.lockPath, JSON.stringify({ pid: process.pid }));
  const refused = await post(`/api/chats/${chat}/delete`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /stop it first/);
  store.updateRun({ status: "failed" });
  assert.equal((await post(`/api/chats/${chat}/delete`)).status, 200);
  assert.deepEqual((await get("/api/chats")).json, []);
}));

test("pictures reach only a model that sees them", () => {
  let sees = true;
  // The probe shows a solid colour and asks which: a blind server refuses, a seeing one names it.
  const chat = (b: ChatBody) => {
    if (b["stream"]) return streamed([{ content: "A blue button." }]);
    const { content } = b.messages.at(-1) ?? {};
    if (!Array.isArray(content)) return ok("OK");
    return sees ? ok(IMAGES.find(([, data]) => JSON.stringify(content).includes(data))?.[0] ?? "unknown") : error(400, "no pictures here");
  };
  return withChat({ llm: { chat }, config: (url) => ({ profiles: { default: { baseUrl: url, model: "test-model" } } }) }, async ({ get, post, home, chat: id, say, saved, streams }) => {
    const abilities = async () => (await get("/api/abilities?profile=default&model=test-model")).json;
    const send = (data: object) => post(`/api/chats/${id}/send`, { text: "look", mode: "chat", ...data });
    assert.deepEqual(await abilities(), { images: true, tools: false });
    const svg = Buffer.from("<svg/>").toString("base64");
    for (const bad of ["data:text/html;base64,PGI+", "https://example.com/x.png", `data:image/png;base64,${svg}`, `data:image/svg+xml;base64,${svg}`]) assert.equal((await send({ images: [bad] })).status, 400, bad);
    assert.equal((await send({ images: [JPEG, JPEG, JPEG, JPEG] })).status, 400, "at most 3");
    assert.equal((await send({ images: [JPEG], mode: "build" })).status, 400, "Build takes words");
    await say("What is this?", { images: [JPEG] });
    assert.deepEqual(streams().at(-1)?.messages.at(-1)?.content, [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: JPEG } }]);
    assert.deepEqual((await saved()).messages[0].images, [JPEG]);
    assert.equal((await send({ text: "", images: [JPEG] })).status, 200, "a picture alone is a message");

    sees = false;
    fs.rmSync(join(home, ".cache"), { recursive: true });
    assert.deepEqual(await abilities(), { images: false, tools: false });
    const refused = await send({ images: [JPEG] });
    assert.deepEqual([refused.status, refused.json.error], [400, "this model cannot see pictures"]);
    await say("So?");
    assert.equal(streams().at(-1)?.messages.find((m) => String(m.content).includes("What is this?"))?.content, `What is this?\n\n${UNSEEN}`);
  })();
});
test("a reply streams text and thinking, and is saved", withChat({ llm: { chat: () => streamed([{ reasoning_content: "Let me think." }, { content: "Hel" }, { content: "lo <thi" }, { content: "nk>inline</think>!" }]) } },
  async ({ say, saved, llm }) => {
    const events = await say("Say hello");
    assert.deepEqual([joined(events, "text"), joined(events, "thinking")], ["Hello !", "Let me think.inline"]);
    const [name, { finish, thinkingMs }] = events.at(-1) ?? ["", {}];
    assert.deepEqual([name, finish, Number.isInteger(thinkingMs)], ["done", "stop", true]);
    const { title, messages } = await saved();
    assert.equal(title, "Say hello");
    assert.deepEqual(messages.map((m: any) => [m.role, m.content]), [["user", "Say hello"], ["assistant", "Hello !"]]);
    assert.deepEqual([messages[1].thinking, messages[1].thinkingMs], ["Let me think.inline", thinkingMs]);
    assert.deepEqual(llm.chats.at(-1)?.messages.map((m) => m.role), ["system", "user"]);
  }));

test("the thinking timer runs from the first thought to the first answer", () => {
  let now = 10_000;
  const at = (ms: number, timer: ThinkingTimer, kind: "text" | "thinking") => { now = ms; timer.piece(kind); };
  const timer = new ThinkingTimer(() => now);
  at(10_000, timer, "text");
  assert.equal(timer.ms, null, "an answer before any thinking");
  for (const [ms, kind] of [[10_000, "thinking"], [14_200, "thinking"], [15_000, "text"], [30_000, "thinking"], [30_000, "text"]] as const) at(ms, timer, kind);
  assert.equal(timer.ms, 5000, "thinking after the answer started does not stretch it");
  const only = new ThinkingTimer(() => now);
  at(30_000, only, "thinking");
  at(33_500, only, "thinking");
  assert.equal(only.ms, 3500, "no answer came: up to the last thought");
});

test("a reply that only thought is asked again with thinking off", withChat({ profile: { thinking: { control: "chat_template_kwargs", effort: "low", budgetTokens: null } },
  llm: { chat: (b) => (b["chat_template_kwargs"] ? streamed([{ content: "Plan: three tasks." }]) : streamed([{ reasoning_content: "Let me think at length..." }], "length")) } }, async ({ say, saved, streams }) => {
  const events = await say("Plan it");
  assert.ok(events.some(([name]) => name === "notice"));
  assert.deepEqual([events.at(-1)?.[0], events.at(-1)?.[1].finish], ["done", "stop"]);
  assert.deepEqual(streams().slice(-2).map((b) => b["chat_template_kwargs"]), [undefined, { enable_thinking: false }]);
  const last = (await saved()).messages.at(-1);
  assert.deepEqual([last.content, last.retried, last.thinking], ["Plan: three tasks.", true, "Let me think at length..."]);
}));

test("a reply that never answers is an error, not an empty message", withChat({ llm: { chat: () => streamed([{ reasoning_content: "Still thinking..." }], "length") } }, async ({ say, saved }) => {
  const events = await say("Plan it");
  assert.ok(!events.some(([name]) => name === "notice"), "with no way to turn thinking off there is nothing to retry");
  assert.equal(events.at(-1)?.[0], "error");
  assert.match(String(events.at(-1)?.[1].error), /whole output allowance .* on thinking and gave no answer/);
  assert.deepEqual((await saved()).messages.map((m: any) => m.role), ["user"]);
}));

test("old messages become a summary when the context is small", withChat({ profile: { contextTokens: 2048, maxOutputTokens: 500 },
  llm: { chat: (b) => streamed([{ content: isSummary(b) ? "Earlier: they talked about prices." : "ok" }]) } }, async ({ say, saved, llm }) => {
  for (let i = 0; i < 3; i += 1) await say(`message ${i} ${"x".repeat(900)}`);
  const last = llm.chats.findLast((b) => !isSummary(b));
  assert.ok(String(last?.messages[1]?.content).includes("Summary of the earlier conversation:\nEarlier: they talked about prices."));
  assert.ok(lastOf(last as ChatBody).includes("message 2"));
  assert.ok(!last?.messages.some((m) => String(m.content).includes("message 0")));
  assert.equal((await saved()).summary.text, "Earlier: they talked about prices.");
}));

test("Compact summarizes the chat and frees context", withChat({ llm: { chat: (b) => streamed([{ content: isSummary(b) ? "Short recap." : "ok" }]) } }, async ({ get, post, say, chat }) => {
  const used = async (id: string) => (await get(`/api/context?profile=default&model=test-model&chat=${id}`)).json.used;
  await say(`Long discussion ${"word ".repeat(200)}`);
  const before = await used(chat);
  assert.equal((await post(`/api/chats/${chat}/compact`)).json.summary.text, "Short recap.");
  assert.ok(await used(chat) < before);
  assert.equal(await used("missing"), 0);
  assert.equal((await post(`/api/chats/${chat}/compact`)).status, 400, "nothing new to compact");
}));

test("a summary names what was attached, keeps the previous one, and a stopped empty reply is not saved", () => withDir((tmp) => withLlm({ chat: (b) => streamed([{ content: isSummary(b) ? "Updated recap." : "ok" }]) }, async (llm) => {
  const chats = new Chats(join(tmp, "chats"));
  const { id } = chats.create({ profile: "default", model: "m" });
  chats.append(id, { role: "user", content: "Check report", files: [{ kind: "csv", meta: "", name: "data.csv", content: "rows" }], design: "frame", images: [JPEG] });
  chats.append(id, { role: "assistant", content: "Done." });
  let probes = 0;
  const probe = { call: async () => {
    probes += 1;
    return { ...CAPS, toolCalls: "none" as const };
  } };
  const parts = { config: parseConfig(rawConfig(llm.baseUrl)), chats, probe, http: new Http(), env: {} };
  const talk = new Conversation({ ...parts, stream: new Stream({}) });
  const summarized = (): string => lastOf(llm.chats.findLast(isSummary) as ChatBody);
  await talk.compact(id);
  for (const part of ["files: data.csv", "figma design attached", "1 image"]) assert.ok(summarized().includes(part), part);
  chats.append(id, { role: "user", content: "x".repeat(20_000) });
  await talk.compact(id);
  assert.ok(summarized().includes("Previous summary:\nUpdated recap."));
  await talk.run(talk.prepare(id), new Recorder());
  assert.equal(probes, 1);

  const before = chats.get(id).messages.length;
  const stopped = new Conversation({ ...parts, stream: { call: async () => ({ finish: "stopped", calls: [] }) } });
  const sink = new Recorder();
  await stopped.run(stopped.prepare(id), sink);
  assert.equal(chats.get(id).messages.length, before);
  assert.deepEqual(sink.sent.at(-1), ["done", { finish: "stopped" }]);
})));

// --- builds ---

type Building = Ui & Fixture & { chat: string; build(text: string): Promise<string>; store(run: string): RunStore; endOf(run: string, after?: number): Promise<[string, any][]> };
/** The app with a linked project and a scripted model. */
const withBuild = (o: Parameters<typeof withFixture>[0], body: (b: Building) => Promise<void>) => () => withFixture(o, async (f) => {
  const config = { ...rawConfig(f.llm.baseUrl), gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"], review: "full",
    stacks: { astro: { detect: ["astro.config.mjs"], alwaysGates: ["typecheck"], protectedPaths: [".env*", "tools/**"], gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"], parser: "astro_check", costRank: 3 } } } } };
  await withUi(f.tmp, { config, env: f.env }, async (ui) => {
    const chat = (await ui.post("/api/chats")).json.id;
    const linked = (await ui.post("/api/projects/link", { path: f.repo })).json;
    assert.deepEqual([linked.name, linked.linked, linked.clean, linked.branch, linked.stack], ["repo", true, true, "main", "astro"]);
    await body({ ...f, ...ui, config: f.config, chat, store: (run) => new RunStore(join(ui.home, "runs"), run), endOf: (run, after = 0) => ui.events(`/api/runs/${run}/events?after=${after}`),
      build: async (text) => (await ui.post(`/api/chats/${chat}/send`, { text, mode: "build", project: "repo" })).json.run } as Building);
  });
});
const T1 = task("T1", "Double the price", [PRICE]);
const DOUBLE = replace(PRICE, "  return n;", "  return n * 2;");

test("a build streams its events, waits for answers, replays and shows its report", withBuild({ script: { plan: [planReply([T1], [{ text: "Which currency?", blocking: true }]), planReply([T1])], "T1 implement": DOUBLE } },
  async ({ get, post, bare, chat, build, endOf }) => {
    assert.equal((await post(`/api/chats/${chat}/send`, { text: "Double it", mode: "build", project: "nope" })).status, 404);
    const run = await build("Double the price.");
    assert.match(run, /^r\d{8}-\d{6}-[0-9a-f]{4}$/);
    const first = await endOf(run);
    const { status, questions } = first.findLast(([name]) => name === "run")?.[1];
    assert.deepEqual([status, questions, first.at(-1)], ["waiting", ["Which currency?"], ["end", { status: "waiting" }]]);
    const seqs = first.filter(([name]) => name === "event").map(([, d]) => d.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
    assert.equal((await bare(`/api/runs/${run}/answer`, { answers: ["USD"] })).status, 403, "answers need the token");
    assert.equal((await post(`/api/runs/${run}/answer`, { answers: ["USD", "EUR"] })).status, 400);
    assert.equal((await post(`/api/runs/${run}/answer`, { answers: ["USD"] })).status, 200);
    const rest = await endOf(run, seqs.at(-1));
    const events = rest.filter(([name]) => name === "event").map(([, d]) => d);
    assert.ok(events.every((d) => d.seq > (seqs.at(-1) ?? 0)), "replay starts after the given number");
    assert.deepEqual(rest.at(-1), ["end", { status: "done" }]);
    assert.deepEqual(rest.findLast(([name]) => name === "run")?.[1].tasks, [{ id: "T1", title: "Double the price", dependsOn: [] }]);
    assert.ok(events.some((d) => d.kind === "done" && d.subject === "task"));
    assert.ok(events.filter((d) => d.reason).every((d) => d.reasonText), "every reason comes with its words");
    const report = await get(`/api/runs/${run}/report`);
    assert.match(report.headers["content-type"] ?? "", /^text\/markdown/);
    assert.ok(report.body.includes("Findings"));
    const { messages } = (await get(`/api/chats/${chat}`)).json;
    assert.deepEqual(messages.map((m: any) => [m.role, m.mode ?? null, m.project ?? null]), [["user", "build", null], ["build", null, "repo"]]);
    assert.ok(!messages.some((m: any) => "repo" in m), "chats name the project, never its path");
    assert.equal((await get("/api/runs/..%2F..%2Fsecret/report")).status, 404);
  }));

test("another message puts a build's question aside, and a new build keeps what was asked", withBuild({ script: { plan: [planReply([T1], [{ text: "Which currency?", blocking: true }]), planReply([T1])], "T1 implement": DOUBLE } },
  async ({ get, post, chat, build, store, endOf }) => {
    const statusOf = async (): Promise<unknown> => (await get("/api/chats")).json.find((c: any) => c.id === chat).runStatus;
    const first = await build("Double the price.");
    await endOf(first);
    assert.equal(await statusOf(), "waiting");
    store(first).updateRun({ askedAt: "2999-01-01T00:00:00Z" });
    const second = await build("In dollars");
    await endOf(second);
    const request = store(second).readRequest() ?? "";
    for (const part of ["Double the price.", "- Which currency?", "In dollars"]) assert.ok(request.includes(part), part);
    assert.equal(await statusOf(), "done");
    // Told apart by time: only a message after the question puts it aside.
    store(second).updateRun({ status: "waiting", questions: ["Sure?"], askedAt: "2999-01-01T00:00:00Z" });
    await post(`/api/chats/${chat}/send`, { text: "Never mind", mode: "chat" });
    assert.equal(await statusOf(), "waiting", "written before the question came");
    store(second).updateRun({ askedAt: "2020-01-01T00:00:00Z" });
    assert.equal(await statusOf(), "skipped");
    assert.equal((await post(`/api/runs/${second}/answer`, { answers: ["Yes", "No"] })).status, 400, "it can still be answered");
    const third = await build("Now something new");
    await endOf(third);
    assert.equal(store(third).readRequest()?.trim(), "Now something new", "the question was already put aside");
  }));

test("Stop ends a build between tasks, and Resume continues it", () => {
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const reply = scripted({ plan: planReply([T1, task("T2", "Raise the tax", [TAX])]), "T1 implement": DOUBLE, "T2 implement": replace(TAX, "0.2", "0.25") });
  // T1's first request waits until the test has asked the run to stop, so the stop lands inside a task.
  const llm = async (b: ChatBody) => {
    if (/^T1: /m.test(lastOf(b)) && systemOf(b).startsWith("You make")) {
      reached.resolve();
      await go.promise;
    }
    return reply(b);
  };
  return withBuild({ chat: llm as unknown as (b: ChatBody) => ReturnType<typeof reply> }, async ({ get, post, bare, chat, build, store, endOf }) => {
    const run = await build("Double the price, raise the tax.");
    await reached.promise;
    assert.equal((await bare(`/api/runs/${run}/stop`)).status, 403, "a stop needs the token");
    assert.equal((await post(`/api/runs/${RUN}/stop`)).status, 404);
    assert.deepEqual((await post(`/api/runs/${run}/stop`)).json, { stopping: true });
    const following = endOf(run);
    await sleep(300);
    go.resolve();
    const events = await following;
    assert.deepEqual(events.at(-1), ["end", { status: "stopped" }]);
    assert.ok(events.some(([name, d]) => name === "run" && d.stopping === true), "the page learns a stop is pending");
    assert.match(String(events.find(([, d]) => d.task === "T2" && d.kind === "skipped")?.[1].detail), /stopped by the user/);
    const { status, exitCode } = store(run).readRun();
    assert.deepEqual([status, exitCode, store(run).readTaskState("T1")?.["state"]], ["stopped", 2, "done"]);
    assert.deepEqual((await post(`/api/runs/${run}/stop`)).json, { stopping: false });
    const listed = (await get("/api/chats")).json.find((c: any) => c.id === chat);
    assert.deepEqual([listed.run, listed.runStatus], [run, "stopped"]);

    assert.equal((await bare(`/api/runs/${run}/resume`)).status, 403);
    assert.deepEqual((await post(`/api/runs/${run}/resume`)).json, { run });
    assert.deepEqual((await endOf(run)).at(-1), ["end", { status: "done" }]);
    assert.equal(fs.readFileSync(join(String(store(run).readRun()["worktree"]), TAX), "utf8"), "export const rate = 0.25;\n");
    assert.equal((await post(`/api/runs/${RUN}/resume`)).status, 404);
    assert.match((await post(`/api/runs/${run}/resume`)).json.error, /cannot be resumed/);
  })();
});

test("a finished build shows its diff; an edit is a commit on its branch and never touches the project", withBuild({ script: { plan: planReply([T1]), "T1 implement": DOUBLE } },
  async ({ get, post, bare, repo, env, build, store, endOf }) => {
    const run = await build("Double the price.");
    await endOf(run);
    const at = `/api/runs/${run}`;
    const read = async (path: string) => get(`${at}/file?path=${encodeURIComponent(path)}`);
    const { files, branch, edits, checks } = (await get(`${at}/changes`)).json;
    assert.deepEqual([files.map((f: any) => [f.path, f.kind, f.added, f.removed]), branch, edits, checks], [[[PRICE, "changed", 1, 1]], `harness/${run}`, 0, null]);
    assert.ok(files[0].lines.some((l: any) => l.kind === "+" && l.text === "  return n * 2;"));
    const listed = (await get(`${at}/files`)).json;
    assert.ok(listed.includes(TAX) && !listed.some((f: string) => f.startsWith(".git/")));
    for (const path of ["../../config.json", "/etc/hosts", ".git", "nope.ts", "src\\..\\..\\x"]) assert.equal((await read(path)).status, 400, path);

    const { text, version } = (await read(PRICE)).json;
    const save = (data: object) => post(`${at}/file`, { path: PRICE, text: text.replace("* 2", "* 3"), version, ...data });
    assert.equal((await bare(`${at}/file`, { path: PRICE, text, version })).status, 403, "an edit needs the token");
    assert.equal((await save({ version: "0" })).status, 400, "someone else changed it");
    const tool = (await read("tools/typecheck.mjs")).json;
    assert.match((await save({ ...tool, text: "" })).json.error, /protected/, "a check cannot be edited away");
    const saved = (await save({})).json;
    assert.ok(saved.text.includes("n * 3") && saved.version !== version);
    const tree = String(store(run).readRun()["worktree"]);
    assert.match(await git(tree, env, "log", "-1", "--format=%s"), /^edit: src\/lib\/price\.ts/);
    assert.equal(await git(tree, env, "status", "--porcelain"), "");
    assert.equal(await git(repo, env, "status", "--porcelain"), "");
    assert.ok(fs.readFileSync(join(repo, PRICE), "utf8").includes("return n;"), "the project is as it was (I11)");
    assert.match((await get(`${at}/report`)).body, /saved 1 edit after the project's checks ran/);

    assert.deepEqual((await post(`${at}/check`)).json.map((c: any) => [c.gate, c.ok]), [["typecheck", true]]);
    await save({ version: saved.version, text: `${saved.text}// BROKEN\n` });
    const [check] = (await post(`${at}/check`)).json;
    assert.deepEqual([check.ok, /not assignable/.test(check.first)], [false, true]);
    const after = (await get(`${at}/changes`)).json;
    assert.deepEqual([after.edits, after.checks[0].ok], [2, false]);
  }));

test("the demo builds the sample project without a config", () => withDir((tmp) => withUi(tmp, {}, async ({ get, post, events, home }) => {
  const { id } = (await post("/api/chats")).json;
  const { run } = (await post("/api/demo", { chat: id })).json;
  const got = await events(`/api/runs/${run}/events?after=0`);
  assert.deepEqual(got.at(-1), ["end", { status: "done" }]);
  assert.deepEqual(got.findLast(([name]) => name === "run")?.[1].tasks.map((t: any) => t.id), ["T1", "T2"]);
  assert.ok(!got.some(([, d]) => d.reason === "model.invalid_json"), "the scripted model answers every step");
  const report = (await get(`/api/runs/${run}/report`)).body;
  assert.ok(report.includes("a scripted model answered, not a real one"));
  assert.match(report, /\| T1 \| Double the price \| done \| `[0-9a-f]{7}` \| 1 \|/, "the scripted first edit fails and is fixed");
  assert.deepEqual((await get(`/api/runs/${run}/changes`)).json.files.map((f: any) => f.path), ["src/price.ts", "src/total.ts"]);
  assert.deepEqual((await get(`/api/chats/${id}`)).json.messages.map((m: any) => m.content ?? m.runId), [DEMO_REQUEST, run]);
  assert.equal(fs.existsSync(join(home, "config.json")), false, "the user's config is never written");
  assert.equal(fs.existsSync(join(home, "runs")), false, "nor their runs");
})));

// --- models and settings ---

/** Stands in for lms and ollama: answers the fixed subcommands. */
const FAKE_CLI = `
const a = process.argv.slice(2).join(" ");
const said = a === "ls --json" ? '[{"type":"llm","modelKey":"local/coder-7b"},{"type":"embedding","modelKey":"local/embed-v1"},{"modelKey":"bad key"}]'
  : a.startsWith("load -y ") ? "loaded " + process.argv.at(-1) : a === "unload --all" ? "unloaded all" : a.startsWith("pull ") ? "pulled " + process.argv.at(-1)
  : a === "list" ? "key=" + ("HARNESS_TEST_API_KEY" in process.env) + " host=" + process.env.OLLAMA_HOST : "ran " + a;
console.log(said);
`;
const cli = (tmp: string): string[] => {
  fs.writeFileSync(join(tmp, "cli.mjs"), FAKE_CLI);
  return [NODE, join(tmp, "cli.mjs")];
};
const ollamaWith = (...names: string[]): FakeOptions => ({ routes: { "/api/tags": [200, { models: names.map((name) => ({ name })) }] }, models: names.map((id) => ({ id })) });
const rootOf = (llm: FakeLlm): string => llm.baseUrl.replace(/\/v1$/, "");

test("a provider's tool never gets a key", () => withDir((tmp) => withLlm(ollamaWith(), (llm) =>
  withUi(tmp, { env: { ...(process.env as Env), HARNESS_TEST_API_KEY: "not-a-real-key", OLLAMA_HOST: "127.0.0.1:9" }, detect: { clis: { ollama: cli(tmp) }, urls: { lmstudio: "http://127.0.0.1:9/v1", ollama: rootOf(llm) } } }, async ({ post }) => {
    assert.equal((await post("/api/providers/action", { kind: "ollama", action: "list" })).json.output, "key=false host=127.0.0.1:9");
  }))));

test("choosing a model: found servers, tool actions, and the measured result", () => withDir((tmp) => withLlm({ models: [] }, (lms) => withLlm(ollamaWith("coder:7b"), (ollama) =>
  withUi(tmp, { detect: { clis: { lms: cli(tmp), ollama: cli(tmp) }, urls: { lmstudio: lms.baseUrl, ollama: rootOf(ollama) } } }, async ({ get, post, config }) => {
    assert.equal((await get("/api/state")).json.configured, false);
    const found = (await get("/api/providers")).json.filter((p: any) => p.kind !== "local");
    assert.deepEqual(found.map((p: any) => [p.kind, p.up, p.models, p.error]), [["lmstudio", true, [], "no model is loaded"], ["ollama", true, ["coder:7b"], null]]);
    const act = async (kind: string, action: string, model?: string) => post("/api/providers/action", { kind, action, ...(model ? { model } : {}) });
    assert.deepEqual((await act("lmstudio", "ls")).json.models, ["local/coder-7b"], "names that fail the check never reach a button");
    assert.equal((await act("lmstudio", "load", "local/coder-7b")).json.output, "loaded local/coder-7b");
    assert.equal((await act("lmstudio", "unload_all")).json.output, "unloaded all");
    assert.equal((await act("ollama", "pull", "coder:7b")).json.output, "pulled coder:7b");
    assert.equal((await act("ollama", "pull", "x; rm -rf ~")).status, 400);
    const used = (await post("/api/providers/use", { kind: "ollama", model: "coder:7b" })).json;
    assert.deepEqual([used.profile, used.model], ["ollama", "coder:7b"]);
    assert.match(used.summary, /context/);
    assert.deepEqual([config().profiles.ollama.baseUrl, config().profiles.ollama.model], [ollama.baseUrl, "coder:7b"]);
    assert.ok(Object.values(config().roles).every((r) => r === "ollama"), "the first provider takes every role");
    assert.equal((await get("/api/state")).json.configured, true);
    assert.equal((await post("/api/providers/custom", { baseUrl: lms.baseUrl, keyEnv: "sk-123" })).status, 400, "a key typed where a name goes is refused");
    assert.equal((await post("/api/providers/use", { kind: "custom", baseUrl: "file:///etc", model: "m" })).status, 400);
    const started = (await post("/api/providers/use", { kind: "ollama", model: "coder:7b", async: true })).json;
    assert.deepEqual([started.status, started.profile, started.model], ["probing", "ollama", "coder:7b"]);
    let probed: any;
    while ((probed = (await get("/api/probe")).json).status === "probing") await sleep(20);
    assert.equal(probed.status, "done");
    assert.match(probed.summary, /context/);
  })))));

test("settings: the mode and the planning model", () => withDir((tmp) => withLlm(ollamaWith("small:7b", "large:32b"), (llm) =>
  withUi(tmp, { detect: { clis: {}, urls: { lmstudio: "http://127.0.0.1:9/v1", ollama: rootOf(llm) } } }, async ({ get, post, config }) => {
    const use = (model: string, more = {}) => post("/api/providers/use", { kind: "ollama", model, ...more });
    assert.deepEqual((await get("/api/settings")).json, { configured: false });
    assert.equal((await use("small:7b", { as: "second" })).status, 400, "a second model needs a first");
    assert.equal((await post("/api/settings", { mode: "quick" })).status, 400, "no config yet");
    await use("small:7b");
    let s = (await get("/api/settings")).json;
    assert.deepEqual([s.mode, s.review, s.first, s.second], ["balanced", "light", "ollama", null]);
    assert.deepEqual(s.modes.map((m: any) => m.id), ["careful", "balanced", "quick"]);
    assert.ok(!JSON.stringify(s).includes("apiKeyEnv"));
    s = (await post("/api/settings", { mode: "careful" })).json;
    assert.deepEqual([s.mode, s.review, config().requireGreenBaseline, config().maxFixRounds], ["careful", "full", true, 3]);
    assert.equal((await post("/api/settings", { mode: "reckless" })).status, 400);

    const used = (await use("large:32b", { as: "second" })).json;
    assert.deepEqual([used.profile, used.model, used.second], ["planning", "large:32b", true]);
    s = (await get("/api/settings")).json;
    assert.deepEqual([s.second, s.profiles.find((p: any) => p.profile === "planning")], ["planning", { profile: "planning", model: "large:32b", baseUrl: llm.baseUrl }]);
    const { roles, profiles } = config();
    assert.deepEqual([roles.planner, roles.reviewer, roles.verifier, roles.implementer, roles.fixer], ["planning", "planning", "planning", "ollama", "ollama"]);
    assert.equal(profiles.ollama.model, "small:7b", "the first model is unchanged");
    assert.equal((await post("/api/settings", { second: null })).json.second, null);
    assert.deepEqual([...new Set(Object.values(config().roles))], ["ollama"]);
    assert.equal((await post("/api/settings", { second: "planning" })).json.second, "planning");
    assert.equal((await post("/api/settings", { second: "nope" })).status, 400);
    assert.equal((await get("/api/settings")).json.mode, "careful", "changing models leaves the mode alone");
  }))));

test("agent mode: Settings switches it, and a note reaches a run", withChat({}, async ({ get, post, bare, home, config }) => {
  assert.equal((await get("/api/settings")).json.runMode, "pipeline");
  assert.equal((await post("/api/settings", { runMode: "agent" })).json.runMode, "agent");
  assert.equal((await post("/api/settings", { runMode: "yolo" })).status, 400);
  assert.equal(config().mode, "agent", "a wrong value writes nothing");
  const store = new RunStore(join(home, "runs"), RUN);
  store.writeRun({ status: "running", mode: "agent" });
  fs.writeFileSync(store.lockPath, JSON.stringify({ pid: process.pid }));
  const note = `/api/runs/${RUN}/note`;
  assert.deepEqual((await post(note, { text: "Use the existing Button component." })).json, { note: 1 });
  assert.deepEqual(new Notes(store.dir).read().map((n) => n.text), ["Use the existing Button component."]);
  assert.equal((await post(note, { text: " " })).status, 400);
  assert.equal((await bare(note, { text: "x" })).status, 403);
  assert.equal((await post("/api/runs/r20261103-120000-ffff/note", { text: "x" })).status, 404);
}));

test("Check setup runs the doctor", async () => {
  await withDir((tmp) => withUi(tmp, {}, async ({ app, get }) => {
    const { ready, checks } = (await get("/api/doctor")).json;
    assert.deepEqual([ready, checks.map((c: any) => c.area)], [false, ["node", "git", "config"]]);
    const state = (await get("/api/state")).json;
    assert.match(state.version, /^\d+\.\d+\.\d+/);
    assert.equal(typeof state.runtime?.node, "string");
    assert.equal(typeof state.configPath, "string");
    const lanState = JSON.parse(String((await app.call({ method: "GET", path: "/api/state", query: {}, headers: {}, body: "", remote: true })).body));
    assert.equal(lanState.runtime, undefined);
    assert.equal(lanState.configPath, undefined);
  }));
  await withChat({}, async ({ get }) => {
    const { ready, checks } = (await get("/api/doctor")).json;
    assert.deepEqual([ready, checks.at(-1).area], [true, "model"]);
    assert.equal((await get("/api/doctor?project=nope")).status, 404);
  })();
});

test("files reach any model as text; pages that are only pictures need one that sees", withChat({ llm: { chat: (b) => (b["stream"] ? streamed([{ content: "Parsed!" }]) : Array.isArray(b.messages.at(-1)?.content) ? error(400, "no pictures") : ok("OK")) } },
  async ({ post, chat, say, streams }) => {
    const csv = { kind: "csv", name: "menu.csv", text: "Item,Price\nBread,5\n" };
    const xlsx = { kind: "xlsx", name: "hours.xlsx", sheets: [{ name: "Main", rows: [["Day", "Open"], ["Mon", "07:00"]] }] };
    assert.equal((await say("Summarize these", { files: [csv, xlsx] })).at(-1)?.[0], "done");
    for (const part of ["| Item | Price |", "### Sheet: Main", "Read-only parsed attachment"]) assert.ok(lastOf(streams().at(-1) as ChatBody).includes(part), part);
    const send = (file: object) => post(`/api/chats/${chat}/send`, { text: "Read this", mode: "chat", files: [file] });
    await say("Read this", { files: [{ kind: "pdf", name: "brochure.pdf", pages: 1, text: "Bakery spec", images: [], left: 2 }, { kind: "text", name: "plan.docx", text: "We open on 3 March" }] });
    for (const part of ["Bakery spec", "2 pictures in the PDF left out", "We open on 3 March"]) assert.ok(lastOf(streams().at(-1) as ChatBody).includes(part), part);
    assert.match((await send({ kind: "pdf", name: "scan.pdf", pages: 1, text: "", images: [], left: 1 })).json.error, /cannot see pictures/);
    assert.match((await send({ kind: "text", name: ".env", text: "KEY=1" })).json.error, /keys or passwords/);
    assert.match((await post(`/api/chats/${chat}/send`, { text: "Build", mode: "build", files: [csv] })).json.error, /read-only/);
    assert.equal((await post(`/api/chats/${chat}/send`, { text: "hi", mode: "chat", reads: "" })).status, 200, "blank reads means none");
  }));

test("files of the page are cached by their content", withChat({}, async ({ get }) => {
  const css = await get("/app.css");
  assert.deepEqual([css.status, css.headers["cache-control"]], [200, "no-cache"]);
  assert.equal((await get("/app.css", { "If-None-Match": css.headers.etag ?? "" })).status, 304);
  assert.match((await get("/fonts/InterVariable.woff2")).headers["cache-control"] ?? "", /immutable/);
}));

// --- projects ---

test("linking and fixing: only a real yes confirms, and the project is described by known facts", withBuild({}, async ({ get, post, repo }) => {
  const [project] = (await get("/api/projects")).json;
  assert.deepEqual([project.name, project.error, project.clean], ["repo", null, true]);
  assert.equal((await post("/api/projects/validate", { path: join(repo, "nope") })).json.error === null, false);
  for (const [action, data] of [["clone", { url: "https://example.com/a/b.git", name: "b" }], ["create", { name: "site", template: "blank" }], ["init-git", { path: join(repo, "src") }]] as const) {
    for (const confirm of [undefined, "true", 1]) {
      const r = await post(`/api/projects/${action}`, { ...data, confirm });
      assert.equal(r.status, action === "init-git" ? r.status : 409, `${action} ${confirm}`);
      if (r.status === 409) assert.deepEqual(Object.keys(r.json.confirm).slice(0, 3).sort(), ["action", "command", "target"]);
    }
  }
  assert.equal((await post("/api/projects/fix", { name: "repo", fix: "nope" })).status, 400);
  assert.equal((await post("/api/projects/unlink", { name: "repo" })).status, 200);
  assert.deepEqual((await get("/api/projects")).json, []);
}));

test("GET /api/state?fast=1 returns configured models without probing servers", () => withDir((tmp) =>
  withLlm({ models: [{ id: "m-live" }] }, (llm) =>
    withUi(tmp, { config: rawConfig(llm.baseUrl) }, async ({ get }) => {
      const modelHits = () => llm.requests.filter((r) => r.path.endsWith("/models")).length;
      const fast = (await get("/api/state?fast=1")).json;
      assert.equal(modelHits(), 0, "fast startup state never waits on /models");
      assert.equal(fast.configured, true);
      assert.ok(fast.models.length > 0, "fast startup returns configured profile models");
      const full = (await get("/api/state")).json;
      assert.equal(modelHits(), 1, "full state probes /models");
      assert.ok(full.models.some((m: any) => m.model === "m-live"));
    }))));
