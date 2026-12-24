// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { ModelUnavailableError, ParseError } from "../../src/errors.ts";
import type { Env } from "../../src/exec.ts";
import { Gateway, promptOf } from "../../src/model/gateway.ts";
import { Assistants, readAssistants, toolOf } from "../../src/providers/assistants.ts";
import { type FakeTools, fakeTools } from "../support/fake-tools.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";

const withTools = (body: (a: Assistants, tools: FakeTools) => Promise<void>) => () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  await body(new Assistants({ env: { ...process.env, VBH_TEST_SECRET: "hidden" } as Env, dir, file: tools.file }), tools);
});

test("the real assistants.json is read, and says how to sign in to each tool", () => {
  for (const a of readAssistants().values()) {
    assert.match(a.site, /^https:\/\//);
    assert.ok(a.signIn.startsWith(a.command) && a.models[0]?.id === "default", a.id);
    assert.ok(a.limits !== null || a.noLimits !== null, `${a.id} says why it has no limits`);
  }
  assert.deepEqual([toolOf("tool:one"), toolOf("http://127.0.0.1/v1"), toolOf("tool:../x")], ["one", null, null]);
});

test("what is installed and signed in, without the account's name", withTools(async (a) => {
  const states = await a.states();
  assert.deepEqual(states.map((s) => [s.id, s.installed, s.signedIn, s.takesMcp]), [["one", true, true, true], ["two", true, false, false], ["gone", false, null, true]]);
  assert.doesNotMatch(JSON.stringify(states), /someone@/);
}));

test("an answer is passed on as it is written, with what was read and the new limits", withTools(async (a, tools) => {
  const [text, thinking, read]: string[][] = [[], [], []];
  const all = await a.ask({ id: "one", model: "big", prompt: "first\nhello", timeoutSec: 30, onText: (t) => text!.push(t), onThinking: (t) => thinking!.push(t), onRead: (t, at) => read!.push(`${t} ${at}`) });
  assert.equal(all, "You said: hello ünï");
  assert.deepEqual([text!.join(""), thinking, read], [all, ["hmm"], ["Read src/a.ts"]]);
  assert.deepEqual(a.known("one")?.windows, [{ minutes: 300, used: 42, resets: 1_900_000_000_000 }]);
  const [asked] = tools.asked();
  assert.deepEqual(asked!.args, ["ask", "--model", "big", "--no-read", "-"]);
  assert.equal(asked!.prompt, "first\nhello");
  assert.deepEqual([asked!.files, asked!.secret], [[], null], "it works in an empty folder and gets no other variables");
}));

test("limits are read without asking a model, as text or as requests", withTools(async (a, tools) => {
  assert.deepEqual((await a.limits("one"))?.windows, [{ minutes: 300, used: 21, resets: "3pm" }, { minutes: 10080, used: 35, resets: "Friday" }]);
  assert.deepEqual((await a.limits("two"))?.windows, [{ minutes: 300, used: 64, resets: 1_900_000_000_000 }, { minutes: 10080, used: 92, resets: null }]);
  assert.equal(await a.limits("gone"), null);
  assert.deepEqual(tools.asked(), []);
}));

test("a tool that fails says why", withTools(async (a) => {
  const ask = (prompt: string, over = {}) => a.ask({ id: "one", model: "default", prompt, timeoutSec: 30, ...over });
  await assert.rejects(ask("LIMIT"), (e) => e instanceof ModelUnavailableError && /One could not answer: You have hit your 5-hour limit/.test(e.message));
  await assert.rejects(ask("SILENT"), /empty answer/);
  await assert.rejects(ask("CRASH"), /boom/);
  await assert.rejects(ask("SLOW", { timeoutSec: 1 }), /no answer in 1 s/);
  await assert.rejects(ask("x", { id: "gone" }), /not installed/);
  await assert.rejects(ask("x", { model: "--dangerous" }), ParseError);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  assert.equal(await ask("SLOW", { signal: stop.signal }), "");
}));

test("the gateway answers for an assistant in the shape of a model server", withTools(async (a) => {
  const gateway = new Gateway({ get: () => Promise.reject(new Error("real get")), post: () => Promise.reject(new Error("real post")) }, a);
  assert.deepEqual((await gateway.get("tool:one/models")).json, { data: [{ id: "default" }, { id: "big" }] });
  const chat = (content: string) => gateway.post("tool:one/chat/completions", { model: "default", messages: [{ role: "system", content: "Be brief." }, { role: "user", content }] });
  assert.equal((await chat("hi")).status, 200);
  const failed = await chat("LIMIT");
  assert.deepEqual([failed.status, failed.retryAfter], [502, null]);
  await assert.rejects(gateway.get("http://127.0.0.1/v1/models"), /real get/);
  await assert.rejects(gateway.get("tool:gone/models"), ModelUnavailableError);
}));

test("a conversation becomes one text", () => {
  const text = promptOf([{ role: "system", content: "S" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: [{ type: "text", text: "c" }] }]);
  assert.match(text, /^S\n\n.*\n\n## User\na\n\n## Assistant\nb\n\n## User\nc$/s);
});
