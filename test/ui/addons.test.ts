// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { checkPaths, sourceOf } from "../../src/addons/github.ts";
import { asksFor, originOf, parseManifest } from "../../src/addons/manifest.ts";
import { ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { rawConfig, withUi } from "../support/ui.ts";

const SHA = ["a".repeat(40), "b".repeat(40)] as const;
const manifest = (more: object = {}): string => JSON.stringify({ api: 1, id: "bread", name: "Bread", version: "1.0.0", about: "Counts loaves", author: "Ann", ...more });

/** A GitHub that holds one repository; its files can be changed. */
function fakeGitHub(files: Record<string, string>) {
  const now = { files, commit: SHA[0] as string, asked: [] as string[] };
  const fetcher = async (url: string): Promise<Response> => {
    now.asked.push(url);
    if (!url.includes("/ann/bread/")) return new Response("{}", { status: 404 });
    if (url.includes("/commits/")) return Response.json({ sha: now.commit });
    if (url.includes("/git/trees/")) return Response.json({ tree: Object.entries(now.files).map(([path, text]) => ({ path, type: "blob", mode: path === "link" ? "120000" : "100644", size: text.length })) });
    return new Response(now.files[decodeURIComponent(url.split(`/${now.commit}/`)[1] ?? "")] ?? "", { status: 200 });
  };
  return { now, fetcher };
}

const withApp = (files: Record<string, string>, body: (o: any) => Promise<void>) => () => withDir((tmp) => {
  const hub = fakeGitHub(files);
  return withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1"), fetcher: hub.fetcher }, (ui) => body({ ...ui, ui, home: ui.home, now: hub.now }));
});
const PAGE = { "index.html": "<title>Bread</title>" };

test("an add-on comes from GitHub, asks first, and keeps its data over an update", withApp({ "addon.json": manifest(), ...PAGE, "link": "../secret", ".github/x.yml": "x" }, async ({ get, post, home, now }) => {
  const found = (await post("/api/addons/look", { from: "https://github.com/ann/bread" })).json;
  assert.deepEqual([found.addon.name, found.was, fs.existsSync(join(home, "addons"))], ["Bread", null, false], "nothing is kept before the yes");
  assert.equal((await post("/api/addons/add", { stage: "0".repeat(16) })).status, 400);
  assert.equal((await post("/api/addons/add", { stage: found.stage })).json.state, "ask");
  assert.deepEqual(fs.readdirSync(join(home, "addons/bread")).sort(), ["addon.json", "index.html"], "no links and no hidden files");
  assert.match((await post("/api/addons/bread/open")).json.error, /needs your OK/);
  assert.match((await post("/api/addons/bread/call", { method: "info" })).json.error, /needs your OK/);
  assert.equal((await post("/api/addons/bread/agree", {})).json.state, "ready");
  await post("/api/addons/bread/call", { method: "storage.set", params: { key: "n", value: 12 } });

  assert.equal((await post("/api/addons/bread/update")).json.newest, true);
  Object.assign(now, { commit: SHA[1], files: { ...PAGE, "addon.json": manifest({ version: "1.1.0", allow: { addresses: ["https://shop.example.com"] } }) } });
  const newer = (await post("/api/addons/bread/update")).json;
  assert.deepEqual([newer.was, newer.addon.version, newer.asksMore], ["1.0.0", "1.1.0", true]);
  assert.equal((await post("/api/addons/add", { stage: newer.stage })).json.state, "ask", "more is asked for: a new yes");
  assert.ok(fs.existsSync(join(home, "addons/.before-bread/addon.json")));
  await post("/api/addons/bread/agree", {});
  assert.equal((await post("/api/addons/bread/call", { method: "storage.get", params: { key: "n" } })).json.result, 12);

  await post("/api/addons/bread/remove");
  assert.deepEqual((await get("/api/addons")).json.addons, []);
  assert.ok(fs.existsSync(join(home, "addons/.removed-bread/.stored.json")), "kept aside, not lost");
}));

test("what is not an add-on, or takes another one's place, does not come in", withApp({ "readme.md": "x" }, async ({ post, home, now }) => {
  const why = async (from = "ann/bread"): Promise<string> => (await post("/api/addons/look", { from })).json.error;
  assert.match(await why(), /not an add-on: it has no addon\.json/);
  assert.match(await why("ann/none"), /Could not find ann\/none/);
  for (const from of ["", "bread", "https://example.com/ann/bread", "ann/bread/../x"]) assert.match(await why(from), /address on GitHub/, from);
  now.files = { "addon.json": manifest() };
  assert.match(await why(), /index\.html is missing/);
  now.files = { "addon.json": manifest(), ...PAGE, "con.js": "x" };
  assert.match(await why(), /not every computer/);
  now.files = { "addon.json": manifest({ api: 2 }), ...PAGE };
  assert.match(await why(), /needs a newer VB Harness/);
  writeFiles(home, { "addons/bread/addon.json": manifest(), "addons/bread/index.html": "mine" });
  now.files = { "addon.json": manifest(), ...PAGE };
  assert.match(await why(), /already have an add-on with the id "bread"/);
  assert.equal(fs.readFileSync(join(home, "addons/bread/index.html"), "utf8"), "mine");
}));

test("its page is on an address of its own, and can load nothing but its own files", withApp({}, async ({ post, home, ui }) => {
  const made = (await post("/api/addons/make", { name: "My loaves!" })).json;
  assert.deepEqual([made.id, made.name, made.state], ["my-loaves", "My loaves!", "ask"]);
  await post("/api/addons/my-loaves/agree", {});
  const { url } = (await post("/api/addons/my-loaves/open")).json;
  assert.notEqual(new URL(url).port, String(ui.port ?? ""));
  const page = await fetch(url);
  const policy = page.headers.get("content-security-policy") ?? "";
  assert.match(policy, /default-src 'none'; script-src 'self';[^]*connect-src 'self'; form-action 'none';[^]*frame-src 'none'/);
  assert.doesNotMatch(policy, /https:|script-src[^;]*unsafe/);
  assert.match(await page.text(), /My loaves!/);
  assert.equal((await fetch(new URL("/vbh/v1.js", url))).status, 200);
  for (const path of ["/.git/config", "/vbh/../PROMPT.md", "/%2e%2e/%2e%2e/config.json", "/vbh/%2e%2e/PROMPT.md"]) assert.equal((await fetch(new URL(path, url))).status, 404, path);
  assert.match((await (await fetch(new URL("/main.js", url))).text()), /vbh\.storage/);
  await post("/api/addons/my-loaves/switch", { on: false });
  await assert.rejects(fetch(url), "switched off, it is not there any more");
  assert.ok(fs.existsSync(join(home, "addons/my-loaves/README.md")));
  assert.equal((await post("/api/addons/make", { name: "My loaves" })).json.id, "my-loaves-2");
}));

test("it reaches only the addresses that were agreed to, never VB Harness, and never sees a key", withApp({}, async ({ post, home, ui }) => {
  writeFiles(home, { "addons/bread/index.html": "x", "addons/bread/addon.json": manifest({ allow: { addresses: ["https://shop.example.com"] }, settings: [{ name: "shop", label: "Shop", kind: "address" }, { name: "key", label: "Key", kind: "key", to: "shop" }] }) });
  const agree = async (settings: object) => (await post("/api/addons/bread/agree", { settings })).json;
  const request = async (url: string, more: object = {}): Promise<string> => (await post("/api/addons/bread/call", { method: "request", params: { url, ...more } })).json.error;
  for (const key of [`sk${"-"}1234567890abcdef`, "abcdef0123456789", "Not a name"]) {
    const refused = await agree({ key });
    assert.match(refused.error, /name of the environment variable/);
    assert.equal(refused.error.includes(key), false, "a key that was pasted by mistake is not repeated");
  }
  assert.equal(fs.existsSync(join(home, "addons.json")), false, "nor written down");
  assert.match((await agree({ shop: "http://shop.example.com" })).error, /must be an https address/);
  const own = `http://127.0.0.1:${ui.port}`;
  assert.equal((await agree({ shop: own, key: "NO_SUCH_KEY" })).state, "ready");
  assert.match(await request(`${own}/api/state`), /cannot reach VB Harness itself/);
  assert.match(await request("https://other.example.com/"), /may not reach https:\/\/other\.example\.com/);
  assert.match(await request("https://shop.example.com.evil.example/"), /may not reach/);
  assert.match(await request("https://user:pass@shop.example.com/"), /name or a password/);
  assert.match(await request("file:///etc/passwd"), /only https/);
  assert.match(await request("https://shop.example.com/", { method: "TRACE" }), /must be one of/);
}));

test("no add-on on a phone, and no action without the page's token", withApp({}, async ({ ui, bare }) => {
  for (const [method, path] of [["GET", "/api/addons"], ["POST", "/api/addons/make"], ["POST", "/api/addons/bread/call"], ["POST", "/api/addons/bread/ask"], ["POST", "/api/addons/look"], ["GET", "/api/addons/bread/prompt"]]) {
    assert.equal((await ui.app.call({ method, path, query: {}, headers: {}, body: "{}", remote: true })).status, 403, path);
  }
  assert.equal((await bare("/api/addons/make", { name: "x" })).status, 403);
}));

test("the example runs as it is, and is ready to be published; a key in a file is found", withApp({}, async ({ get, post, home }) => {
  assert.equal((await post("/api/addons/make", { example: true })).json.id, "shop-report");
  assert.deepEqual((await get("/api/addons/shop-report/check")).json.fix, []);
  assert.match((await get("/api/addons/shop-report/prompt")).body, new RegExp("^# You build an add-on[^]*addons/shop-report"));
  writeFiles(home, { "addons/shop-report/settings.js": `const apiKey = "${"x1".repeat(12)}";`, "addons/shop-report/.env": "A=1" });
  const { fix, files } = (await get("/api/addons/shop-report/check")).json;
  assert.equal(fix.length, 1);
  assert.match(fix[0], /settings\.js looks like it holds a key/);
  assert.equal(files.includes(".env"), false);
  await post("/api/addons/make", { name: "Empty" });
  assert.match((await get("/api/addons/empty/check")).json.fix.join(" "), /"about"[^]*"author"/);
}));

test("addon.json says what is wrong in words that help", () => {
  const why = (more: object): string => {
    try {
      parseManifest(manifest(more));
      return "fine";
    } catch (error) {
      assert.ok(error instanceof ParseError);
      return error.message;
    }
  };
  assert.equal(why({}), "fine");
  assert.match(why({ id: "../x" }), /small letters/);
  assert.match(why({ version: "1" }), /three numbers/);
  assert.match(why({ page: "../index.html" }), /\.html file/);
  assert.match(why({ settings: [{ name: "k", label: "K", kind: "key" }] }), /where it is sent/);
  assert.match(why({ settings: [{ name: "k", label: "K", kind: "key", to: "https://a.example", header: "Host" }] }), /cannot be "Host"/);
  assert.match(why({ allow: { addresses: ["example.com"] } }), /whole address/);
  assert.throws(() => parseManifest("{"), /not valid JSON/);
  const asks = (allow: object): string => asksFor(parseManifest(manifest({ allow })));
  assert.equal(asks({ addresses: ["https://a.example", "https://b.example"] }), asks({ addresses: ["https://b.example/x", "https://a.example"] }), "the order does not matter");
  assert.notEqual(asks({}), asks({ model: true }));
  assert.equal(originOf("http://127.0.0.1:8080/x"), "http://127.0.0.1:8080");
  assert.deepEqual(sourceOf("https://github.com/ann/bread/tree/main/one"), { repo: "ann/bread", ref: "main", path: "one" });
  for (const path of ["a/../b", "a\\b", "a:b", "nul", "a ", ".x", "a//b"]) assert.throws(() => checkPaths([path]), ParseError, path);
  assert.throws(() => checkPaths(["A.js", "a.js"]), /same name/);
});

test("every version ships the kit, the guide for people and the prompt for AIs", () => {
  const root = new URL("../../", import.meta.url);
  const read = (path: string): string => fs.readFileSync(new URL(path, root), "utf8");
  const { files } = JSON.parse(read("package.json"));
  for (const folder of ["addon-kit/", "documentation/"]) assert.ok(files.includes(folder), folder);
  const packed = JSON.parse(read("desktop/package.json")).build.extraResources.map((r: { to: string }) => r.to);
  for (const folder of ["addon-kit", "documentation"]) assert.ok(packed.some((to: string) => to.startsWith(folder)), folder);
  const pages: { name: string }[] = JSON.parse(read("documentation/book/book.json")).pages;
  for (const name of ["add-ons", "build-an-add-on"]) {
    assert.ok(pages.some((p) => p.name === name), name);
    assert.match(read(`documentation/book/pages/${name}.md`), /:::steps/);
  }
  assert.match(read("README.md"), /\(docs\/add-ons\.md\)/);
  for (const word of ["readsByPost", "storage.get", "import.meta.url"]) assert.ok(read("addon-kit/PROMPT.md").includes(word), word);
});
