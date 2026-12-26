// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { parseConfig } from "../../src/config.ts";
import { placeOf } from "../../src/model/place.ts";
import type { Json } from "../../src/parse.ts";
import { Suggestions, continuation } from "../../src/ui/suggestions.ts";
import { isChatStream, type ChatBody, type FakeLlm, ok, withLlm } from "../support/fake-llm.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";
import { type Ui, rawConfig, streamed, withUi } from "../support/ui.ts";

const withRoom = (reply: (b: ChatBody) => string, top: Json, body: (ui: Ui & { llm: FakeLlm; guesses: () => ChatBody[] }) => Promise<void>) => () => withDir((tmp) =>
  withLlm({ models: [{ id: "test-model" }], chat: (b) => (isChatStream(b) ? streamed([{ content: reply(b) }]) : ok("OK")) }, (llm) =>
    withUi(tmp, { config: rawConfig(llm.baseUrl, {}, top) }, (ui) => body({ ...ui, llm, guesses: () => llm.chats.filter((b) => /predict the message/.test(JSON.stringify(b.messages[0]))) }))));

test("suggestions are off until the user turns them on", withRoom(() => "Build a website for my bakery", {}, async ({ get, post, guesses }) => {
  assert.equal((await get("/api/state")).json.suggests, false);
  assert.deepEqual((await post("/api/suggest", { text: "Build a web", mode: "build" })).json, { text: "" });
  assert.equal(guesses().length, 0);
  await post("/api/connections", { chat: { suggest: true } });
  assert.equal((await get("/api/state")).json.suggests, true);
  assert.deepEqual((await post("/api/suggest", { text: "Build a web", mode: "build" })).json, { text: "site for my bakery" });
  assert.match(JSON.stringify(guesses()[0]!.messages), /tool that builds software.*Build a web/s);
}));

test("an empty box gets a guess only after a conversation, and what was said is fenced", withRoom((b) => (/predict the message/.test(JSON.stringify(b.messages[0])) ? "How long does it keep?" : "Bake it at 220 degrees."), { chat: { suggest: true } }, async ({ post, events, guesses, bare }) => {
  assert.equal((await post("/api/suggest", { text: "", mode: "chat" })).json.text, "");
  assert.equal(guesses().length, 0);
  const { id } = (await post("/api/chats", {})).json;
  await events(`/api/streams/${(await post(`/api/chats/${id}/send`, { text: "How do I bake bread?", mode: "chat" })).json.stream}`);
  assert.equal((await post("/api/suggest", { text: "", mode: "chat", chat: id })).json.text, "How long does it keep?");
  assert.match(String(guesses()[0]!.messages.at(-1)?.content), /<untrusted-data id="\w+">\nuser: How do I bake bread\?\n\nassistant: Bake it at 220/);
  assert.equal((await bare("/api/suggest", { text: "a" })).status, 403);
}));

test("what is typed never goes to an assistant or to another computer", async () => {
  const profile = (baseUrl: string): Json => ({ baseUrl, model: "m" });
  const setup = (profiles: Json): { asked: string[]; s: Suggestions } => {
    const asked: string[] = [];
    const config = parseConfig({ ...rawConfig("http://127.0.0.1:9/v1", {}, { chat: { suggest: true } }), profiles, roles: Object.fromEntries(["planner", "implementer", "reviewer", "verifier"].map((r) => [r, Object.keys(profiles)[0]])) });
    const s = new Suggestions({ config, probe: { call: async (p) => { asked.push(p.name); return { thinkingControl: "none" } as any; } },
      stream: { call: async ({ profile: p, onPiece }) => { asked.push(p.name); onPiece({ kind: "text", text: "hello there" }); return { finish: "stop", calls: [] }; } } });
    return { asked, s };
  };
  const far = { cloud: profile("https://models.example.com/v1"), home: profile("http://192.168.1.20:8080/v1"), trick: profile("http://localhost.example.com/v1"), tool: { ...profile("tool:one"), model: "default" },
    passedOn: { ...profile("http://127.0.0.1:11434/v1"), model: "big-model:120b-cloud" } };
  const none = setup(far);
  for (const name of Object.keys(far)) assert.equal(await none.s.next("hello", null, { profile: name, model: "" }, false), "", name);
  assert.deepEqual(none.asked, []);
  const some = setup({ ...far, mine: profile("http://127.0.0.1:8080/v1") });
  assert.equal(await some.s.next("hello", null, { profile: "tool", model: "default" }, false), " there");
  assert.deepEqual([...new Set(some.asked)], ["mine"]);
});

test("a guess goes on exactly from what is typed, or there is none", () => {
  const of = continuation;
  assert.deepEqual([of("Make a ", "Make a blue button"), of("make a", "\"Make a blue button.\""), of("Make a bl", "Make a blue button"), of("", "Hi there\nSecond line")], ["blue button", " blue button.", "ue button", "Hi there"]);
  assert.deepEqual([of("Make a", "Sure! Here is one"), of("Make a", "Make a"), of("Make a", "Make a?"), of("Go", ""), of("", "<think>hm</think>Go on")], ["", "", "", "", "Go on"]);
  const long = of("a", `a ${"word ".repeat(60)}`);
  assert.ok(long.length <= 160 && long.endsWith("word"));
});

test("where a model runs", () => {
  const of = (baseUrl: string, model = "m"): string => placeOf({ baseUrl }, model);
  for (const url of ["http://127.0.0.1:8080/v1", "http://localhost:1234/v1", "http://[::1]:8080/v1"]) assert.equal(of(url), "here", url);
  for (const url of ["http://192.168.1.20/v1", "http://10.0.0.3:8080/v1", "http://172.20.0.2/v1", "http://studio.local:1234/v1", "http://studio:1234/v1", "http://[fd00::1]/v1"]) assert.equal(of(url), "network", url);
  for (const url of ["https://models.example.com/v1", "http://8.8.8.8/v1", "http://172.40.0.1/v1", "http://10.example.com/v1", "http://192.168.1.20.example.com/v1", "http://localhost.example.com/v1", "http://[2001:db8::1]/v1", "tool:one"]) assert.equal(of(url), "online", url);
  assert.deepEqual([of("http://localhost:11434/v1", "x:cloud"), of("http://localhost:11434/v1", "x:20b-cloud"), of("http://localhost:11434/v1", "cloudy")], ["online", "online", "here"]);
});
