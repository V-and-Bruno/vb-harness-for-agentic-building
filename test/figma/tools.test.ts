// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { FigmaSource, isPictureAddress, parseAnswer } from "../../src/figma/source.ts";
import { FigmaTools } from "../../src/figma/tools.ts";
import { type HttpResponse, AnswerTooLargeError } from "../../src/model/http.ts";
import type { Json } from "../../src/parse.ts";
import { Http } from "../../src/model/http.ts";
import { Workbench } from "../../src/ui/workbench.ts";
import { withLlm } from "../support/fake-llm.ts";
import { Recorder } from "../support/ui.ts";

const TOKEN = "figma-test-value";
const LINK = "https://www.figma.com/design/AbC123/My-file?node-id=1-2";
const PICTURE = "https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x";
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("data")]);
const box = (x: number, y: number, width: number, height: number): Json => ({ absoluteBoundingBox: { x, y, width, height } });
const color = (r: number, g: number, b: number): Json => ({ type: "SOLID", color: { r, g, b, a: 1 } });
const PAGE: Json = { id: "1:2", name: "Home", type: "FRAME", ...box(100, 100, 1440, 4000), fills: [color(1, 1, 1)], children: [
  { id: "1:3", name: "Title", type: "TEXT", characters: "Fresh bread", ...box(140, 160, 600, 60), fills: [color(1, 0, 0)], style: { fontFamily: "Inter", fontWeight: 700, fontSize: 48 } },
  { id: "1:4", name: "Icon", type: "FRAME", ...box(100, 300, 24, 24), children: [{ id: "1:5", name: "Path", type: "VECTOR" }] },
  { id: "1:6", name: "Photo", type: "RECTANGLE", ...box(100, 400, 600, 400), fills: [{ type: "IMAGE" }] },
  { id: "1:7", name: "List", type: "FRAME", layoutMode: "VERTICAL", ...box(100, 900, 600, 2000),
    children: Array.from({ length: 230 }, (_, i) => ({ id: `2:${i}`, name: `Row ${i}`, type: "TEXT", characters: "Some words about bread", ...box(100, 900, 9, 9) })) }] };

interface Fake { tools: FigmaTools; urls: string[]; fetched: string[]; source: FigmaSource }
function fake(o: { words?: string; env?: Record<string, string>; answer?: (url: string) => Partial<HttpResponse>; data?: Buffer; clock?: () => number } = {}): Fake {
  const [urls, fetched]: [string[], string[]] = [[], []];
  const answer = o.answer ?? ((url) => ({ json: url.includes("/images/") ? { err: null, images: { "1:6": PICTURE } } : { nodes: { "1:2": { document: PAGE } } } }));
  const source = new FigmaSource({ env: o.env ?? { FIGMA_TOKEN: TOKEN }, tokenEnv: "FIGMA_TOKEN", ...(o.clock ? { clock: o.clock } : {}),
    download: async (address) => (fetched.push(address), o.data ?? PNG),
    http: { post: () => Promise.reject(new Error("only GET")), get: async (url, options) => {
      assert.deepEqual(options?.headers, { "X-Figma-Token": TOKEN });
      assert.ok((options?.maxBytes ?? Infinity) <= 16 * 1024 * 1024);
      urls.push(url);
      return { status: 200, body: "", json: {}, retryAfter: null, ...answer(url) };
    } } });
  return { source, urls, fetched, tools: new FigmaTools(source, o.words ?? `Build ${LINK}`) };
}
const refuses = (p: Promise<unknown>, words: RegExp) => assert.rejects(p, (e: Error) => e.name === "ConfigError" && words.test(e.message) && !e.message.includes(TOKEN));

test("a design is read in small parts with ids, and Figma is asked only once", async () => {
  const { tools, urls } = fake();
  const first = await tools.read({});
  assert.match(first, /^Part 1 of 4 of the design\. Most used colours: #FFFFFF, #FF0000\. Most used fonts: Inter 700 48px\.\n\[1:2\] Frame "Home" 1440x4000: fill #FFFFFF\n/);
  assert.ok(first.includes('  [1:3] Text "Title" 600x60 at 40,60: "Fresh bread", Inter 700 48px, fill #FF0000'));
  assert.ok(first.includes('[1:4] Frame "Icon" 24x24 at 0,200 (icon)') && !first.includes("1:5"), "an icon is one line");
  assert.ok(first.includes('[1:6] Rectangle "Photo" 600x400 at 0,300: fill image'));
  assert.match(first, /\(more: figma_read with \{"node":"1:2","page":2\}/);
  let all = "";
  for (const page of [1, 2, 3, 4]) {
    const part = await tools.read({ page });
    assert.ok(part.length < 4000, String(part.length));
    all += part;
  }
  for (let i = 0; i < 230; i += 1) assert.equal(all.split(`[2:${i}]`).length, 2, `row ${i} once`);
  assert.match(await tools.read({ page: 99 }), /^Part 4 of 4[^]*end of this part/);
  assert.match(await tools.read({ node: "[1-3]" }), /^Part 1 of 1 [^]*\n\[1:3\] Text/, "an id as models write it");
  assert.equal(urls.length, 1);
});

test("only files the user linked to can be read", async () => {
  const { tools, urls } = fake({ words: "no link" });
  await refuses(tools.read({}), /no Figma link yet/);
  tools.allow("this one https://www.figma.com/design/AbC/x and this one " + LINK);
  await refuses(tools.read({ link: "https://www.figma.com/design/OTHER/x?node-id=1-2" }), /only designs the user linked to/);
  await refuses(tools.read({ link: "../../v1/me" }), /only designs/);
  await refuses(tools.read({ node: "1:2&ids=9:9" }), /node must be an id/);
  assert.deepEqual(urls, []);
  tools.allow("https://www.figma.com/design/Second/x?node-id=5-6");
  await refuses(tools.read({ node: "1:2" }), /several files; give link/);
  assert.match(await tools.read({ link: LINK }), /Fresh bread/);
});

test("what Figma answers is explained", async () => {
  const says = (answer: Partial<HttpResponse>, words: RegExp) => refuses(fake({ answer: () => answer }).tools.read({}), words);
  await refuses(fake({ env: {} }).tools.read({}), /FIGMA_TOKEN is not set.*open Settings → Models and follow the steps under Figma/);
  await says({ status: 429, retryAfter: "600" }, /rate limit was reached.*Wait about 10 minutes, then try again/);
  await says({ status: 429, retryAfter: "soon" }, /Wait a while/);
  await says({ status: 403 }, /refused the token.*Settings → Models → Figma/);
  for (const json of [undefined, null, [], { nodes: [] }, { nodes: { "1:2": { document: "x" } } }]) await says({ json }, /no frame/);
  assert.deepEqual(parseAnswer({ nodes: {}, images: {} }, "constructor"), { node: null, picture: null });
});

test("a design that is too large is read by its top layers, and what was read is forgotten after a while", async () => {
  let now = 0;
  const { tools, urls } = fake({ clock: () => now, answer: (url) => {
    if (!url.includes("depth=")) throw new AnswerTooLargeError("large");
    return { json: { nodes: { "1:2": { document: PAGE } } } };
  } });
  await tools.read({});
  await tools.read({ page: 2 });
  assert.deepEqual(urls.map((u) => u.includes("depth=4")), [false, true]);
  await refuses(tools.read({ node: "1:7" }), /no frame/);
  assert.equal(urls.length, 4, "a part below the top layers is asked for itself");
  now = 10 * 60 * 1000;
  await tools.read({});
  assert.equal(urls.length, 6);
});

test("a picture comes from Figma's own hosts only, without the token, and must be a picture", async () => {
  const { tools, fetched, urls } = fake();
  assert.deepEqual(await tools.picture({ node: "1:6" }, "png"), PNG);
  assert.deepEqual([fetched, urls], [[PICTURE], ["https://api.figma.com/v1/images/AbC123?ids=1%3A6&format=png&scale=2"]]);
  for (const bad of ["http://s3-alpha.figma.com/x", "https://figma.com.example.test/x", "https://127.0.0.1/x", "https://evil.s3.amazonaws.com/x", "https://a@api.figma.com/x", "https://api.figma.com:8443/x", "https://figma-x.s3.amazonaws.com.example.test/", "x"]) {
    assert.equal(isPictureAddress(bad), false, bad);
    const f = fake({ answer: () => ({ json: { images: { "1:6": bad } } }) });
    await refuses(f.tools.picture({ node: "1:6" }, "png"), /not one of its own/);
    assert.deepEqual(f.fetched, []);
  }
  assert.ok(isPictureAddress("https://s3-alpha-sig.figma.com/img/x") && isPictureAddress(PICTURE));
  await refuses(fake({ answer: () => ({ json: { images: { "1:6": null } } }) }).tools.picture({ node: "1:6" }, "png"), /could not make a picture/);
  await refuses(tools.picture({}, "png"), /give node/);
  const kind = (data: string, format: "png" | "svg") => fake({ data: Buffer.from(data) }).tools.picture({ node: "1:6" }, format);
  await refuses(kind("<html>", "png"), /not a plain png/);
  assert.ok(await kind('<svg width="1"><path d="M0 0"/></svg>', "svg"));
  for (const bad of ["<svg><script>x</script></svg>", '<svg onload="x()"></svg>', '<svg><a href="javascript:x"/></svg>', "hello"]) await refuses(kind(bad, "svg"), /not a plain svg/);
  for (let i = 1; i < 20; i += 1) await tools.picture({ node: "1:6" }, "png");
  await refuses(tools.picture({ node: "1:6" }, "png"), /no more pictures/);
});

test("in a chat the design is read within the room there is, and never after the user's private page", async () => {
  const bench = (room: number, more = {}): Workbench => new Workbench({ reading: null, mcp: [], helpers: [], skills: { store: null, on: [] }, events: new Recorder(), figma: { tools: fake().tools, room }, ...more });
  const ask = async (b: Workbench, args: Json): Promise<string> => (await b.run([{ name: "figma_read", arguments: JSON.stringify(args) }]))[0]!;
  const b = bench(5000);
  assert.deepEqual(b.definitions.map((d) => [d.function.name, d.function.parameters.required]), [["figma_read", []]]);
  assert.match(await ask(b, {}), /^<untrusted-data id="[0-9a-f]+">\nPart 1 of 4/, "I9");
  assert.ok(b.more);
  await ask(b, { page: 2 });
  assert.deepEqual([b.more, b.steps.at(-1)], [false, { tool: "figma", target: "part 2", ok: true }]);
  assert.match(await ask(b, { page: 3 }), /no more of the design fits/);
  const reads = bench(9000, { page: { trusted: true, change: () => true, read: () => "private" } });
  await reads.run([{ name: "read_taskmaster", arguments: "{}" }]);
  assert.match(await ask(reads, {}), /private page/);
});

test("an answer that is too long is given up", () => withLlm({ routes: { "/big": [200, "x".repeat(5000)] } }, async (llm) => {
  const http = new Http();
  const url = llm.baseUrl.replace("/v1", "/big");
  await assert.rejects(http.get(url, { maxBytes: 1000 }), { name: "AnswerTooLargeError" });
  assert.equal((await http.get(url, { maxBytes: 5000 })).body.length, 5000);
  http.close();
}));
