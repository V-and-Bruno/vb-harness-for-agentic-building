// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { type Book, Books, SHIPPED, nameFrom } from "../src/docs/book.ts";
import { checkPage, tidyPage } from "../src/docs/checks.ts";
import { Facts } from "../src/docs/facts.ts";
import { LOOKS, coloursOf, contrast, lookCss } from "../src/docs/looks.ts";
import { forPaper, insideOf, mendBookmarks, printPage } from "../src/docs/print.ts";
import { languageOf, writeSite } from "../src/docs/site.ts";
import { cleanSvg } from "../src/docs/svg.ts";
import { TEMPLATE } from "../src/docs/tools.ts";
import { type WriterOptions, parseIdea, writeBook, writePage } from "../src/docs/writer.ts";
import { join, readTextOrNull } from "../src/fsx.ts";
// @ts-expect-error plain JavaScript of the site
import { kit } from "../documentation/kit.mjs";
import { parallelTest as test, withDir, writeFiles } from "./support/helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PROJECT = { "project/README.md": "# Oven\nSays when bread is done.\n", "project/package.json": '{"scripts":{"bake":"node src/oven.js"}}', "project/src/oven.js": "export const minutes = (g) => 20 + g / 50;\n", "project/node_modules/x/index.js": "no" };
const LONG = " It tells you the minutes for a loaf of any weight, and it never forgets the time you set for it.".repeat(3);

test("every look can be read, by day and by night, also with a colour of the user's own", () => {
  assert.equal(new Set(LOOKS.map((l) => l.id)).size, 8);
  for (const look of LOOKS) for (const accent of [undefined, "#ffff00", "#000080", "#ffffff"]) for (const c of Object.values(coloursOf(look, accent))) {
    assert.ok(contrast(c.accent, c.ground) >= 4.5, `${look.id} ${accent}: accent ${c.accent} on ${c.ground}`);
    assert.ok(contrast(c.soft, c.ground) >= 4.5, `${look.id}: soft text`);
  }
  assert.doesNotMatch(lookCss(LOOKS[0]!, "red;} body{background:url(//x)"), /red|\/\/x/);
});

test("an SVG is only a drawing when it is kept", () => {
  const drawing = '<path d="M0 0h9"/>';
  const clean = (inside: string, more = ""): string => cleanSvg(`<svg viewBox="0 0 9 9"${more}>${inside}${drawing}</svg>`);
  const plain = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9">${drawing}</svg>`;
  for (const bad of ["<script>alert(1)</script>", '<script href="//x"/>', "<foreignObject><div onclick='x()'>a<b>c</b></div></foreignObject>", '<image href="https://x.example/a.png"/>', '<animate attributeName="href" to="javascript:x"/>', "<iframe/>", "<!-- <script> -->",
    '<a href="javascript:x()"><script>1</script></a>']) assert.doesNotMatch(clean(bad), /script|foreign|image|animate|iframe|onclick|<a|https:\/\/x|<div/i, bad);
  assert.equal(clean("", ' onload="x()" onclick=\'y\''), plain);
  assert.equal(clean('<use href="https://x.example/#a"/>').includes("x.example"), false);
  assert.match(clean('<use href="#a"/>'), /<use href="#a"\/>/);
  for (const url of ["url(https://x.example/a)", "url( '//x.example' )", "url(&#34;https://x.example&#34;)", "u\\72l(//x.example)"]) assert.doesNotMatch(clean(`<rect fill="${url}" style="background:${url}"/>`), /x\.example/, url);
  assert.match(clean('<rect fill="url(#shade)"/>'), /url\(#shade\)/);
  assert.match(cleanSvg('<?xml version="1.0"?><!DOCTYPE svg PUBLIC "a" "b"><svg viewBox="0 0 9 9"><text>1 &lt; 2 &amp; 3</text></svg>'), /1 &lt; 2 &amp; 3/);
  assert.doesNotMatch(clean("<style>.a{fill:red}</style><style>@import '//x.example'</style>"), /x\.example/);
  for (const broken of ["<svg><g></svg>", "<svg", "<html><svg/></html>", "hello", '<!DOCTYPE svg [<!ENTITY a "b">]><svg>&a;</svg>', "<svg/><svg/>", '<svg><path d="a<b"/></svg>', "<svg a=b/>"]) assert.throws(() => cleanSvg(broken), /SVG/, broken);
});

test("pictures are taken by what they are, not by their name", () => withDir((tmp) => {
  const books = new Books(tmp);
  const book = books.create({ chatId: "c1", project: null, audience: "both", free: false, model: "m", title: "Oven" });
  assert.equal(books.addPicture(book, { name: "My Oven (1).png", bytes: PNG, width: 1, height: 1 }), "my-oven-1");
  assert.equal(books.addPicture(book, { name: "my oven 1.JPG", bytes: PNG }), "my-oven-1-2");
  assert.equal(book.pictures["my-oven-1-2"]!.file, "my-oven-1-2.png");
  const svg = (inside: string): Uint8Array => Buffer.from(`<svg viewBox="0 0 24 12">${inside}</svg>`);
  assert.deepEqual(book.pictures[books.addPicture(book, { name: "dark.svg", bytes: svg('<path d="M0 0" fill="#111"/>') })], { file: "dark.svg", alt: "dark", width: 24, height: 12, card: true });
  assert.equal(book.pictures[books.addPicture(book, { name: "../../up.svg", bytes: svg('<path d="M0 0" fill="#c2410c"/>') })]!.card, undefined);
  assert.deepEqual(fs.readdirSync(join(tmp, "documentation/books", book.id, "pictures")).sort(), ["dark.svg", "my-oven-1-2.png", "my-oven-1.png", "up.svg"]);
  assert.throws(() => books.addPicture(book, { name: "a.png", bytes: Buffer.from("<html>") }), /not a PNG/);
  assert.throws(() => books.addPicture(book, { name: "a.png", bytes: Buffer.concat([PNG, Buffer.alloc(6e6)]) }), /5 MB/);
  assert.throws(() => books.get("../../../x"), /no such documentation/);
  assert.throws(() => books.restyle(book, { accent: "url(x)" }), /colour/);
}));

test("what a page may not hold is text or gone after the site read it", () => {
  const text = (value: string): object => ({ type: "text", value });
  const tree: any = { type: "root", children: [{ type: "html", value: "<script>x</script>" }, { type: "paragraph", children: [{ type: "html", value: "<img onerror=1>" },
    { type: "link", url: "javascript:x()", children: [text("a")] }, { type: "link", url: "prices.md#top", children: [text("b")] }, { type: "link", url: "nowhere", children: [text("c")] }, { type: "link", url: "https://x.example", children: [text("d")] },
    { type: "image", url: "https://x.example/a.png", alt: "e" }, { type: "image", url: "constructor", alt: "f" }, { type: "image", url: "sign", alt: "", title: "Hi" }] },
  { type: "containerDirective", name: "cards", attributes: { onclick: "x" }, children: [{ type: "html", value: "<b>" }] }, { type: "leafDirective", name: "video", attributes: { src: "x" }, children: [] }, { type: "definition", url: "javascript:x", identifier: "g" }] };
  kit({ pages: { index: 1, prices: 1 }, pictures: { sign: { file: "sign.svg", alt: "The sign", dark: "sign-dark.svg" } } })(tree);
  const seen = JSON.stringify(tree);
  assert.doesNotMatch(seen, /"html"|javascript|a\.png|"onclick"|"src"|definition/);
  assert.match(seen, /"url":"\/prices\/#top"/);
  assert.match(seen, /"url":"https:\/\/x\.example"/);
  assert.match(seen, /\/pictures\/sign\.svg[^]*vb-day[^]*\/pictures\/sign-dark\.svg[^]*vb-night/);
  assert.match(seen, /"class":"vb-cards"/);
});

test("the check says what is wrong, what is right, and nothing about real names", () => {
  const known = { pages: new Set(["index", "prices"]), pictures: new Set(["sign"]), files: ["src/oven.js", "package.json"], shown: '"bake": "node"' };
  const fine = checkPage(`Run it.${LONG}\n\n\`\`\`sh\nnpm run bake\n\`\`\`\n\nSee [prices](prices#a), \`src/oven.js\`, \`oven.js\`, \`src/\` and \`minutes()\`. ![x](sign)`, known);
  assert.deepEqual([fine.faults, fine.unknown], [[], []]);
  assert.deepEqual(fine.good, ["the links work", "every file it names is real", "it shows real code"]);
  const bad = checkPage(`Run \`npm run toast\` in \`src/toaster.js\`.${LONG} See [x](lost) and ![y](none).\n\n\`\`\`js\nopen`, known);
  assert.equal(bad.faults.length, 4);
  assert.deepEqual(bad.unknown, ["src/toaster.js", "npm run toast"]);
  assert.match(checkPage(`Run it.${LONG}\n\n---\n\nNote for you: the files say Oven, but your brief says Stove.`, known).faults.join(), /speaks to me/);
  assert.deepEqual(checkPage(`Leave a note for your baker, and let me know is a phrase in \`your brief\`.${LONG}`, known).faults, []);
  assert.match(checkPage("Hi.", known).faults[0]!, /almost empty/);
  assert.equal(tidyPage("```markdown\n# Title\n\nText\n\n```js\na\n```\n```"), "Text\n\n```js\na\n```");
  assert.equal(tidyPage("---\ntitle: x\n---\n# Title\nText"), "Text");
  assert.equal(tidyPage("```js\na\n```\n\nText\n\n```js\nb\n```"), "```js\na\n```\n\nText\n\n```js\nb\n```");
});

test("an idea is read with the slips that models make", () => {
  const idea = parseIdea('Sure!\n**Title:** "Oven"\n- Promise: Know when.\nLook: Paper (warm)\nAccent: #12345\n\n## Pages:\n1. **Start** | bake | README.md; package.json\n- Only a title\n- Files | |\n');
  assert.deepEqual([idea.title, idea.promise, idea.look, idea.accent], ["Oven", "Know when.", "paper", null]);
  assert.deepEqual(idea.pages, [{ title: "Start", about: "bake", files: ["README.md", "package.json"] }, { title: "Files", about: "", files: [] }]);
  assert.equal(nameFrom("  Über Größe & Co! "), "uber-gro-e-co");
  assert.equal(nameFrom("Начало"), "page");
});

const withWriter = (replies: string[], body: (o: WriterOptions, book: Book, asked: string[], sent: [string, any][]) => Promise<void>) => withDir(async (tmp) => {
  writeFiles(tmp, PROJECT);
  const books = new Books(tmp);
  const [asked, sent]: [string[], [string, any][]] = [[], []];
  const o: WriterOptions = { books, facts: new Facts(`${tmp}/project`, ""), room: 9000, wish: "", signal: new AbortController().signal, event: (name, data) => sent.push([name, structuredClone(data)]),
    ask: async (messages) => { asked.push(String(messages.at(-1)!.content)); return replies.shift() ?? "Done."; } };
  await body(o, books.create({ chatId: "c1", project: "oven", audience: "users", free: false, model: "m", title: "oven" }), asked, sent);
});

test("a book is written in small jobs, and a fault is mended once", () => withWriter([
  "Title: Oven\nPromise: Know when.\nLook: paper\nPages:\n- Start | bake | README.md\n- Time | minutes | oven.js",
  `Run \`npm run toast\`.${LONG}`, `Run \`npm run bake\`.${LONG}`, `# Time\n\nIn \`src/oven.js\`.${LONG}`, "\"Bake on!\""], async (o, book, asked, sent) => {
  await writeBook(o, book);
  assert.deepEqual([book.title, book.look, book.closing, book.pages.map((p) => [p.name, p.state, p.files])], ["Oven", "paper", "Bake on!", [["start", "done", ["README.md"]], ["time", "done", ["src/oven.js"]]]]);
  assert.match(asked[0]!, /people who use it[^]*src\/oven\.js/);
  assert.doesNotMatch(asked[0]!, /node_modules/);
  assert.match(asked[1]!, /\[Time\]\(time\)/);
  assert.match(asked[2]!, /change only this[^]*npm run toast/);
  assert.match(asked[3]!, /minutes = \(g\)/, "the page's own file is there");
  assert.match(o.books.page(book, "start"), /npm run bake/);
  assert.doesNotMatch(o.books.page(book, "time"), /^# /);
  assert.ok(sent.some(([name]) => name === "note"));
}));

test("a model that gives no plan still gets a book, and what cannot be found is marked", () => withWriter(["I love bread.", "Really.", `See \`lost.js\`.${LONG}`, `See \`lost.js\`.${LONG}`], async (o, book) => {
  await writeBook(o, book).catch(() => undefined);
  assert.deepEqual(book.pages.map((p) => p.name), ["getting-started", "how-to-use-it", "how-it-is-built"]);
  assert.deepEqual(book.pages[0]!.marks, ["lost.js"]);
}));

test("a rewrite that comes to nothing leaves the page as it was", () => withWriter(["", ""], async (o, book) => {
  const page = { name: "a", title: "A", about: "", files: [], state: "done" as const, marks: [] };
  book.pages = [page];
  o.books.writePage(book, "a", "The old text.");
  await assert.rejects(writePage(o, book, page, "shorter"), /wrote nothing/);
  assert.equal(page.state, "done");
  assert.equal(o.books.page(book, "a"), "The old text.\n");
}));

test("the site's files hold a model's words only as text and data", () => withDir((tmp) => {
  const books = new Books(tmp);
  const book = books.create({ chatId: "c1", project: null, audience: "both", free: false, model: "m", title: 'O"\n---\nx: [y](z) <b>' });
  Object.assign(book, { promise: "`${process.exit()}`", closing: "<script>:::", pages: [{ name: "a", title: '"\ntemplate: splash', about: "](javascript:x)", files: [], state: "done", marks: [] }, { name: "b", title: "Later", about: "", files: [], state: "waiting", marks: [] }] });
  books.writePage(book, "a", "---\nslug: ../../x\n---\nHello");
  writeSite(books, book, `${tmp}/site`);
  const page = readTextOrNull(`${tmp}/site/src/content/docs/a.md`)!;
  assert.match(page, /^---\ntitle: "\\"\\ntemplate: splash"\ndescription: "[^\n]*"\n---\n\n---\nslug/);
  assert.equal(fs.existsSync(`${tmp}/site/src/content/docs/b.md`), false);
  assert.match(readTextOrNull(`${tmp}/site/src/content/docs/index.md`)!, /^---\ntitle: "O\\"\\n---\\nx: [^\n]*\n/);
  for (const f of ["astro.config.mjs", "kit.mjs", "src/content.config.ts"]) assert.equal(readTextOrNull(`${tmp}/site/${f}`), readTextOrNull(join(TEMPLATE, f)), "the code is the harness's own");
  assert.equal(languageOf("Das ist der Ofen und die Zeit mit dem Brot").code, "de");
}));

test("the versions are fixed, and the lock file has them all from one place", () => {
  const { dependencies } = JSON.parse(fs.readFileSync(join(TEMPLATE, "package.json"), "utf8"));
  assert.ok(Object.values(dependencies).every((v) => /^\d+\.\d+\.\d+$/.test(String(v))));
  const lock = JSON.parse(fs.readFileSync(join(TEMPLATE, "package-lock.json"), "utf8"));
  assert.deepEqual(lock.packages[""].dependencies, dependencies);
  for (const [name, p] of Object.entries<any>(lock.packages)) if (name !== "") assert.ok(p.resolved.startsWith("https://registry.npmjs.org/") && /^sha512-/.test(p.integrity), name);
});

test("on paper, links lead inside the document and bookmarks are said once", () => {
  const html = '<div class="sl-markdown-content"><h2 id="x">A</h2><div><a href="/b/#y">b</a><a href="#x">x</a><a href="/">home</a><a href="/gone/">g</a><a href="https://x.example">w</a></div><script>1</script></div><footer>no</footer>';
  assert.equal(insideOf("<div>a<div>b</div>c</div>d", /<div>/), "a<div>b</div>c");
  assert.equal(forPaper(html, "a", new Set(["a", "b"])), '<h2 id="a--x">A</h2><div><a href="#b--y">b</a><a href="#a--x">x</a><a href="#contents">home</a><a>g</a><a href="https://x.example">w</a></div>');
  assert.match(printPage({ title: "<O>", promise: "", closing: "", logo: null, styles: [], pages: [{ name: "a", title: "A&B", html }], date: "2026" }), /&lt;O&gt;[^]*<a href="#a">A&amp;B<\/a>[^]*<article id="a">/);
  const pdf = Buffer.from("x /Title (A \\(b\\)A \\(b\\)) y /Title (BoomBoom) /Title <FEFF00E400E4> z", "latin1");
  const mended = Buffer.from(mendBookmarks(pdf, ["A (b)", "ä"])).toString("latin1");
  assert.equal(mended.length, pdf.length);
  assert.match(mended, /\/Title \(A \\\(b\\\)\) +y \/Title \(BoomBoom\) \/Title <FEFF00E4> +z/);
});

test("the harness's own book is on the shelf, and stays as the user leaves it", () => withDir((tmp) => {
  const from = join(TEMPLATE, "book");
  const books = new Books(tmp);
  assert.equal(books.ship(from), true);
  const book = books.get(SHIPPED);
  assert.equal(book.title, "VB Harness");
  const known = { pages: new Set(book.pages.map((p) => p.name)), pictures: new Set(Object.keys(book.pictures)), files: [], shown: "" };
  for (const p of book.pages) assert.deepEqual(checkPage(books.page(book, p.name), known).faults, [], p.name);
  for (const [name, p] of Object.entries(book.pictures)) assert.ok(p.alt.length > 5 && fs.existsSync(books.pictureFile(book, p.file)), name);
  assert.equal(books.ship(from), false, "once");

  fs.cpSync(from, `${tmp}/newer`, { recursive: true });
  fs.appendFileSync(`${tmp}/newer/pages/keys-and-help.md`, "\nNew.\n");
  assert.equal(books.ship(`${tmp}/newer`), true, "a newer one takes the place of an untouched one");
  assert.match(books.page(book, "keys-and-help"), /New\./);
  books.writePage(book, "keys-and-help", "Mine.");
  assert.equal(books.ship(from), false, "but never of one that was changed");
  assert.equal(books.page(book, "keys-and-help"), "Mine.\n");
  books.delete(SHIPPED);
  assert.equal(books.ship(from), false, "and a deleted one stays away");
  assert.deepEqual(books.list(), []);
}));
