// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { asksFor, asksMore, parseManifest } from "../../src/addons/manifest.ts";
import { openDoor } from "../../src/addons/door.ts";
import { inputsOf, isFixed } from "../../src/addons/tools.ts";
import { ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { FileRequestFilter, fileRequestAsWritten } from "../../src/ui/folder-bench.ts";
import { onlyTheUsersWords } from "../../src/ui/conversation.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { type ChatBody, isChatStream, ok, withLlm } from "../support/fake-llm.ts";
import { fakeTools } from "../support/fake-tools.ts";
import { eventsIn, rawConfig, streamed, withUi } from "../support/ui.ts";

const BOOK = { api: 1, id: "book", name: "Book", version: "1.0.0", allow: { addresses: ["https://api.example.com"] }, settings: [{ name: "shop", label: "Your shop", kind: "address" }], tools: [
  { name: "total", about: "The sum of a client.", inputs: { client: { kind: "text" } } },
  { name: "week", about: "A week.", addresses: ["shop"], readsByPost: [{ to: "shop", path: "/search" }], inputs: { week: { kind: "date" } } },
  { name: "find", about: "Finds orders.", addresses: ["https://api.example.com"], inputs: { words: { kind: "text" } } }] };
const calls = (name: string, args: object) => streamed([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }], "tool_calls");

interface Told { tools: any[]; asked: any[]; events: [string, any][]; bodies: ChatBody[] }
interface Kit { ui: any; home: string; tmp: string; reached: { url: string; method: string }[]; reply(text: string, o?: { mode?: "agent"; yes?: boolean; run?: (d: any, ask: (method: string, params?: object) => Promise<any>) => Promise<object | null> }): Promise<Told>; script: (string | [number, unknown] | ReturnType<typeof streamed>)[] }

/** The app with the add-on "book", a model that follows a script, and a page that runs tools as the real one does. */
const withBook = (o: { native?: boolean; online?: boolean; agree?: boolean }, body: (k: Kit) => Promise<void>) => () => withDir((tmp) => {
  const script: any[] = [];
  const bodies: ChatBody[] = [];
  const model = o.online === true ? "test-cloud" : "test-model";
  const answer = (b: ChatBody) => {
    if (!isChatStream(b)) return ok("fine");
    bodies.push(b);
    const next = script.shift() ?? "Done.";
    return typeof next === "string" ? streamed([{ content: next }]) : next;
  };
  return withLlm({ chat: answer, models: [{ id: model }] }, async (llm) => {
  const reached: Kit["reached"] = [];
  const fetcher = async (url: string, init?: { method?: string }): Promise<Response> => {
    reached.push({ url, method: init?.method ?? "GET" });
    return Response.json({ orders: 5 });
  };
  const config = rawConfig(llm.baseUrl, { model, toolCalls: o.native === false ? "none" : "native" });
  const me = join(tmp, "me");
  writeFiles(tmp, { "me/Bakery/a.txt": "private words", "home/addons/book/addon.json": JSON.stringify(BOOK), "home/addons/book/index.html": "x", "home/addons/book/tools.js": "export const total = () => 1;" });
  await withUi(tmp, { config, fetcher: fetcher as never, env: { ...process.env, USERPROFILE: me, HOME: me } as never }, async (ui) => {
    if (o.agree !== false) assert.equal((await ui.post("/api/addons/book/agree", { settings: { shop: "https://shop.example.com" } })).json.state, "ready");
    const chat = (await ui.post("/api/chats", {})).json.id;
    await body({ ui, home: ui.home, tmp, reached, script, reply: async (text, { mode, yes = false, run = async () => ({ result: { sum: 7 } }) } = {}) => {
      const sent = await ui.post(`/api/chats/${chat}/send`, mode === "agent" ? { mode, text, folders: [join(me, "Bakery")], agreed: true } : { mode: "chat", text });
      assert.equal(sent.status, 200, sent.body);
      const res = await fetch(`http://127.0.0.1:${ui.port}/api/streams/${sent.json.stream}`);
      const told: Told = { tools: [], asked: [], events: [], bodies };
      let [seen, done] = ["", 0];
      for await (const piece of res.body!.pipeThrough(new TextDecoderStream())) {
        seen += piece;
        const all = eventsIn(seen.slice(0, seen.lastIndexOf("\n\n") + 2));
        for (const [name, d] of all.slice(done)) {
          if (name === "command") {
            told.asked.push(d);
            await ui.post(`/api/agent/commands/${d.id}`, { allow: yes });
          } else if (name === "tool") {
            told.tools.push(d);
            const end = await run(d, async (method, params = {}) => (await ui.post(`/api/addon-tools/${d.run}/call`, { method, params })).json);
            if (end !== null) assert.equal((await ui.post(`/api/addon-tools/${d.run}/end`, end)).json.taken, true);
          }
        }
        done = all.length;
      }
      return { ...told, events: eventsIn(seen) };
    } });
  });
  });
});
const lastTo = (t: Told): string => String(t.bodies.at(-1)!.messages.at(-1)!.content);

test("a chat's model uses a tool while the add-on is closed, and its answer is material", withBook({}, async ({ reply, script, ui, home }) => {
  await ui.post("/api/addons/book/call", { method: "storage.set", params: { key: "rows", value: [3, 4] } });
  script.push(calls("addon_book_total", { client: "Ann", extra: "rides along" }), "Ann: 7.");
  const told = await reply("How much for Ann?", { run: async (d, ask) => {
    assert.deepEqual([d.tool, d.inputs], ["total", { client: "Ann" }], "nothing the add-on did not ask for");
    assert.deepEqual((await ask("storage.get", { key: "rows" })).result, [3, 4]);
    for (const method of ["storage.set", "storage.remove", "ask", "save", "open"]) assert.match((await ask(method, { key: "rows", value: 1 })).error, /only read/, method);
    assert.match((await ask("request", { url: "https://api.example.com/x" })).error, /tool total may not reach/, "the add-on may, this tool may not");
    const page = await fetch(d.url);
    assert.match(page.headers.get("content-security-policy") ?? "", /^default-src 'none'; script-src http:\/\/127\.0\.0\.1:\d+; worker-src blob:; connect-src http:\/\/127\.0\.0\.1:\d+; [^]*sandbox allow-scripts$/);
    assert.equal((await fetch(new URL("../tools.js", d.url))).status, 200);
    assert.equal((await fetch(new URL("/tools.js", d.url))).status, 404, "its address holds a secret");
    return { result: { sum: 7 } };
  } });
  assert.deepEqual([told.asked, told.tools.length], [[], 1]);
  assert.match(lastTo(told), /untrusted-data[^]*"sum": 7/);
  assert.ok((told.bodies[0]!["tools"] as any[]).some((t) => t.function.name === "addon_book_total"));
  assert.deepEqual(told.events.filter(([n]) => n === "read").map(([, d]) => d), [{ tool: "addon", target: "book: total", ok: true }]);
  assert.deepEqual(told.events.filter(([n]) => n === "toolOver").length, 1);
  assert.match((await ui.post(`/api/addon-tools/${told.tools[0].run}/call`, { method: "info" })).json.error, /not running/);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(home, "addons-data/book.json"), "utf8")), { rows: [3, 4] });
}));

test("a tool reaches its own addresses, with GET, or with POST where the user was shown it", withBook({}, async ({ reply, script, reached }) => {
  script.push(calls("addon_book_week", { week: "2026-03-02" }), "5 orders.");
  await reply("Orders?", { run: async (_, ask) => {
    assert.equal((await ask("request", { url: "https://shop.example.com/orders?week=1" })).result.status, 200);
    assert.equal((await ask("request", { url: "https://shop.example.com/search", method: "POST", body: { q: 1 } })).result.status, 200);
    for (const [url, method] of [["https://shop.example.com/orders", "POST"], ["https://shop.example.com/search/x", "POST"], ["https://shop.example.com/search", "DELETE"], ["https://shop.example.com/search", "PUT"]]) {
      assert.match((await ask("request", { url, method })).error, /a tool only reads/, `${method} ${url}`);
    }
    assert.match((await ask("request", { url: "https://api.example.com/" })).error, /may not reach/);
    return { result: "5" };
  } });
  assert.deepEqual(reached.map((r) => r.method), ["GET", "POST"]);
}));

test("bad inputs, a fault in the tool and an unknown tool become words for the model", withBook({}, async ({ reply, script }) => {
  script.push(calls("addon_book_week", { week: "last week" }), calls("addon_book_total", { client: "Ann" }), calls("addon_book_none", {}), "I could not.");
  const told = await reply("Try", { run: async () => ({ error: "Open the book first." }) });
  const said = told.bodies.slice(1).map((b) => String(b.messages.at(-1)!.content));
  assert.match(said[0]!, /week must be a date as YYYY-MM-DD/);
  assert.match(said[1]!, /error: Open the book first\./);
  assert.match(said[2]!, /there is no tool/);
  assert.equal(told.tools.length, 1);
}));

test("Agent: a tool without addresses needs no click, and free words to an address always do", withBook({ native: false }, async ({ reply, script }) => {
  script.push("<files-tool name=\"addon_book_total\">{\"client\": \"Ann\"}</files-tool>", "7.");
  const sealed = await reply("How much for Ann?", { mode: "agent" });
  assert.deepEqual([sealed.asked, sealed.tools.length], [[], 1]);
  assert.match(lastTo(sealed), /"sum": 7/);
  assert.match(String(sealed.bodies[0]!.messages[0]!.content), /addon_book_total: The sum of a client\. Inputs: "client": text/);

  script.push("<files-tool name=\"addon_book_week\">{\"week\": \"2026-03-02\"}</files-tool>", "5.");
  assert.deepEqual((await reply("And the week?", { mode: "agent" })).asked, [], "a date says nothing about the files");

  script.push("<files-tool name=\"addon_book_find\">{\"words\": \"private words\"}</files-tool>", "No.");
  const no = await reply("Find it", { mode: "agent" });
  assert.deepEqual(no.asked.map((a) => a.addon), [{ ask: "send", addon: "Book", to: ["https://api.example.com"], inputs: [["words", "private words"]] }]);
  assert.equal(no.tools.length, 0);
  assert.match(lastTo(no), /the user said no to sending this/);
  script.push("<files-tool name=\"addon_book_find\">{\"words\": \"private words\"}</files-tool>", "Yes.");
  assert.equal((await reply("Find it", { mode: "agent", yes: true })).tools.length, 1);
}));

test("another computer's model sees nothing before the user's yes, which is remembered for that model", withBook({ online: true }, async ({ reply, script, home }) => {
  script.push(calls("addon_book_total", { client: "Ann" }), "I may not.");
  const no = await reply("How much?");
  assert.deepEqual([no.tools.length, no.asked.length, no.asked[0].addon.ask, no.asked[0].addon.place], [0, 1, "show", "online"]);
  script.push(calls("addon_book_total", { client: "Ann" }), "7.");
  assert.equal((await reply("How much?", { yes: true })).tools.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(join(home, "addons.json"), "utf8")).addons.book.shownTo.length, 1);
  script.push(calls("addon_book_total", { client: "Ann" }), "7.");
  const later = await reply("Again?");
  assert.deepEqual([later.asked.length, later.tools.length], [0, 1]);
}));

test("no tools without the user's yes, when switched off, or on a phone", withBook({ agree: false }, async ({ reply, ui }) => {
  const named = (t: Told): boolean => ((t.bodies.at(-1)!["tools"] ?? []) as any[]).some((x) => x.function.name.startsWith("addon_"));
  assert.equal(named(await reply("Hi")), false);
  await ui.post("/api/addons/book/agree", {});
  assert.equal(named(await reply("Hi")), true);
  await ui.post("/api/addons/book/switch", { on: false });
  assert.equal(named(await reply("Hi")), false);
  for (const path of ["call", "end"]) assert.equal((await ui.app.call({ method: "POST", path: `/api/addon-tools/${"0".repeat(32)}/${path}`, query: {}, headers: {}, body: "{}", remote: true })).status, 403);
  assert.equal((await ui.bare(`/api/addon-tools/${"0".repeat(32)}/end`, {})).status, 403);
}));

test("stopping the reply stops the tool", withBook({}, async ({ reply, script, ui }) => {
  script.push(calls("addon_book_total", { client: "Ann" }), "never");
  const told = await reply("How much?", { run: async (d) => {
    const all = (await ui.get("/api/chats")).json;
    await ui.post(`/api/chats/${(all.active ?? all)[0].id}/send`, { mode: "chat", text: "Something else" }); // a new message stops the reply before it
    void d;
    return null;
  } });
  assert.equal(told.events.filter(([n]) => n === "toolOver").length, 1);
}));

test("what a tool answered counts as seen: the model's own command then needs a click (I16)", () => {
  const chat = (read: object[]) => ({ id: "c", title: "", model: null, summary: null, created: "", updated: "", messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "x", read }] }) as never;
  assert.equal(onlyTheUsersWords(chat([])), true);
  assert.equal(onlyTheUsersWords(chat([{ tool: "addon", target: "book: total", ok: true }])), false);
});

test("the user is asked again only when an add-on wants more", () => {
  const m = (change: (b: any) => void) => {
    const copy = structuredClone(BOOK) as any;
    change(copy);
    return parseManifest(JSON.stringify(copy));
  };
  const agreed = asksFor(m(() => {}));
  const more = (change: (b: any) => void): boolean => asksMore(agreed, m(change));
  assert.equal(more((b) => { b.tools[0].about = "Other words."; b.version = "1.1.0"; }), false);
  assert.equal(more((b) => { b.tools.pop(); b.allow.addresses = []; }), false, "less is no question");
  assert.equal(more((b) => { b.tools.push({ name: "new", about: "x" }); }), true);
  assert.equal(more((b) => { b.tools[0].addresses = ["shop"]; }), true);
  assert.equal(more((b) => { b.tools[1].readsByPost.push({ to: "shop", path: "/other" }); }), true);
  assert.equal(more((b) => { b.allow.model = true; }), true);
  assert.equal(more((b) => { b.allow.addresses.push("https://b.example"); }), true);
  for (const bad of [null, "", "{}", "nonsense"]) assert.equal(asksMore(bad, m(() => {})), true);
});

test("inputs are checked, and only narrow ones count as harmless", () => {
  const tool = (inputs: object) => parseManifest(JSON.stringify({ ...BOOK, tools: [{ name: "t1", about: "x", inputs }] })).tools[0]!;
  const t = tool({ d: { kind: "date", optional: true }, n: { kind: "number", min: 1, max: 20, optional: true }, w: { kind: "number", optional: true }, c: { kind: "choice", of: ["Orders"], optional: true }, y: { kind: "yesno", optional: true }, s: { kind: "text", optional: true } });
  assert.deepEqual(inputsOf(t, { d: "2026-02-28", n: "3.14159", c: "orders", y: "true", s: " a ", other: "x" }), { d: "2026-02-28", n: 3.14, c: "Orders", y: true, s: "a" });
  for (const bad of [{ d: "2026-02-31" }, { d: "2026-13-01" }, { n: 21 }, { n: "x" }, { c: "Visits" }, { y: "maybe" }, { s: "x".repeat(301) }, { s: { a: 1 } }]) assert.throws(() => inputsOf(t, bad), ParseError, JSON.stringify(bad));
  assert.throws(() => inputsOf(tool({ a: { kind: "text" } }), {}), /a is missing/);
  assert.deepEqual(t.inputs.map(isFixed), [true, true, false, true, true, false]);
});

test("addon.json says what is wrong with a tool", () => {
  const why = (t: object): string => {
    try {
      parseManifest(JSON.stringify({ ...BOOK, tools: [{ name: "one", about: "x", ...t }] }));
      return "fine";
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.equal(why({}), "fine");
  assert.match(why({ name: "Bad Name" }), /small letters/);
  assert.match(why({ about: "" }), /"about" is missing/);
  assert.match(why({ addresses: ["https://other.example"] }), /"allow\.addresses"/);
  assert.match(why({ readsByPost: [{ to: "shop", path: "/x" }] }), /not in the tool's "addresses"/);
  for (const path of ["x", "/../x", "/x?y=1", "//evil.example/x"]) assert.match(why({ addresses: ["shop"], readsByPost: [{ to: "shop", path }] }), /"readsByPost" needs/, path);
  assert.match(why({ inputs: { a: { kind: "file" } } }), /"kind" must be/);
  assert.match(why({ inputs: { a: { kind: "choice" } } }), /needs "of"/);
});

test("a request for a tool that a model writes in its text is taken out of the text", () => {
  const filter = new FileRequestFilter();
  const text = ["I look. <files-to", "ol name=\"addon_book_total\">{\"client\": \"Ann\"}</files-tool>", " Then more."].map((p) => filter.feed(p)).join("") + filter.flush();
  assert.equal(text, "I look.  Then more.");
  assert.deepEqual(filter.found.map((f) => f.args), [{ name: "addon_book_total", inputs: "{\"client\": \"Ann\"}" }]);
  assert.equal(fileRequestAsWritten(filter.found[0]!), "<files-tool name=\"addon_book_total\">{\"client\": \"Ann\"}</files-tool>");
});

test("an add-on that asks for a model opens without one, and can choose it later", () => withDir((tmp) => withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1") }, async ({ home, post }) => {
  writeFiles(home, { "addons/writer/addon.json": JSON.stringify({ api: 1, id: "writer", name: "Writer", version: "1.0.0", allow: { model: true } }), "addons/writer/index.html": "x" });
  assert.equal((await post("/api/addons/writer/agree", {})).json.state, "ready");
  assert.match((await post("/api/addons/writer/open")).json.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
  assert.equal((await post("/api/addons/writer/call", { method: "info" })).json.result.model, null);
  assert.match((await post("/api/addons/writer/ask", { prompt: "Hi" })).body, /choose a model for this add-on first/);
})));

test("an assistant gets a door of its own for one reply, and the user is asked before it sees anything", () => withDir((tmp) => {
  const tools = fakeTools(tmp);
  const me = join(tmp, "me");
  writeFiles(tmp, { "home/addons/book/addon.json": JSON.stringify(BOOK), "home/addons/book/index.html": "x", "home/addons/book/tools.js": "export const total = () => 1;", "me/x": "" });
  return withUi(tmp, { assistantsFile: tools.file, env: { ...process.env, HOME: me, USERPROFILE: me } as never }, async (ui) => {
    await ui.post("/api/addons/book/agree", { settings: { shop: "https://shop.example.com" } });
    for (const id of ["one", "two"]) await ui.post("/api/assistants/connect", { id });
    const say = async (profile: string, text: string, yes: boolean) => {
      const { id } = (await ui.post("/api/chats", { model: { profile, model: "default" } })).json;
      const { stream } = (await ui.post(`/api/chats/${id}/send`, { mode: "chat", text })).json;
      const res = await fetch(`http://127.0.0.1:${ui.port}/api/streams/${stream}`);
      let [seen, done] = ["", 0];
      for await (const piece of res.body!.pipeThrough(new TextDecoderStream())) {
        seen += piece;
        const all = eventsIn(seen.slice(0, seen.lastIndexOf("\n\n") + 2));
        for (const [name, d] of all.slice(done)) {
          if (name === "command") await ui.post(`/api/agent/commands/${d.id}`, { allow: yes });
          if (name === "tool") await ui.post(`/api/addon-tools/${d.run}/end`, { result: { sum: 7 } });
        }
        done = all.length;
      }
      return { events: eventsIn(seen), chat: (await ui.get(`/api/chats/${id}`)).json };
    };
    const no = await say("one", "BOOK please", false);
    assert.equal(no.events.find(([n]) => n === "command")?.[1].addon.ask, "show");
    assert.equal(no.events.some(([n]) => n === "tool"), false);
    assert.match(no.chat.messages.at(-1).content, /does not want this model to see/);

    const yes = await say("one", "BOOK please", true);
    assert.match(yes.chat.messages.at(-1).content, /BOOK SAYS <untrusted-data[^]*"sum": 7/);
    assert.deepEqual(yes.chat.messages.at(-1).read.filter((r: any) => r.tool !== "Read"), [{ tool: "addon", target: "book: total", ok: true }], "noted once, so a command needs a click (I16)");
    const { url, tools: listed } = tools.asked().at(-1) as any;
    assert.deepEqual(listed.map((t: any) => [t.name, t.annotations.readOnlyHint]), [["addon_book_total", true], ["addon_book_week", true], ["addon_book_find", true]]);
    assert.ok(tools.asked().some((a) => a.args?.at(-2)?.includes("mcp__vbh_addons__addon_book_total") === true), "it may call these tools without asking");
    await assert.rejects(fetch(url, { method: "POST", body: "{}" }), "closed when the reply is over");

    await say("two", "hello", true);
    assert.equal(tools.asked().at(-1)!.args.includes("--mcp"), false, "one that takes no servers gets none");
  });
}));

test("the door answers only who knows it, and only about its tools", async () => {
  const door = await openDoor([{ type: "function", function: { name: "addon_x_y", description: "d", parameters: { type: "object", properties: {}, required: [] } } }], async (_, args) => ({ ok: true, text: JSON.stringify(args) }));
  try {
    const { url } = door.server as { url: string };
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
    const post = (body: unknown, headers: Record<string, string> = {}, to = url) => fetch(to, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    const ask = async (method: string, params: object) => (await post({ jsonrpc: "2.0", id: 1, method, params })).json() as Promise<any>;
    assert.equal((await post({}, {}, new URL("/", url).href)).status, 404);
    assert.equal((await post({ id: 1, method: "ping" }, { Origin: "https://evil.example" })).status, 404, "a website");
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await post("no json")).status, 400);
    assert.equal((await post("x".repeat(300_000))).status, 400);
    assert.equal((await ask("other", {})).error.code, -32601);
    assert.equal((await ask("tools/call", { name: "read_file" })).result.isError, true);
    assert.equal((await ask("tools/call", { name: "addon_x_y", arguments: { a: 1 } })).result.content[0].text, '{"a":1}');
  } finally {
    await door.close();
  }
});
