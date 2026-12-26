// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { Notepad } from "../../src/taskmaster.ts";
import type { App } from "../../src/ui/app.ts";
import { type ChatBody, type FakeLlm, type Reply, textOf, withLlm } from "../support/fake-llm.ts";
import { fakeTools } from "../support/fake-tools.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";
import { type Ui, rawConfig, streamed, withUi } from "../support/ui.ts";

const PAGE = "# Sales\n- [ ] Call the bakery\n- Goal: 7 orders\n";
const LOCAL = { profile: "default", model: "test-model" };
const DAILY = { title: "Daily goal", days: [1, 2, 3, 4, 5], time: "09:00", text: "Write my goal for today.", model: LOCAL };
const monday = (time: string, day = 7): Date => new Date(`2026-12-${String(day).padStart(2, "0")}T${time}:00`);

type Room = Ui & { llm: FakeLlm; tmp: string; at(now: Date): void; add(over?: Json): Promise<any>; all(): Promise<any[]>; settled(): Promise<any[]>; chat(id: string): Promise<any>; asked(): ChatBody[] };
interface Setup { chat?: (b: ChatBody, n: number) => Reply | Promise<Reply>; models?: unknown[]; profile?: Json; more?: (llm: FakeLlm) => Json }

/** What the model was asked for a reminder; the short checks of what a new model can do hold nothing of the user's. */
const isReminder = (b: ChatBody): boolean => textOf(b.messages[0]).startsWith("You write the user's reminder");
const asks = (llm: FakeLlm): ChatBody[] => llm.requests.filter((r) => r.path.endsWith("/chat/completions") && isReminder(r.body)).map((r) => r.body);

/** The app with a page, one local model and a clock the test sets. */
const withRoom = (o: Setup, body: (r: Room) => Promise<void>) => () => withDir((tmp) => {
  const tools = fakeTools(tmp);
  let now = monday("08:00");
  let n = -1;
  const say = o.chat ?? ((): Reply => streamed([{ content: "Goal: 7 orders." }]));
  return withLlm({ models: o.models ?? [{ id: "test-model" }], chat: (b) => (isReminder(b) ? say(b, n += 1) : streamed([{ content: "OK" }])) }, (llm) => {
    const config: any = rawConfig(llm.baseUrl, o.profile);
    Object.assign(config.profiles, o.more?.(llm) ?? {});
    return withUi(tmp, { config, assistantsFile: tools.file, now: () => now }, async (ui) => {
      const pad = new Notepad(ui.home);
      pad.save(PAGE, pad.version());
      const all = async (): Promise<any[]> => (await ui.get("/api/reminders")).json;
      await body({ ...ui, llm, tmp, all, at: (d) => { now = d; }, asked: () => asks(llm),
        add: async (over = {}) => {
          const r = await ui.post("/api/reminders", { ...DAILY, ...over });
          assert.equal(r.status, 200, r.body);
          return r.json;
        },
        settled: () => settled(all),
        chat: async (id) => (await ui.get(`/api/chats/${id}`)).json });
    });
  });
});

async function settled(all: () => Promise<any[]>): Promise<any[]> {
  for (let i = 0; i < 500; i += 1) {
    const list = await all();
    if (!list.some((r) => r.writing)) return list;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("still writing");
}
const roles = (chat: any): string[] => chat.messages.map((m: any) => m.role);
const pageOf = (home: string): string => new Notepad(home).text();

test("when it is due, the model reads the page and writes in one chat, day after day", withRoom({}, async ({ app, add, at, settled, chat, asked, get }) => {
  const { id } = await add();
  app.reminding.tick();
  assert.equal((await settled())[0].chat, null, "not yet");
  at(monday("09:00"));
  app.reminding.tick();
  app.reminding.tick();
  let [r] = await settled();
  assert.deepEqual([r.unread, r.last, r.next, r.place], [true, { slot: "2026-12-07T09:00", missed: false }, "2026-12-08T09:00", "here"]);
  const first = await chat(r.chat);
  assert.deepEqual([first.title, first.reminder, roles(first), first.messages[0].content, first.messages[1].content], ["Daily goal", id, ["user", "assistant"], DAILY.text, "Goal: 7 orders."]);
  assert.match(textOf(asked()[0]!.messages.at(-1)), /\n\nIt is \w+, \d+ .*Goal: 7 orders/s, "the time and the page come after the instructions");
  at(monday("09:01", 8));
  app.reminding.tick();
  [r] = await settled();
  assert.equal(r.chat, first.id, "the same chat");
  assert.equal((await chat(r.chat)).messages.length, 4);
  assert.equal((await get("/api/chats")).json.length, 1);
}));

test("missed while the app was closed: it comes once, marked as missed", withRoom({}, async ({ app, add, at, settled, chat, asked }) => {
  await add();
  at(monday("12:00", 24));
  for (let i = 0; i < 3; i += 1) app.reminding.tick();
  const [r] = await settled();
  assert.deepEqual(r.last, { slot: "2026-12-24T09:00", missed: true });
  assert.deepEqual([(await chat(r.chat)).messages[0].reminder, asked().length], [{ title: "Daily goal", slot: "2026-12-24T09:00", missed: true }, 1]);
}));

test("restarts and a second window never bring copies", () => withDir((tmp) => withLlm({ chat: () => streamed([{ content: "Hi." }]) }, async (llm) => {
  const config = rawConfig(llm.baseUrl);
  const all = (ui: Ui) => async (): Promise<any[]> => (await ui.get("/api/reminders")).json;
  const start = (time: Date, body: (ui: Ui) => Promise<void>): Promise<void> => withUi(tmp, { config, now: () => time }, body);
  await start(monday("08:00"), async (ui) => void await ui.post("/api/reminders", DAILY));
  await start(monday("09:10"), async (one) => start(monday("09:10"), async (two) => {
    const both: App[] = [one.app, two.app];
    for (const app of [...both, ...both]) app.reminding.tick();
    const [r] = await settled(all(one));
    await settled(all(two));
    assert.equal((await one.get(`/api/chats/${r.chat}`)).json.messages.length, 2);
    const told = await Promise.all([one, two, one].map(async (ui) => (await ui.post(`/api/reminders/${r.id}/tell`)).json.show));
    assert.equal(told.filter(Boolean).length, 1, "one notification");
  }));
  await start(monday("09:30"), async (ui) => {
    ui.app.reminding.tick();
    const [r] = await settled(all(ui));
    assert.deepEqual([r.unread, (await ui.post(`/api/reminders/${r.id}/tell`)).json.show], [true, false], "still unread, but not told twice");
  });
  assert.equal(asks(llm).length, 1);
})));

test("a request to change the page waits for the user, whether the model has tools or not", async (): Promise<void> => {
  const line = '<page-add under="Sales" why="Follow up">- [ ] Send the offer</page-add>';
  const tool = (args: Json): Json => ({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ask_page_change", arguments: JSON.stringify(args) } }] });
  const inText = withRoom({ chat: () => streamed([{ content: "Your goal: 7 orders.\n<page-a" }, { content: line.slice(7) }]) }, async (room) => check(room, 1));
  const native = withRoom({ profile: { toolCalls: "native" }, chat: (_, n) => (n === 0 ? streamed([tool({ action: "add", text: "- [ ] Send the offer", under: "Sales", old: "", why: "Follow up" })], "tool_calls") : streamed([{ content: "Your goal: 7 orders." }])) }, async (room) => check(room, 2));
  async function check({ app, add, at, settled, chat, home, get, post, asked }: Room, calls: number): Promise<void> {
    await add();
    at(monday("09:00"));
    app.reminding.tick();
    const [r] = await settled();
    const said = (await chat(r.chat)).messages.at(-1);
    assert.equal(said.content.trim(), "Your goal: 7 orders.");
    assert.equal(asked().length, calls);
    assert.equal(pageOf(home), PAGE, "nothing changed");
    const { waiting } = (await get("/api/taskmaster")).json;
    assert.deepEqual(waiting.map((w: any) => [w.from, w.text, w.why]), [["Reminder: Daily goal", "- [ ] Send the offer", "Follow up"]]);
    const [w] = waiting;
    const res = await post(`/api/taskmaster/${w.id}/approve`, { seen: w.seen });
    assert.equal(res.status, 200, res.body);
    assert.match(pageOf(home), /- \[ \] Send the offer/);
  }
  await inText();
  await native();
});

test("what a model writes never changes the page or runs anything else", withRoom({
  profile: { toolCalls: "native" },
  chat: (b, n) => (n < 3 ? streamed([{ tool_calls: [{ index: 0, id: `c${n}`, type: "function", function: { name: ["read_file", "ask_model", "run_command"][n], arguments: "{\"path\":\"config.json\",\"model\":\"default\",\"question\":\"x\"}" } }] }], "tool_calls") : streamed([{ content: `Tools: ${(b["tools"] as any[]).map((t) => t.function.name).join()}` }])),
}, async ({ app, add, at, settled, chat, home, get, asked }) => {
  await add();
  at(monday("09:00"));
  app.reminding.tick();
  const [r] = await settled();
  assert.match((await chat(r.chat)).messages.at(-1).content, /^Tools: ask_page_change$/);
  assert.doesNotMatch(JSON.stringify(asked()), /baseUrl/, "no file was read");
  assert.equal(pageOf(home), PAGE);
  assert.deepEqual((await get("/api/taskmaster")).json.waiting, []);
}));

test("the user can answer in the chat; it stays with the page and the same model", withRoom({}, async ({ app, add, at, settled, post, events, asked, home, chat }) => {
  await add();
  at(monday("09:00"));
  app.reminding.tick();
  const [r] = await settled();
  const pad = new Notepad(home);
  pad.save(`${PAGE}- New: 9 orders\n`, pad.version());
  const sent = await post(`/api/chats/${r.chat}/send`, { text: "And now?", mode: "chat" });
  assert.equal(sent.status, 200, sent.body);
  await events(`/api/streams/${sent.json.stream}`);
  const [before, after] = asked();
  assert.match(textOf(after!.messages.at(-1)), /9 orders/, "the page as it is now");
  assert.deepEqual(after!.messages[0], before!.messages[0], "another time and another page leave the start of the prompt as it was");
  assert.equal(JSON.stringify(after).split("The user's page as it is now").length, 2, "the page is there once");
  assert.equal((await chat(r.chat)).messages.length, 4);
  assert.equal((await post(`/api/chats/${r.chat}/send`, { text: "Build it", mode: "build" })).status, 400);
  assert.equal((await post(`/api/chats/${r.chat}/send`, { text: "Read", mode: "chat", reads: "shop" })).status, 400);
}));

test("a model that is gone is never replaced: the chat says so, and Run now tries again", () => withDir((tmp) => {
  let models: unknown[] = [{ id: "test-model" }, { id: "other-model" }];
  const list = { "/v1/models": [200, { get data() { return models; } }] as Reply };
  return withLlm({ routes: list, chat: () => streamed([{ content: "Back." }]) }, (llm) => {
    let now = monday("08:00");
    return withUi(tmp, { config: rawConfig(llm.baseUrl), now: () => now }, async ({ app, post, get }) => {
      const all = async (): Promise<any[]> => (await get("/api/reminders")).json;
      const { id } = (await post("/api/reminders", DAILY)).json;
      models = [{ id: "other-model" }];
      now = monday("09:00");
      app.reminding.tick();
      const [r] = await settled(all);
      const chat = async (): Promise<any> => (await get(`/api/chats/${r.chat}`)).json;
      assert.deepEqual(roles(await chat()), ["user", "note"]);
      assert.match((await chat()).messages[1].content, /test-model is not running\. No other model was asked/);
      assert.equal(asks(llm).length, 0);
      models = [{ id: "test-model" }];
      assert.equal((await post(`/api/reminders/${id}/run`)).json.chat, r.chat);
      await settled(all);
      assert.deepEqual([roles(await chat()), asks(llm).length], [["user", "note", "assistant"], 1], "its instructions are not repeated");
    });
  });
}));

test("a model that is not on this computer needs the user's yes, and a tool that can run commands is refused", withRoom({
  more: (llm) => ({ far: { ...(rawConfig("https://models.example.com/v1") as any).profiles.default }, one: { baseUrl: "tool:one", model: "default", contextTokens: 32000 }, near: { ...(rawConfig(llm.baseUrl) as any).profiles.default } }),
}, async ({ post, get, add, config, home }) => {
  const far = { profile: "far", model: "test-model" };
  const refused = await post("/api/reminders", { ...DAILY, model: far });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /is an online model, and your Taskmaster page would be sent to it/);
  const r = await add({ model: far, online: true });
  assert.deepEqual([r.online, (await get("/api/reminders")).json[0].place], [true, "online"]);
  assert.match((await post("/api/reminders", { ...DAILY, model: { profile: "one", model: "default" }, online: true })).body, /could run commands by itself/);
  assert.equal((await add({ title: "Local", online: true })).online, false, "nothing to agree to");
  assert.equal((await post("/api/reminders", { ...DAILY, model: { profile: "nope", model: "x" } })).status, 400);
  assert.ok(config().profiles.far && fs.existsSync(join(home, "taskmaster/reminders")));
}));

test("an assistant that can only answer gets the page and nothing else", () => withDir(async (tmp) => {
  const tools = fakeTools(tmp);
  const described = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  described.one.ask.onlyAnswers = true;
  fs.writeFileSync(tools.file, JSON.stringify(described));
  const config = { profiles: { default: { baseUrl: "tool:one", model: "default", contextTokens: 32000 } } };
  await withUi(tmp, { config, assistantsFile: tools.file, now: () => monday("08:00") }, async ({ home, post, get }) => {
    const pad = new Notepad(home);
    pad.save(PAGE, pad.version());
    const { id } = (await post("/api/reminders", { ...DAILY, model: { profile: "default", model: "default" }, online: true })).json;
    const { chat } = (await post(`/api/reminders/${id}/run`)).json;
    await settled(async () => (await get("/api/reminders")).json);
    const [asked] = tools.asked();
    assert.match(asked!.prompt, /Goal: 7 orders/);
    assert.ok(asked!.args.includes("--no-read") && !asked!.args.includes("--mcp") && !asked!.args.includes("--read"), asked!.args.join(" "));
    assert.deepEqual(asked!.files, [], "it works in an empty folder");
    assert.equal((await get(`/api/chats/${chat}`)).json.messages.at(-1).role, "assistant");
  });
}));

test("a profile that moves online after it was chosen is not used until the user says yes", () => withDir((tmp) => withLlm({}, async (llm) => {
  await withUi(tmp, { config: rawConfig(llm.baseUrl), now: () => monday("08:00") }, async (ui) => void await ui.post("/api/reminders", DAILY));
  await withUi(tmp, { config: rawConfig("https://models.example.com/v1"), now: () => monday("09:00") }, async (ui) => {
    ui.app.reminding.tick();
    const [r] = await settled(async () => (await ui.get("/api/reminders")).json);
    const { messages } = (await ui.get(`/api/chats/${r.chat}`)).json;
    assert.deepEqual(messages.map((m: any) => m.role), ["user", "note"]);
    assert.match(messages[1].content, /is an online model/);
  });
})));

test("run now, pause, edit and delete", withRoom({}, async ({ post, add, at, app, all, settled, chat, get }) => {
  const { id } = await add();
  const first = (await post(`/api/reminders/${id}/run`)).json.chat;
  let [r] = await settled();
  assert.deepEqual([r.chat, r.unread, r.next, (await chat(first)).messages.length], [first, false, "2026-12-07T09:00", 2], "the schedule stays");
  await post(`/api/reminders/${id}/run`);
  await settled();
  assert.equal((await chat(first)).messages.length, 4, "the same chat");
  await post(`/api/reminders/${id}/pause`);
  at(monday("09:00"));
  app.reminding.tick();
  [r] = await settled();
  assert.deepEqual([r.paused, r.next, r.last], [true, null, null]);
  await post(`/api/reminders/${id}/resume`);
  app.reminding.tick();
  assert.equal((await all())[0].next, "2026-12-08T09:00");
  assert.equal((await add({ id, title: "Morning", days: [5], time: "16:00" })).chat, first);
  assert.deepEqual([(await chat(first)).title, (await all())[0].next], ["Morning", "2026-12-11T16:00"]);
  assert.equal((await post(`/api/reminders/${id}/delete`)).status, 200);
  assert.deepEqual(await all(), []);
  assert.equal((await get(`/api/chats/${first}`)).status, 200, "what was written stays");
  assert.equal((await post(`/api/reminders/${id}/run`)).status, 404);
}));

test("only the app's own page can touch reminders", withRoom({}, async ({ bare, add, app }) => {
  const { id } = await add();
  for (const path of ["/api/reminders", `/api/reminders/${id}/run`, `/api/reminders/${id}/delete`]) assert.equal((await bare(path)).status, 403, path);
  const r = app.reminding.run(id);
  const remote = async (path: string): Promise<number> => (await app.call({ method: "GET", path, query: {}, headers: {}, body: "", remote: true })).status;
  assert.equal(await remote(`/api/chats/${r}`), 403, "a paired phone does not see its chat");
}));

test("a model that asks wrongly again and again leaves one message, not many", withRoom({
  profile: { toolCalls: "native" },
  chat: (_, n) => streamed([{ content: `Try ${n}.` }, { tool_calls: [{ index: 0, id: `c${n}`, type: "function", function: { name: "ask_page_change", arguments: JSON.stringify({ action: "remove", old: "Not there", text: "", under: "", why: "" }) } }] }], "tool_calls"),
}, async ({ add, post, settled, chat, asked }) => {
  const { id } = await add();
  const said = await chat((await post(`/api/reminders/${id}/run`)).json.chat && (await settled())[0].chat);
  assert.deepEqual([said.messages.at(-1).content, asked().length, said.messages.length], ["Try 1.", 2, 2]);
}));

test("a heading may be named with its marks", withRoom({
  profile: { toolCalls: "native" },
  chat: () => streamed([{ content: "Done here." }, { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "ask_page_change", arguments: JSON.stringify({ action: "add", old: "", text: "- [ ] Follow up", under: "# Sales", why: "" }) } }] }], "tool_calls"),
}, async ({ add, post, settled, get, asked }) => {
  const { id } = await add();
  await post(`/api/reminders/${id}/run`);
  await settled();
  const { waiting } = (await get("/api/taskmaster")).json;
  assert.deepEqual([waiting[0].under, waiting[0].effect !== null, waiting.length, asked().length], ["Sales", true, 1, 1]);
}));
