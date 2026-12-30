// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The promise to add-ons, version 1 (docs/add-ons.md). A change that needs a change HERE breaks add-ons that people have:
// add something new next to it instead. Lines may be added to this file; none may be changed or taken out.

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import { Bridge } from "../src/addons/bridge.ts";
import { parseManifest } from "../src/addons/manifest.ts";
import { AddonStore } from "../src/addons/store.ts";
import { walk } from "../src/fsx.ts";
import { withDir } from "./support/helpers.ts";

const FIRST = fileURLToPath(new URL("fixtures/addon-v1", import.meta.url));
const files = (): Map<string, Uint8Array> => new Map(walk(FIRST).map((f) => [f, fs.readFileSync(`${FIRST}/${f}`)]));

test("addon.json of version 1 is read as it always was, and unknown fields do no harm", () => {
  const m = parseManifest(fs.readFileSync(`${FIRST}/addon.json`, "utf8"));
  assert.deepEqual([m.api, m.id, m.name, m.version, m.page, m.icon, m.allow], [1, "first-ever", "First ever", "1.0.0", "index.html", "chart", { model: true, addresses: ["https://api.example.com"] }]);
  assert.deepEqual(m.settings.map((s) => [s.name, s.kind, s.to, s.header, s.prefix]), [["shop", "address", "", "Authorization", "Bearer "], ["shopKey", "key", "shop", "Authorization", "Bearer "],
    ["otherKey", "key", "https://api.example.com", "X-Api-Key", ""], ["language", "text", "", "Authorization", "Bearer "]]);
});

test("every call of version 1 answers in its form", () => withDir(async (home) => {
  const server = http.createServer((q, r) => {
    let body = "";
    q.on("data", (d) => { body += d; });
    q.on("end", () => r.writeHead(q.url === "/none" ? 404 : 200, { "Content-Type": "application/json" }).end(JSON.stringify({ method: q.method, body, key: q.headers.authorization, mine: q.headers["x-mine"] })));
  }).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const shop = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const store = new AddonStore(home);
    store.put(files(), null);
    store.agree("first-ever", { shop: `${shop}/api`, shopKey: "MY_SHOP_KEY", language: "English" }, { profile: "p", model: "m" });
    const asked: string[] = [];
    const bridge = new Bridge({ store, env: { MY_SHOP_KEY: "very-secret-value" }, fetcher: fetch, modelInfo: () => ({ name: "My model", place: "here" }),
      model: async () => ({ name: "My model", place: "here", room: 1000, ask: async (messages, onText) => {
        asked.push(messages.at(-1)!.content);
        for (const piece of ["Hel", "lo."]) onText(piece);
        return "Hello.";
      } }) });
    const call = (method: string, params: Record<string, unknown> = {}): Promise<any> => bridge.call("first-ever", method, params, "1");

    const info = await call("info");
    assert.deepEqual([info.api, info.addon, info.settings, info.keys, info.model], [1, { id: "first-ever", name: "First ever", version: "1.0.0" }, { shop: `${shop}/api`, language: "English" },
      { shopKey: true, otherKey: false }, { name: "My model", place: "here" }]);

    assert.equal(await call("storage.get", { key: "a" }), null);
    await call("storage.set", { key: "a", value: { deep: [1, "two", null] } });
    await call("storage.set", { key: "__proto__", value: 1 });
    assert.deepEqual(await call("storage.get", { key: "a" }), { deep: [1, "two", null] });
    assert.deepEqual(await call("storage.keys"), ["a", "__proto__"]);
    await call("storage.remove", { key: "a" });
    assert.equal(await call("storage.get", { key: "a" }), null);

    const got = await call("request", { url: `${shop}/api/week`, headers: { "X-Mine": "yes", Authorization: "mine" } });
    assert.deepEqual([got.ok, got.status, got.headers["content-type"], JSON.parse(got.text)], [true, 200, "application/json", { method: "GET", body: "", key: "Bearer [key]", mine: "yes" }]);
    const sent = await call("request", { url: `${shop}/api/week`, method: "POST", body: { n: 1 } });
    assert.deepEqual([JSON.parse(sent.text).method, JSON.parse(sent.text).body], ["POST", '{"n":1}']);
    assert.deepEqual(await call("request", { url: `${shop}/none` }).then((a) => [a.ok, a.status]), [false, 404], "a refusal of the address is an answer, not a fault");

    const pieces: string[] = [];
    assert.equal(await bridge.ask("first-ever", { prompt: "Greet", data: { who: "you" } }, new AbortController().signal, (p) => pieces.push(p)), "Hello.");
    assert.deepEqual(pieces, ["Hel", "lo."]);
    assert.match(asked[0]!, /^Greet\n\n[^]*"who": "you"/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}));

test("vbh of version 1 has these parts, sends these messages, and takes these answers", async () => {
  const sent: any[] = [];
  const heard = new Map<string, (e: any) => void>();
  const parent = { postMessage: (m: any) => sent.push(m) };
  const listen = (name: string, use: (e: any) => void): void => void heard.set(name, use);
  const document = { documentElement: { dataset: {} as Record<string, string> }, addEventListener: listen };
  Object.assign(globalThis, { window: Object.assign(globalThis, { parent, addEventListener: listen }), document, location: { origin: "http://127.0.0.1:1" } });
  // @ts-expect-error: a script of the browser, without types
  await import("../addon-kit/vbh/v1.js");
  const { vbh } = globalThis as any;
  const answer = (more: object): void => heard.get("message")!({ source: parent, data: { vbh: 1, id: sent.at(-1).id, ...more } });

  assert.deepEqual(Object.keys(vbh).sort(), ["ask", "info", "open", "request", "save", "storage"]);
  assert.deepEqual(Object.keys(vbh.storage).sort(), ["get", "keys", "remove", "set"]);
  assert.deepEqual([sent[0].vbh, sent[0].method], [1, "info"]);
  answer({ result: { theme: "light" } });
  await new Promise(setImmediate);
  assert.equal(document.documentElement.dataset["theme"], "light");

  const got = vbh.request("https://a.example/x");
  assert.deepEqual([sent.at(-1).method, sent.at(-1).params], ["request", { url: "https://a.example/x", method: "GET", headers: {}, body: undefined }]);
  answer({ result: { ok: true, status: 200, headers: {}, text: '{"n":1}' } });
  assert.deepEqual((await got).json(), { n: 1 });

  const pieces: string[] = [];
  const stop = new AbortController();
  const said = vbh.ask("Hi", { data: "d", onText: (t: string) => pieces.push(t), signal: stop.signal });
  assert.deepEqual([sent.at(-1).method, sent.at(-1).params], ["ask", { prompt: "Hi", data: "d" }]);
  answer({ piece: "He" });
  heard.get("message")!({ source: {}, data: { vbh: 1, id: sent.at(-1).id, result: "from somebody else" } });
  stop.abort();
  assert.equal(sent.at(-1).method, "stop");
  answer({ error: "stopped" });
  await assert.rejects(said, /^Error: stopped$/);
  assert.deepEqual(pieces, ["He"]);

  void vbh.save("a.md", "x").catch(() => {});
  assert.deepEqual([sent.at(-1).method, sent.at(-1).params], ["save", { name: "a.md", text: "x" }]);
  void vbh.open("https://a.example").catch(() => {});
  assert.deepEqual([sent.at(-1).method, sent.at(-1).params], ["open", { url: "https://a.example" }]);
});

test("what an add-on loads stays where it is", () => {
  const css = fs.readFileSync(new URL("../addon-kit/vbh/v1.css", import.meta.url), "utf8");
  for (const name of ["--bg", "--surface", "--text", "--soft", "--line", "--accent", "--good", "--warn", "--bad"]) assert.match(css, new RegExp(`${name}:`), name);
  for (const name of [".card", ".row", ".soft", ".good", ".warn", ".bad", "button.main"]) assert.ok(css.includes(`${name} {`), name);
});
