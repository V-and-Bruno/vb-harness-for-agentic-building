// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The promise to the tools of add-ons, version 1 (docs/add-ons.md). As in addons-contract.test.ts: lines may be added here, and
// none may be changed or taken out.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { asksFor, asksMore, parseManifest } from "../src/addons/manifest.ts";

const read = (path: string): string => fs.readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

test("the tools in addon.json are read as they always were", () => {
  const m = parseManifest(read("fixtures/addon-tools-v1/addon.json"));
  assert.deepEqual(m.tools.map((t) => [t.name, t.addresses, t.readsByPost, t.inputs.map((i) => [i.name, i.kind, i.optional, i.of, i.min, i.max])]), [
    ["client_total", [], [], [["client", "text", false, [], null, null], ["since", "date", true, [], null, null]]],
    ["week_report", ["shop", "https://api.example.com"], [{ to: "shop", path: "/search" }], [["week", "date", false, [], null, null], ["what", "choice", false, ["orders", "visits"], null, null],
      ["top", "number", true, [], 1, 20], ["all", "yesno", true, [], null, null], ["words", "text", true, [], null, null]]]]);
});

test("a yes that was given before there were tools stays good", () => {
  const m = parseManifest(read("fixtures/addon-v1/addon.json"));
  const before = '[true,["https://api.example.com"],[["otherKey","key","https://api.example.com","x-api-key"],["shop","address","","authorization"],["shopKey","key","shop","authorization"]]]';
  assert.equal(asksFor(m), before);
  assert.equal(asksMore(before, m), false);
});

test("tools.js has these parts of vbh, sends these messages, and takes these answers", async () => {
  const sent: any[] = [];
  const heard: ((e: any) => void)[] = [];
  Object.assign(globalThis, { self: { postMessage: (m: any) => sent.push(m), addEventListener: (_: string, use: (e: any) => void) => heard.push(use) } });
  // @ts-expect-error: a script of the browser, without types
  const kit = await import("../addon-kit/vbh/tools-worker-v1.js");
  const { vbh } = (globalThis as any).self;
  Object.assign(globalThis, { vbh });
  assert.deepEqual([Object.keys(vbh).sort(), Object.keys(vbh.storage).sort()], [["info", "request", "storage"], ["get", "keys"]], "it reads");
  // @ts-expect-error: the same
  kit.begin(await import("./fixtures/addon-tools-v1/tools.js"));
  assert.deepEqual(sent, [{ ready: true }]);
  const say = (data: object): void => heard.forEach((use) => use({ data }));
  const next = async (): Promise<any> => { await new Promise(setImmediate); return sent.at(-1); };

  say({ run: { tool: "client_total", inputs: { client: "Ann" } } });
  const asked = await next();
  assert.deepEqual([asked.method, asked.params], ["storage.get", { key: "rows" }]);
  say({ id: asked.id, result: [{ client: "Ann", sum: 3 }, { client: "Bob", sum: 9 }, { client: "Ann", sum: 4 }] });
  assert.deepEqual(await next(), { done: { result: { client: "Ann", sum: 7 } } });

  say({ run: { tool: "week_report", inputs: { week: "2026-03-02", what: "orders" } } });
  say({ id: (await next()).id, result: { settings: { shop: "https://shop.example.com" } } });
  const request = await next();
  assert.deepEqual([request.method, request.params], ["request", { url: "https://shop.example.com/orders?week=2026-03-02", method: "GET", headers: {}, body: undefined }]);
  say({ id: request.id, error: "it is closed" });
  assert.deepEqual(await next(), { done: { error: "it is closed" } });

  say({ run: { tool: "none", inputs: {} } });
  assert.match((await next()).done.error, /no "export function none"/);
});
