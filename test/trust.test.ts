// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../src/fsx.ts";
import type { Json } from "../src/parse.ts";
import { Notepad, NotepadDesk } from "../src/taskmaster.ts";
import { TrustList } from "../src/trust.ts";
import { RequestFilter, writtenAs } from "../src/ui/requests.ts";
// @ts-expect-error a module of the page, in plain JavaScript
import { merge, movedLine } from "../src/ui/public/js/merge.js";
import { type ChatBody, type FakeLlm, type Reply, textOf, withLlm } from "./support/fake-llm.ts";
import { parallelTest as test, withDir } from "./support/helpers.ts";
import { type Ui, rawConfig, streamed, withUi } from "./support/ui.ts";

const PAGE = "# Today\n- [ ] Call the bakery\n- Private goal: 7 orders";
const MODEL = { profile: "default", model: "test-model" };
const TICK = "Done.\n<page-change><old>- [ ] Call the bakery</old><new>- [x] Call the bakery</new></page-change>";
const pageOf = (home: string): string => new Notepad(home).text();
const profile = (baseUrl: string, name = "p"): any => ({ name, baseUrl });

test("trust is for what the user ticked, where it was then", () => withDir((home) => {
  const list = new TrustList(home);
  const local = profile("http://127.0.0.1:1/v1");
  assert.equal(list.has(local, "a"), false, "nobody at first");
  list.set(local, "a", true, false);
  assert.deepEqual([list.has(local, "a"), list.has(local, "b")], [true, false]);
  list.set(local, null, true, false);
  assert.deepEqual([list.has(local, "b"), list.has(local, "big:cloud")], [true, false], "all of a provider, but not what it passes on to a cloud");
  assert.equal(list.has(profile("https://models.example.com/v1"), "a"), false, "the same name, but it moved online");
  assert.throws(() => list.set(profile("https://models.example.com/v1", "far"), null, true, false), /leave this computer/);
  list.set(profile("https://models.example.com/v1", "far"), null, true, true);
  assert.equal(list.has(profile("https://models.example.com/v1", "far"), "x"), true);
  list.set(local, null, false, false);
  assert.deepEqual([list.has(local, "a"), list.list(new Map([["p", local]]))], [false, []]);
  fs.writeFileSync(join(home, "taskmaster/trusted.json"), "[{\"profile\":\"p\"");
  assert.equal(list.has(local, "a"), false, "a broken file trusts nobody");
}));

test("a change that was accepted by itself can be undone, and what was written since stays", () => withDir((home) => {
  const pad = new Notepad(home);
  pad.save(PAGE, pad.version());
  const desk = new NotepadDesk(home);
  const make = (ask: Json): string => {
    const id = desk.ask(ask);
    pad.accept(id);
    return id;
  };
  const ticked = make({ action: "change", old: "- [ ] Call the bakery", text: "- [x] Call the bakery", from: "M" });
  const gone = make({ action: "remove", old: "- Private goal: 7 orders", from: "M" });
  const added = make({ action: "add", text: "New", under: "Today", from: "M" });
  assert.equal(pad.text(), "# Today\n- [x] Call the bakery\n- [ ] New");
  assert.deepEqual([pad.waiting(), desk.outcome(ticked), pad.changes().map((c) => c.id)], [[], "approved", [ticked, gone, added]]);
  pad.save(`Mine\n${pad.text()}`, pad.version());
  pad.undo(ticked);
  assert.equal(pad.text(), "Mine\n# Today\n- [ ] Call the bakery\n- [ ] New", "found again further down");
  pad.undo(added);
  pad.undo(gone);
  assert.equal(pad.text(), "Mine\n# Today\n- Private goal: 7 orders\n- [ ] Call the bakery", "its line comes back");
  assert.throws(() => pad.undo(gone), /no such change/);
  const again = make({ action: "add", text: "One more", from: "M" });
  pad.save(pad.text().replace("One more", "One other"), pad.version());
  assert.throws(() => pad.undo(again), /changed again since/);
  pad.putAway([again]);
  assert.deepEqual(pad.changes(), []);
}));

test("done ticks off the one open task with those words, and removing the words of a task removes its line", () => withDir((home) => {
  const pad = new Notepad(home);
  pad.save("- [ ] Call Ann\n- [ ] Call Ann again\n- [x] Call Bob\n  - [ ] Bake", pad.version());
  const done = (old: string): void => pad.accept(new NotepadDesk(home).ask({ action: "done", old, from: "M" }));
  done("- [ ] bake");
  done("again");
  assert.equal(pad.text(), "- [ ] Call Ann\n- [x] Call Ann again\n- [x] Call Bob\n  - [x] Bake");
  assert.throws(() => done("Bob"), /no open task/);
  assert.throws(() => done(""), /no open task/);
  pad.accept(new NotepadDesk(home).ask({ action: "remove", old: "Call Bob", from: "M" }));
  assert.equal(pad.text(), "- [ ] Call Ann\n- [x] Call Ann again\n  - [x] Bake");
}));

test("what the user types and what a model changes go together, unless it is the same line", () => {
  const base = "a\nb\nc";
  assert.equal(merge(base, "a!\nb\nc", "a\nb\nc\nd"), "a!\nb\nc\nd");
  assert.equal(merge(base, "a\nb\nc\nmine", "a\nx\nc"), "a\nx\nc\nmine");
  assert.equal(merge(base, "a\nb\nc\nmine", "a\nb\nc\ntheirs"), "a\nb\nc\ntheirs\nmine");
  assert.equal(merge(base, "a\nB\nc", "a\nbb\nc"), null);
  assert.equal(merge(base, base, "x"), "x");
  assert.equal(merge("", "mine", ""), "mine");
  assert.deepEqual([movedLine(base, "new\na\nb\nc", 1), movedLine(base, "a\nb\nc\nd", 1), movedLine(base, "a\nc", 2)], [2, 1, 1]);
});

test("reading and changing the page is taken out of the text, also in pieces, next to the other requests", () => {
  const read = (page: "only" | "too" | null, text: string): [string, string[]] => {
    const f = new RequestFilter({ page });
    let out = "";
    for (const c of text) out += f.feed(c);
    return [out + f.flush(), f.found.map((r) => r.kind)];
  };
  assert.deepEqual(read("too", 'A <page-read/>B <skill>x</skill>C <page-add>t</page-add>D <ask model="m">q</ask>'), ["A B C D ", ["page-read", "skill", "page", "ask"]]);
  assert.deepEqual(read("only", "A <page-read/> <skill>x</skill>"), ["A <page-read/> <skill>x</skill>", []]);
  assert.deepEqual(read(null, "A <page-read/> <page-add>t</page-add>"), ["A <page-read/> <page-add>t</page-add>", []]);
  assert.deepEqual(read("too", "A <page-remove>x</page-add> B"), ["A  B", ["page"]], "the wrong closing tag");
  assert.deepEqual(read("too", 'A <page-add under="H">- [ ] x'), ["A ", ["page"]], "never closed");
  const written = 'x<page-read/><page-add under="H">t</page-add><page-change why="w"><old>a</old><new>b</new></page-change><page-done>d</page-done>';
  const all = new RequestFilter({ page: "too" });
  assert.equal(all.feed(written) + all.found.map(writtenAs).join(""), written);
  const cut = new RequestFilter({ page: "too" });
  assert.equal(cut.feed("A <page-add>- [ ] half a li") + cut.flush(true), "A <page-add>- [ ] half a li");
  assert.deepEqual(cut.found, [], "a reply that was cut off changes nothing");
  assert.deepEqual(read("too", "```\n<page-read/>\n```"), ["```\n<page-read/>\n```", []]);
});

type Room = Ui & { llm: FakeLlm; chats(): ChatBody[]; trust(over?: Json): Promise<number>; say(text: string, model?: Json): Promise<any> };
const isChat = (b: ChatBody): boolean => /TASK/.test(JSON.stringify(b.messages));
const withRoom = (o: { chat: (b: ChatBody, n: number) => Reply; profile?: Json; more?: (llm: FakeLlm) => Json; top?: Json; models?: unknown[] }, body: (r: Room) => Promise<void>) => () => withDir((tmp) => {
  let n = -1;
  return withLlm({ models: o.models ?? [{ id: "test-model" }], chat: (b) => (isChat(b) ? o.chat(b, n += 1) : streamed([{ content: "OK" }])) }, (llm) => {
    const config: any = rawConfig(llm.baseUrl, o.profile, o.top);
    Object.assign(config.profiles, o.more?.(llm) ?? {});
    return withUi(tmp, { config }, async (ui) => {
      const pad = new Notepad(ui.home);
      pad.save(PAGE, pad.version());
      await body({ ...ui, llm, chats: () => llm.requests.filter((r) => r.path.endsWith("/chat/completions") && isChat(r.body)).map((r) => r.body),
        trust: async (over = {}) => (await ui.post("/api/taskmaster/trust", { ...MODEL, on: true, ...over })).status,
        say: async (text, model = MODEL) => {
          const { id } = (await ui.post("/api/chats", { model })).json;
          const sent = await ui.post(`/api/chats/${id}/send`, { text });
          await ui.events(`/api/streams/${sent.json.stream}`);
          return (await ui.get(`/api/chats/${id}`)).json;
        } });
    });
  });
});
const readThenTick = (_: ChatBody, n: number): Reply => streamed([{ content: ["Let me look.\n<page-read/>", TICK, ""][n] ?? "" }]);

test("without the user's tick, an ordinary chat has nothing of the page and cannot change it", withRoom({ chat: readThenTick }, async ({ say, chats, home, get }) => {
  await say("TASK: I called the bakery");
  assert.equal(chats().length, 1);
  assert.doesNotMatch(JSON.stringify(chats()), /Taskmaster|Private goal/);
  assert.equal(pageOf(home), PAGE);
  assert.deepEqual((await get("/api/taskmaster")).json.waiting, []);
}));

test("a trusted model reads the page when it needs it, changes it, and the user undoes that", withRoom({ chat: readThenTick }, async ({ say, chats, home, get, post, trust }) => {
  assert.equal(await trust(), 200);
  const chat = await say("TASK: I called the bakery");
  assert.doesNotMatch(textOf(chats()[0]!.messages[0]), /Private goal/, "not sent before it asks");
  assert.match(JSON.stringify(chats()[1]), /Private goal/);
  assert.match(pageOf(home), /- \[x\] Call the bakery/);
  assert.deepEqual(chat.messages.at(-1).read.map((s: any) => s.tool), ["page-read", "page-changed"]);
  const { changes, waiting } = (await get("/api/taskmaster")).json;
  assert.deepEqual([changes.length, changes[0].from, waiting], [1, "test-model", []]);
  assert.equal((await post(`/api/taskmaster/${changes[0].id}/undo`)).status, 200);
  assert.equal(pageOf(home), PAGE);
  assert.equal(await trust({ on: false }), 200);
  await say("TASK: again");
  assert.equal(pageOf(home), PAGE, "the tick was taken away");
}));

test("a change made without looking at the page is not taken; the model sees the page and sends it again", withRoom({
  chat: (_, n) => streamed([{ content: [`I ticked it off.\n${TICK}`, TICK, ""][n] ?? "" }]),
}, async ({ say, chats, home, trust }) => {
  await trust();
  const chat = await say("TASK: I called the bakery");
  assert.match(textOf(chats()[1]!.messages.at(-1)), /Private goal[^]*NOT changed yet/);
  assert.match(pageOf(home), /- \[x\] Call the bakery/);
  const last = chat.messages.at(-1);
  assert.deepEqual(last.read.map((s: any) => s.tool), ["page-read", "page-changed"]);
  assert.equal(last.content.trim(), "Done.", "what it said before that was not true");
}));

const call = (name: string, args: Json): Reply => streamed([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }], "tool_calls");
test("a model that calls tools gets the page as tools, and may not pass it on to a model the user did not trust", withRoom({
  profile: { toolCalls: "native" }, top: { helpers: ["other"] }, more: (llm) => ({ other: { ...(rawConfig(llm.baseUrl) as any).profiles.default, model: "test-model" } }),
  chat: (_, n) => [call("read_taskmaster", {}), call("ask_model", { model: "other", question: "TASK Private goal?" }), call("ask_page_change", { action: "add", text: "Bread", old: "", under: "Today", why: "" }), streamed([{ content: "Added." }])][n]!,
}, async ({ say, chats, home, trust }) => {
  await trust();
  await say("TASK: look");
  assert.equal(chats().length, 4, "the other model was not asked");
  assert.match(JSON.stringify(chats()[2]!.messages), /did not trust/);
  assert.match(pageOf(home), /- \[ \] Bread/);
}));

test("a message from a paired phone gets nothing of the page, trusted or not", withRoom({ chat: readThenTick }, async ({ trust, post, app, chats, home }) => {
  await trust();
  const { id } = (await post("/api/chats", { model: MODEL })).json;
  const { stream } = (await post(`/api/chats/${id}/send`, { text: "TASK: what is on my list?" })).json;
  const reply = await app.call({ method: "GET", path: `/api/streams/${stream}`, query: {}, headers: {}, body: "", remote: true });
  await reply.stream?.({ closed: false, event: () => {} });
  assert.equal(chats().length, 1);
  assert.doesNotMatch(JSON.stringify(chats()), /Taskmaster|Private goal/);
  assert.equal(pageOf(home), PAGE);
}));

test("an online model is trusted only after the user was told, and an unknown one never", withRoom({ chat: readThenTick, more: () => ({ far: { ...(rawConfig("https://models.example.com/v1") as any).profiles.default } }) }, async ({ trust, get, bare }) => {
  assert.equal(await trust({ profile: "far", model: null }), 400);
  assert.equal(await trust({ profile: "far", model: null, online: true }), 200);
  assert.equal(await trust({ profile: "nobody" }), 400);
  assert.equal(await trust({ model: "auto" }), 400);
  assert.equal((await bare("/api/taskmaster/trust", { ...MODEL, on: true })).status, 403);
  assert.deepEqual((await get("/api/taskmaster")).json.trusted, [{ profile: "far", model: null }]);
}));

test("a trusted model's reminder changes the page by itself; another session's request still waits", withRoom({ chat: (_, n) => streamed([{ content: n === 0 ? TICK : "" }]) }, async ({ trust, post, get, home, chats }) => {
  await trust();
  new NotepadDesk(home).ask({ action: "add", text: "From outside", from: "Reminder: Daily" });
  const r = (await post("/api/reminders", { title: "Daily", days: [1], time: "09:00", text: "TASK: tick what is done", model: MODEL })).json;
  assert.equal((await post(`/api/reminders/${r.id}/run`)).status, 200);
  for (let i = 0; i < 300 && (await get("/api/reminders")).json[0].writing; i += 1) await new Promise((w) => setTimeout(w, 20));
  const { text, waiting, changes } = (await get("/api/taskmaster")).json;
  assert.match(text, /- \[x\] Call the bakery/);
  assert.deepEqual([waiting.length, waiting[0].text, changes[0].from], [1, "- [ ] From outside", "Reminder: Daily"]);
  assert.match(textOf(chats()[0]!.messages[0]), /the user trusts you/);
  assert.doesNotMatch(text, /From outside/);
}));
