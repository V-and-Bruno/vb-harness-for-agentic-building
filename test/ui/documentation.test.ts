// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Books } from "../../src/docs/book.ts";
import type { DocsTools } from "../../src/docs/tools.ts";
import { join } from "../../src/fsx.ts";
import { Documentation } from "../../src/ui/documentation.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { Recorder, rawConfig, withUi } from "../support/ui.ts";

const TEXT = "Run it once, and it tells you the minutes for a loaf of any weight you like. ".repeat(4);
const PLAN = "Title: Oven\nPromise: Know when.\nLook: paper\nPages:\n- Start | bake | README.md\n- Time | minutes | oven.js";
const SVG = Buffer.from('<svg viewBox="0 0 9 9"><script>1</script><path d="M0 0h9"/></svg>').toString("base64");

/** Site tools that install nothing: a build copies one page, and says when two ran at once. */
class Stand {
  isReady = false; isInstalling = false; browser = null; builds = 0; busy = 0; most = 0; fault: Error | null = null;
  readonly #dir: string;
  constructor(dir: string) { this.#dir = dir; }
  siteOf(id: string): string { return join(this.#dir, "sites", id); }
  async install(): Promise<void> { if (this.fault !== null) throw this.fault; this.isReady = true; }
  async build(site: string): Promise<void> {
    this.most = Math.max(this.most, this.busy += 1);
    await new Promise((done) => setTimeout(done, 20));
    writeFiles(site, { "dist/index.html": `<html lang="en"><body>${fs.readFileSync(join(site, "src/content/docs/index.md"), "utf8")}</body></html>` });
    this.busy -= 1;
    this.builds += 1;
  }
}

interface Shop { docs: Documentation; tools: Stand; tmp: string; replies: (string | Error)[]; again(): Documentation; write(more?: object): Promise<{ book: any; sent: [string, any, number?][] }> }
const withDocs = (body: (s: Shop) => Promise<void>) => () => withDir(async (tmp) => {
  writeFiles(tmp, { "project/README.md": "# Oven", "project/oven.js": "export const minutes = 5;\n", "project/logo.svg": Buffer.from(SVG, "base64").toString() });
  const tools = new Stand(tmp);
  const replies: (string | Error)[] = [PLAN, TEXT, TEXT, "Bake on!"];
  const author = async (_: string, signal: AbortSignal) => ({ model: "m", room: 9000, ask: async () => {
    const next = replies.shift() ?? await new Promise<never>((_done, fail) => signal.addEventListener("abort", () => fail(new Error("stopped"))));
    if (next instanceof Error) throw next;
    return next;
  } });
  const again = (): Documentation => new Documentation({ home: tmp, env: {}, author, copy: async () => join(tmp, "project"), talk: () => "", tools: tools as unknown as DocsTools });
  const docs = again();
  try {
    await body({ docs, tools, tmp, replies, again, write: async (more = {}) => {
      const { id } = await docs.create({ install: true, audience: "both", ...more }, "c1", "oven") as { id: string };
      const sink = new Recorder();
      await docs.events(id, sink);
      return { book: docs.get(id), sent: sink.sent };
    } });
  } finally {
    await docs.stopAll();
  }
});

test("a book is written, made into a site, and shown on an address of its own", withDocs(async ({ docs, tools, tmp, write }) => {
  await assert.rejects(docs.create({}, "c1", "oven"), /must be downloaded first/);
  const { book, sent } = await write();
  assert.deepEqual([book.state, book.title, book.look, book.logo, book.pages.length], ["done", "Oven", "paper", "logo", 2]);
  assert.equal(sent.at(-1)![0], "over");
  assert.ok(sent.find(([name]) => name === "idea")![1].colours.dark.accent, "the book is dressed as soon as it has a look");
  assert.doesNotMatch(Buffer.from(docs.picture(book.id, "logo").bytes).toString(), /script/);
  const { url } = await docs.open(book.id);
  assert.match(await (await fetch(url)).text(), /Oven/);
  assert.deepEqual(fs.readdirSync(join(tmp, "project")).sort(), ["README.md", "logo.svg", "oven.js"], "the project is only read");
  await Promise.all(["ocean", "candy", "press"].map((look) => docs.restyle(book.id, { look })));
  assert.equal(tools.most, 1, "never two builds at once");
  await docs.delete(book.id);
  await assert.rejects(fetch(url));
  assert.throws(() => docs.get(book.id), /no such documentation/);
}));

test("a picture goes on the page it was dropped on, and off it again", withDocs(async ({ docs, write }) => {
  const { book } = await write();
  const { name } = await docs.addPicture(book.id, { name: "Hot [oven].svg", data: `data:image/svg+xml;base64,${SVG}`, page: "time" }) as { name: string };
  assert.match(docs.pageText(book.id, "time"), new RegExp(`!\\[[^\\]]*\\]\\(${name}\\)`));
  assert.equal((docs.describePicture(book.id, name, "An oven\n at work") as any).pictures[name].alt, "An oven at work");
  await docs.removePicture(book.id, name);
  assert.doesNotMatch(docs.pageText(book.id, "time"), /!\[/);
  await assert.rejects(docs.addPicture(book.id, { name: "a.png", data: "bm8=" }), /not a PNG/);
  assert.throws(() => docs.picture(book.id, "constructor"), /no such picture/);
  await assert.rejects(docs.write(book.id, "../book", "x"), /cannot be saved/);
}));

test("a stop keeps what is written, a fault says why, and both can go on", withDocs(async ({ docs, tools, replies, write, again }) => {
  replies.splice(2);
  const { id } = await docs.create({ install: true }, "c1", "oven") as { id: string };
  const over = docs.events(id, new Recorder());
  while (!(docs.get(id) as any).pages.some((p: any) => p.state === "done")) await new Promise((done) => setTimeout(done, 5));
  assert.throws(() => docs.goOn(id, {}), /being written/);
  assert.equal((again().get(id) as any).state, "stopped", "after a restart of the app");
  docs.stop(id);
  await over;
  assert.deepEqual([(docs.get(id) as any).state, (docs.get(id) as any).why], ["stopped", null]);
  assert.match(docs.pageText(id, "start"), /loaf/);

  tools.isReady = false;
  tools.fault = new Error("npm could not reach the network");
  replies.push(TEXT, "Bye.");
  docs.goOn(id, { install: true });
  await docs.events(id, new Recorder());
  const failed = docs.get(id) as any;
  assert.deepEqual([failed.state, failed.pages.map((p: any) => p.state)], ["failed", ["done", "done"]]);
  assert.match(failed.why, /network/);
  tools.fault = null;
  docs.goOn(id, { install: true });
  await docs.events(id, new Recorder());
  assert.equal((docs.get(id) as any).state, "done");
  assert.throws(() => docs.goOn(id, { page: "start" }), /what to change/);
  void write;
}));

test("the routes keep to this computer's rules", () => withDir((tmp) => withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1") }, async (ui) => {
  assert.equal((await ui.app.call({ method: "GET", path: "/api/docs", query: {}, headers: {}, body: "", remote: true })).status, 403);
  const state = (await ui.get("/api/docs")).json;
  assert.deepEqual([state.ready, state.books.length, state.looks.length], [false, 1, 8]);
  assert.match((await ui.post(`/api/docs/${state.books[0].id}/open`)).json.error, /must be downloaded first/, "never without a yes");
  assert.match((await ui.post("/api/docs", { install: true })).json.error, /choose a project first/);
  assert.match((await ui.post("/api/docs", { install: true, about: "  " })).json.error, /what it is about/);
  await ui.post("/api/docs", { install: false, about: "How we bake sourdough" }); // stops at the download, after the user's words were kept
  const [own] = (await ui.get("/api/chats")).json;
  assert.deepEqual((await ui.get(`/api/chats/${own.id}`)).json.messages.map((m: any) => m.content), ["How we bake sourdough"]);
  assert.equal((await ui.post("/api/docs", { install: true, project: "../x" })).status >= 400, true);
  const books = new Books(ui.home);
  const book = books.create({ chatId: "c1", project: null, audience: "both", free: false, model: "m", title: "Oven" });
  const name = books.addPicture(book, { name: "a.svg", bytes: Buffer.from(SVG, "base64") });
  books.save(book);
  const picture = await ui.get(`/api/docs/${book.id}/picture?name=${name}`);
  assert.equal(picture.headers["content-type"], "image/svg+xml");
  assert.match(String(picture.headers["content-security-policy"]), /default-src 'none'.*sandbox/);
  assert.equal((await ui.get(`/api/docs/${book.id}/page?name=../book`)).json.text, "", "a name leads nowhere else");
  assert.equal((await ui.get("/api/docs/zz")).status, 404);
  assert.equal((await ui.post(`/api/docs/${book.id}/delete`)).json.deleted, book.id);
})));
