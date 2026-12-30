// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import { DEFAULT_LOOK, inkOn, lookCss, parseLook } from "../../src/ui/appearance.ts";
import { withDir } from "../support/helpers.ts";
import { withUi } from "../support/ui.ts";

test("a look is a mode and known colours, nothing else", () => {
  assert.deepEqual(parseLook({ mode: "dark", dark: { accent: "#ABCDEF" }, light: {} }), { mode: "dark", dark: { accent: "#abcdef" }, light: {}, mascot: true });
  assert.deepEqual(parseLook({}), DEFAULT_LOOK);
  const bad: [unknown, RegExp][] = [
    [{ mode: "sepia" }, /appearance\.mode: expected one of system, dark, light/], [{ dark: { font: "#ffffff" } }, /appearance\.dark\.font: unknown colour/],
    [{ light: { bg: "red" } }, /appearance\.light\.bg: expected a colour like/], [{ light: { bg: "#fff;}body{" } }, /appearance\.light\.bg: expected a colour/],
    [{ dark: "#000000" }, /appearance\.dark: expected an object of colours/], [{ font: "x" }, /appearance\.font: unknown field/], [{ mascot: "no" }, /appearance\.mascot: expected true or false/], [[], /expected an object/],
  ];
  for (const [data, message] of bad) assert.throws(() => parseLook(data), message);
});

test("each look's colours stay in its own selectors", () => {
  const css = lookCss(parseLook({ mode: "system", dark: { bg: "#101010", accent: "#f0f0f0" }, light: { text: "#202020" } }));
  assert.match(css, /:root \{\n  --bg: #101010;\n  --accent: #f0f0f0;\n  --on-accent: #171717;\n\}/);
  assert.ok(css.includes('@media (prefers-color-scheme: light) {\n:root:not([data-mode="dark"]) {\n  --text: #202020;\n}\n}\n'));
  assert.ok(css.includes(':root[data-mode="light"] {\n  --text: #202020;\n}\n'));
  assert.equal(lookCss(DEFAULT_LOOK).trim().split("\n").length, 1, "no colours chosen: only the comment");
  assert.equal(inkOn("#1a2a8a"), "#ffffff");
  assert.equal(inkOn("#e0dcff"), "#171717");
});

test("the app saves the choice and serves it", () => withDir((tmp) => withUi(tmp, {}, async ({ get, post, bare, home }) => {
  const file = join(home, "appearance.json");
  assert.ok((await get("/")).body.includes('data-mode="system"'), "works before any model is set up");
  assert.deepEqual((await get("/api/appearance")).json, DEFAULT_LOOK);
  assert.equal((await bare("/api/appearance", { mode: "light" })).status, 403, "a change needs the token");
  assert.equal((await post("/api/appearance", { mode: "light", light: { bg: "url(x)" } })).status, 400);
  assert.equal(fs.existsSync(file), false, "nothing is written for a bad choice");

  const saved = (await post("/api/appearance", { mode: "light", light: { accent: "#2F6F9F" } })).json;
  assert.deepEqual(saved, { mode: "light", mascot: true, dark: {}, light: { accent: "#2f6f9f" } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);
  assert.ok((await get("/")).body.includes('data-mode="light"'));
  const css = await get("/theme.css");
  assert.equal(css.headers["content-type"], "text/css; charset=utf-8");
  assert.ok(css.body.includes("--accent: #2f6f9f;"));
  assert.deepEqual((await get("/api/state")).json.appearance, saved);

  assert.ok((await get("/")).body.includes('data-mascot="on"'));
  await post("/api/appearance", { mode: "light", mascot: false });
  assert.ok((await get("/")).body.includes('data-mascot="off"'), "the page opens without it");

  fs.writeFileSync(file, "{not json");
  assert.ok((await get("/")).body.includes('data-mode="system"'), "a broken file falls back to the default");
})));
