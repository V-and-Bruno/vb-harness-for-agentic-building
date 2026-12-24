// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { dirname, join } from "../../src/fsx.ts";
import { type Assistant, readAssistants } from "../../src/providers/assistants.ts";
import { App } from "../../src/ui/app.ts";
import { Chats } from "../../src/ui/chats.ts";
import { chatFrom, chatFromSession, chatsFromActivity, exporterOf, importSessions } from "../../src/ui/import.ts";
import { withDir } from "../support/helpers.ts";

const said = (c: { messages: { role: string; content: string }[] } | null): string[] => c?.messages.map((m) => `${m.role}: ${m.content}`) ?? [];
const all = readAssistants();
const lines = (...entries: object[]): string => entries.map((e) => JSON.stringify(e)).join("\n");

const node = (id: string, parent: string | null, children: string[], role: string | null, content: object = {}, more: object = {}): [string, object] =>
  [id, { id, parent, children, message: role === null ? null : { author: { role }, content, ...more } }];
const tree = { id: "t-1", title: "Bread", create_time: 1_760_000_000.5, update_time: 1_760_000_900, current_node: "e", mapping: Object.fromEntries([
  node("a", null, ["b"], null), node("b", "a", ["c", "x"], "user", { content_type: "multimodal_text", parts: [{ content_type: "image_asset_pointer" }, "What bread is this?"] }, { create_time: 1_760_000_000 }),
  node("x", "b", [], "assistant", { parts: ["An answer that was replaced"] }),
  node("c", "b", ["d"], "assistant", { content_type: "code", text: "search()" }, { recipient: "web" }), node("d", "c", ["e"], "tool", { parts: ["results"] }),
  node("e", "d", [], "assistant", { content_type: "text", parts: ["Rye.\ue200cite\ue202turn0\ue201"] }, { recipient: "all" }),
]) };

test("a chat stored as a tree: only the branch that was shown, without tools", () => {
  const c = chatFrom(tree);
  assert.deepEqual(said(c), ["user: [Picture]\n\nWhat bread is this?", "assistant: Rye."]);
  assert.deepEqual([c?.key, c?.title, c?.created, c?.updated], ["t-1", "Bread", "2025-10-09T08:53:20Z", "2025-10-09T09:08:20Z"]);
  assert.deepEqual(said(chatFrom({ ...tree, current_node: undefined })), said(c), "a file without a last message");
  const loop = { ...tree, current_node: "p", mapping: Object.fromEntries([node("p", "q", ["q"], "user", { parts: ["hi"] }), node("q", "p", ["p"], "assistant", { parts: ["yo"] })]) };
  assert.equal(chatFrom(loop)?.messages.length, 2, "a circle ends");
});

test("chats stored as lists, and what is none", () => {
  const list = { uuid: "u-1", name: "", created_at: "2026-02-03T04:05:06.789Z", updated_at: "2026-02-03T05:00:00Z", chat_messages: [
    { sender: "human", text: "Hello", content: [{ type: "text", text: "Hello there" }], created_at: "2026-02-03T04:05:06Z" },
    { sender: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Hi." }, { type: "tool_use", name: "x" }] }] };
  assert.deepEqual([said(chatFrom(list)), chatFrom(list)?.title], [["user: Hello there", "assistant: Hi."], "Hello there"]);
  assert.deepEqual(said(chatFrom({ id: "w", chat: { messages: [{ role: "user", content: "A", timestamp: 1_760_000_000 }, { role: "system", content: "S" }] } })), ["user: A"]);
  for (const none of [null, 3, "x", [], {}, { mapping: {} }, { mapping: { a: null }, current_node: "a" }, { chat_messages: "no" }, { messages: [{ role: "assistant", content: "only me" }], created_at: "2026-01-01" }, { messages: [{ role: "user", content: "no date" }] }]) assert.equal(chatFrom(none), null);
});

test("single questions become chats by time, in any language", () => {
  const item = (time: string, title: string, html: string): object => ({ header: "App", title, time, safeHtmlItem: [{ html }] });
  const got = chatsFromActivity([item("2026-03-01T12:00:00Z", "Eingabe: Later", "<p>L</p>"), item("2026-03-01T10:00:00Z", "Eingabe: Fix this: now", "<p>One &amp; <b>two</b></p><ul><li>a</li></ul>"),
    item("2026-03-01T10:10:00Z", "Eingabe: And that", "ok&#33;"), { title: "Used an app", time: "2026-03-01T10:11:00Z" }]);
  assert.deepEqual(got.map(said), [["user: Fix this: now", "assistant: One & **two**\n\n- a", "user: And that", "assistant: ok!"], ["user: Later", "assistant: L"]]);
  assert.deepEqual([1, 2, 3].map((n) => said(chatsFromActivity([item(`2026-03-0${n}T10:00:00Z`, `Prompted Ask ${n}`, "x"), item("2026-04-01T10:00:00Z", "Prompted Ask 9", "x")])[0]!)[0]), ["user: Ask 1", "user: Ask 2", "user: Ask 3"]);
});

test("the app of an export is told by a field of its own", () => {
  assert.notEqual(exporterOf(tree, all.values()), exporterOf({ chat_messages: [] }, all.values()));
  assert.equal(exporterOf({ messages: [] }, all.values()), null);
});

const rule = (has: (a: Assistant) => boolean): NonNullable<Assistant["sessions"]> => [...all.values()].find((a) => a.sessions !== null && has(a))!.sessions!;

test("sessions: what was said, in one piece, without what the tool added", () => withDir(async (tmp) => {
  const file = join(tmp, "s.jsonl");
  const line = (type: string, content: unknown, more: object = {}): object => ({ type, timestamp: "2026-05-01T10:00:00.123Z", message: { role: type, content }, ...more });
  fs.writeFileSync(file, `${lines(line("user", "internal", { isMeta: true }), line("user", "<system-note>secret</system-note><my-context id=\"1\">page</my-context><some_paste id=\"1\">Fix the</some_paste> <div> bug"), line("assistant", [{ type: "thinking", thinking: "x" }]),
    line("assistant", [{ type: "text", text: "Looking." }]), line("user", [{ type: "tool_result", content: "output" }]), line("assistant", [{ type: "text", text: "Fixed." }]),
    line("user", "side", { isSidechain: true }), line("user", "[Request interrupted by user]"), { type: "custom-title", customTitle: "The bug" }, { type: "other", message: { role: "user", content: "no" } })}\n{"type":"user","mess`);
  const c = await chatFromSession(file, rule((a) => a.sessions!.titles.length > 0));
  assert.deepEqual([c?.title, said(c)], ["The bug", ["user: Fix the <div> bug", "assistant: Looking.\n\nFixed."]]);

  const payload = (role: string, type: string, text: string): object => ({ type: "response_item", timestamp: "2026-05-01T10:00:00Z", payload: { type: "message", role, content: [{ type, text }] } });
  fs.writeFileSync(file, lines(payload("developer", "input_text", "rules"), payload("user", "input_text", "# AGENTS.md instructions for x"), payload("user", "input_text", "<environment_context>\n</environment_context>"), payload("user", "input_text", "Go"), payload("assistant", "output_text", "Done")));
  assert.deepEqual(said(await chatFromSession(file, rule((a) => a.sessions!.titles.length === 0))), ["user: Go", "assistant: Done"]);
}));

test("importing again adds nothing twice, brings a grown chat up to date, and leaves one the user went on with", () => withDir(async (tmp) => {
  const r = rule((a) => a.sessions!.depth === 2);
  const file = join(tmp, r.dir, "p", "one.jsonl");
  fs.mkdirSync(dirname(file), { recursive: true });
  const write = (...texts: string[]): void => fs.writeFileSync(file, lines(...texts.map((t, i) => ({ type: "user", timestamp: `2026-05-01T10:00:0${i}Z`, message: { role: "user", content: t } }))));
  const chats = new Chats(join(tmp, "chats"));
  const run = async (): Promise<string[]> => {
    const got: string[] = [];
    assert.deepEqual(await importSessions(r, { env: { HOME: tmp }, from: 0, budgetMs: 1000, add: (c) => got.push(chats.addImported("App", c)) }), { next: null, total: 1 });
    return got;
  };
  write("a");
  assert.deepEqual([await run(), await run()], [["added"], ["known"]]);
  const { id } = chats.list()[0]!;
  assert.deepEqual([chats.list().length, chats.list()[0]?.updated, chats.get(id).messages.map((m) => m.role)], [1, "2026-05-01T10:00:00Z", ["note", "user"]], "it keeps its place in time");
  write("a", "b");
  chats.rename(id, "Mine");
  assert.deepEqual(await run(), ["known"], "a renamed chat has been used here");
  chats.delete(id);
  write("a");
  await run();
  write("a", "b");
  assert.deepEqual([await run(), chats.get(id).messages.length], [["updated"], 3]);
  chats.append(id, { role: "user", content: "here" });
  write("a", "b", "c");
  assert.deepEqual([await run(), chats.get(id).messages.length], [["known"], 4]);
}));

test("the app imports sessions and export files, and says how many", () => withDir(async (tmp) => {
  const r = rule((a) => a.sessions!.depth === 2);
  const file = join(tmp, r.dir, "p", "one.jsonl");
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, lines({ type: "user", timestamp: "2026-05-01T10:00:00Z", message: { role: "user", content: "a" } }));
  const post = async (path: string, body: object): Promise<any> => JSON.parse(String((await app.call({ method: "POST", path, query: {}, headers: {}, body: JSON.stringify(body) })).body));
  const app = new App({ configPath: join(tmp, "config.json"), token: "t", env: { HOME: tmp }, pipelineFor: () => assert.fail("no build") });
  const { sessions, exports } = JSON.parse(String((await app.call({ method: "GET", path: "/api/import", query: {}, headers: {}, body: "" })).body));
  assert.deepEqual([sessions.map((s: any) => s.count), exports.length], [[1], 3]);
  const { id } = sessions[0];
  assert.deepEqual(await post("/api/import/sessions", { id }), { added: 1, updated: 0, known: 0, next: null, total: 1 });
  assert.deepEqual(await post("/api/import/chats", { items: [tree, {}, null] }), { added: 1, updated: 0, known: 0 });
  assert.match((await post("/api/import/chats", { items: "no" })).error, /items/);
  assert.match((await post("/api/import/sessions", { id: "nope" })).error, /nope/);
  await app.close();
}));
