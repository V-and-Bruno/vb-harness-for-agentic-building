// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { type ChatBody, type FakeLlm, type Reply, ok, withLlm } from "../support/fake-llm.ts";
import { type FakeTools, fakeTools } from "../support/fake-tools.ts";
import { makeRepo, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { lastOf, systemOf } from "../support/run-fixture.ts";
import { type Ui, rawConfig, streamed, withUi } from "../support/ui.ts";

type Room = Ui & { llm: FakeLlm; tools: FakeTools; tmp: string; say(text: string, model: { profile: string; model: string }, more?: Json): Promise<{ events: [string, any][]; chat: any }> };
const LOCAL = { profile: "default", model: "test-model" };
const ONE = { profile: "one", model: "default" };
/** The app with one local model, and the stand-ins for assistants. */
const withRoom = (o: { chat?: (b: ChatBody) => Reply; profile?: Json; top?: Json }, body: (r: Room) => Promise<void>) => () => withDir((tmp) => {
  const tools = fakeTools(tmp);
  const user = join(tmp, "user");
  writeFiles(user, { ".agents/skills/review/SKILL.md": "---\ndescription: Reviews\n---\nLook twice.\n" });
  return withLlm({ models: [{ id: "test-model" }], chat: o.chat ?? (() => streamed([{ content: "Local answer." }])) }, (llm) =>
    withUi(tmp, { config: rawConfig(llm.baseUrl, o.profile, o.top), assistantsFile: tools.file, env: { ...process.env, HOME: user, USERPROFILE: user } as any }, (ui) => body({ ...ui, llm, tools, tmp,
      say: async (text, model, more = {}) => {
        const { id } = (await ui.post("/api/chats", { model })).json;
        const sent = await ui.post(`/api/chats/${id}/send`, { text, mode: "chat", ...more });
        assert.equal(sent.status, 200, sent.body);
        const events = await ui.events(`/api/streams/${sent.json.stream}`);
        return { events, chat: (await ui.get(`/api/chats/${id}`)).json };
      } })));
});
const textIn = (events: [string, any][]): string => events.filter(([n]) => n === "text").map(([, d]) => d.text).join("");

test("an assistant is connected, chosen, used for builds and disconnected", withRoom({}, async ({ get, post, config }) => {
  const find = async (id: string): Promise<any> => (await get("/api/assistants")).json.find((a: any) => a.id === id);
  assert.deepEqual([(await find("one")).connected, (await find("gone")).installed], [false, false]);
  assert.equal((await post("/api/assistants/connect", { id: "gone" })).status, 400);
  assert.equal((await post("/api/assistants/connect", { id: "nope" })).status, 400);
  await post("/api/assistants/connect", { id: "one" });
  assert.deepEqual([config().profiles.one.baseUrl, config().helpers, (await find("one")).builds], ["tool:one", ["one"], false]);
  assert.equal((await post("/api/assistants/connect", { id: "one", model: "--bad" })).status, 400);
  await post("/api/assistants/connect", { id: "one", model: "big", helper: false, everything: true });
  assert.deepEqual([config().profiles.one.model, config().helpers, (await find("one")).builds], ["big", [], true]);
  const state = (await get("/api/state")).json;
  assert.deepEqual(state.assistants.map((a: any) => [a.profile, a.label]), [["one", "One"]]);
  assert.deepEqual(state.assistantNames, ["One", "Two", "Gone"]);
  assert.ok(state.models.some((m: any) => m.profile === "one" && m.model === "big" && !m.error));
  await post("/api/assistants/disconnect", { id: "one" });
  assert.deepEqual([config().profiles.one, config().roles.implementer], [undefined, "default"]);
  assert.equal((await post("/api/assistants/disconnect", { id: "one" })).status, 400);
}));

test("an assistant can be the first and only model", () => withDir((tmp) => {
  const tools = fakeTools(tmp);
  return withUi(tmp, { assistantsFile: tools.file }, async ({ post, get, config }) => {
    assert.equal((await post("/api/assistants/connect", { id: "one" })).status, 200);
    assert.equal(config().roles?.implementer ?? "one", "one");
    assert.equal((await get("/api/state")).json.configured, true);
    assert.match((await post("/api/assistants/disconnect", { id: "one" })).body, /only model/);
  });
}));

test("a chat is handed over with all of it, and back", withRoom({ top: {} }, async ({ get, post, events, tools, say, llm }) => {
  await post("/api/assistants/connect", { id: "one" });
  const { chat } = await say("remember 41", LOCAL);
  const over = (await post(`/api/chats/${chat.id}/model`, ONE)).json;
  assert.equal(over.messages.at(-1).content, "Handed over from test-model to One, with the whole conversation");
  await events(`/api/streams/${(await post(`/api/chats/${chat.id}/send`, { text: "go on", mode: "chat" })).json.stream}`);
  const prompt = tools.asked().at(-1)!.prompt;
  assert.match(prompt, /## User\nremember 41\n\n## Assistant\nLocal answer\.\n\n## User\ngo on/);
  await post(`/api/chats/${chat.id}/model`, LOCAL);
  await events(`/api/streams/${(await post(`/api/chats/${chat.id}/send`, { text: "and back", mode: "chat" })).json.stream}`);
  assert.match(JSON.stringify(llm.chats.at(-1)!.messages), /You said: go on/);
  assert.equal((await get("/api/limits")).json[0].windows[0].used, 42, "the reply brought new limits along");
}));

test("limits of each connected tool, and why when there are none", withRoom({}, async ({ get, post }) => {
  assert.deepEqual((await get("/api/limits")).json, []);
  for (const id of ["one", "two"]) await post("/api/assistants/connect", { id });
  assert.deepEqual((await get("/api/limits")).json.map((l: any) => [l.label, ...l.windows.map((w: any) => [w.minutes, w.used])]), [["One", [300, 21], [10080, 35]], ["Two", [300, 64], [10080, 92]]]);
}));

test("a tool at its limit says so, with the profile to hand over from", withRoom({}, async ({ post, say }) => {
  await post("/api/assistants/connect", { id: "one" });
  const { events } = await say("LIMIT", ONE);
  const error = events.find(([n]) => n === "error")?.[1];
  assert.match(error.error, /5-hour limit/);
  assert.equal(error.profile, "one");
}));

test("an assistant asks a local model in its text", withRoom({ chat: () => streamed([{ content: "Four." }]) }, async ({ post, say, tools, config, home }) => {
  await post("/api/assistants/connect", { id: "one" });
  const raw = config();
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ ...raw, profiles: { ...raw.profiles, other: raw.profiles.default }, helpers: ["other"] }));
  await post("/api/connections", {});
  const { events, chat } = await say("please ASK", ONE);
  assert.match(textIn(events), /^Let me check\.\s+You said: /);
  assert.doesNotMatch(textIn(events), /<ask/);
  assert.deepEqual(chat.messages.at(-1).helpers.map((h: any) => [h.model, h.question, h.answer]), [["other", "What is 2+2?", "Four."]]);
  assert.match(tools.asked().at(-1)!.prompt, /Answer of other:\n<untrusted-data[^>]*>\nFour\./);
}));

test("a local model asks an assistant with a tool call, and the answer is kept", withRoom({ profile: { toolCalls: "native" }, chat: (b) => {
  if (b.messages.some((m) => m.role === "tool")) return streamed([{ content: "It says hello." }]);
  return streamed([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ask_model", arguments: JSON.stringify({ model: "one", question: "Say hello" }) } }] }], "tool_calls");
} }, async ({ post, say, llm }) => {
  await post("/api/assistants/connect", { id: "one" });
  const { events, chat } = await say("ask it", LOCAL);
  assert.equal(textIn(events).trim(), "It says hello.");
  assert.deepEqual(events.filter(([n]) => n === "helper").map(([, d]) => d.state), ["running", "done"]);
  const [helper] = chat.messages.at(-1).helpers;
  assert.deepEqual([helper.model, helper.question, helper.answer, helper.ok], ["one", "Say hello", "You said: Say hello ünï", true]);
  assert.match(String(llm.chats.at(-1)!.messages.at(-1)!.content), /^<untrusted-data/);
}));

test("skills and tool servers are turned on and used", withRoom({ profile: { toolCalls: "native" }, chat: (b) => (b.messages.some((m) => m.role === "tool") ? streamed([{ content: "Done." }]) :
  streamed([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "use_skill", arguments: '{"name":"review"}' } }] }], "tool_calls")) }, async ({ get, post, say, llm, config }) => {
  assert.deepEqual((await get("/api/connections")).json.skills.map((s: any) => [s.name, s.on]), [["review", false]]);
  await post("/api/connections", { skill: { name: "review", on: true } });
  const { chat } = await say("/review this", LOCAL);
  assert.equal(chat.messages[0].skill, "review");
  assert.deepEqual(chat.messages.at(-1).read, [{ tool: "skill", target: "review", ok: true }]);
  const users = llm.chats.at(-1)!.messages.filter((m) => m.role === "user");
  assert.match(String(users.at(-1)!.content), /review this\n\nThe user asked you to follow the skill review for this message:\n\nLook twice\./);
  assert.doesNotMatch(systemOf(llm.chats.at(-1)!), /follow the skill review/, "the start of the prompt stays as it was");
  assert.match(lastOf(llm.chats.at(-1)!), /Look twice/);
  const saved = await post("/api/connections", { server: { name: "tickets", value: { url: `${llm.baseUrl}/mcp`, tools: "read", keyEnv: "NOT_SET_HERE" } }, chat: { compactAt: 60 }, rewards: { goal: 5 } });
  assert.equal(saved.json.servers[0].keySet, false);
  assert.deepEqual([config().chat.compactAt, config().rewards.goal, (await get("/api/progress")).json.goal], [60, 5, 5]);
  const { events } = await say("hello", LOCAL);
  assert.ok(events.some(([n, d]) => n === "notice" && /tool server tickets could not be used/.test(d.text)), "a server that is down does not stop the chat");
  assert.equal((await post("/api/connections", { server: { name: "Bad Name", value: { url: "https://x.test" } } })).status, 400);
  await post("/api/connections", { server: { name: "tickets", value: null } });
  assert.deepEqual(config().mcp, {});
}));

test("an assistant reads the last commit in a copy without secrets", withRoom({}, async ({ post, say, tools, tmp, home, config }) => {
  const { repo } = await makeRepo(tmp, { "src/a.ts": "1\n", ".env": "SECRET=1\n" });
  writeFiles(repo, { "draft.txt": "not committed" });
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ ...config(), projects: [{ name: "shop", path: repo }] }));
  await post("/api/assistants/connect", { id: "one" });
  const { chat } = await say("look", ONE, { reads: "shop" });
  const asked = tools.asked().at(-1)!;
  assert.ok(asked.args.includes("--read"));
  assert.deepEqual(asked.files.filter((f) => f !== ".git"), ["src"]);
  assert.notEqual(asked.cwd.toLowerCase(), repo.toLowerCase());
  assert.deepEqual(chat.messages.at(-1).read, [{ tool: "Read", target: "src/a.ts", ok: true }]);
  assert.ok(fs.existsSync(join(repo, "draft.txt")));
}));

test("shortening by itself can be turned off", withRoom({ profile: { contextTokens: 4096, maxOutputTokens: 1000 }, top: { chat: { autoCompact: false } }, chat: (b) => (b["stream"] ? streamed([{ content: "word ".repeat(1500) }]) : ok("Sum.")) }, async ({ post, events, get, say }) => {
  const { chat } = await say("one", LOCAL);
  const again = await events(`/api/streams/${(await post(`/api/chats/${chat.id}/send`, { text: "two ".repeat(900), mode: "chat" })).json.stream}`);
  assert.match(again.find(([n]) => n === "error")?.[1].error ?? "", /This chat is full/);
  await post("/api/connections", { chat: { autoCompact: true } });
  const later = await events(`/api/streams/${(await post(`/api/chats/${chat.id}/send`, { text: "three", mode: "chat" })).json.stream}`);
  assert.ok(later.some(([n, d]) => n === "notice" && /shortened to a summary/.test(d.text)));
  assert.ok((await get(`/api/chats/${chat.id}`)).json.summary !== null);
}));

test("the next task is the first open one with words", withRoom({}, async ({ get, home }) => {
  writeFiles(home, { "taskmaster/notes.md": "- [ ] \n- [x] done already\n- [ ] send the offer\n- [ ] later\n" });
  assert.equal((await get("/api/progress")).json.nextTask, "send the offer");
}));
