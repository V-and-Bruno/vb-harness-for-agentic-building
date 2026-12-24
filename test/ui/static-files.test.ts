// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import { isPlainSite } from "../../src/projects.ts";
import { withDir } from "../support/helpers.ts";
import { Previews } from "../../src/ui/previews.ts";
import { fileFor } from "../../src/ui/static-files.ts";

const site = (tmp: string): string => {
  const dir = join(tmp, "site");
  fs.mkdirSync(join(dir, "about"), { recursive: true });
  fs.writeFileSync(join(dir, "index.html"), "<h1>Home</h1>");
  fs.writeFileSync(join(dir, "about", "index.html"), "<h1>About</h1>");
  fs.writeFileSync(join(dir, "app.js"), "go();");
  fs.writeFileSync(join(dir, ".env"), "KEY=1");
  fs.writeFileSync(join(tmp, "outside.txt"), "no");
  return dir;
};

test("only the site's own visible files are given out", () => withDir((tmp) => {
  const dir = site(tmp);
  assert.equal(isPlainSite(dir), true);
  assert.equal(isPlainSite(tmp), false);
  assert.equal(fileFor(dir, "/"), join(dir, "index.html"));
  assert.equal(fileFor(dir, "/about/?x=1"), join(dir, "about", "index.html"));
  for (const url of ["/.env", "/../outside.txt", "/%2e%2e/outside.txt", "/..%5Coutside.txt", "/%2e%2e%2foutside.txt", "/%", "/nope.js", "/C:/x", "/app.js%00"]) assert.equal(fileFor(dir, url), null, url);
}));

test("a plain site is shown without a command, and stops", () => withDir(async (tmp) => {
  const previews = new Previews(async () => assert.fail("no command runs"));
  const view = await previews.start("project:site", { argv: null, cwd: site(tmp), env: {}, label: "site" });
  assert.equal(view.ready, true);
  const page = await fetch(view.url);
  assert.deepEqual([page.status, page.headers.get("content-type"), await page.text()], [200, "text/html; charset=utf-8", "<h1>Home</h1>"]);
  assert.equal((await fetch(`${view.url}app.js`, { method: "POST" })).status, 404);
  const foreign = await new Promise<number | undefined>((done, fail) => void http.get(view.url, { headers: { Host: "evil.test" } }, (r) => { r.resume(); done(r.statusCode); }).once("error", fail));
  assert.equal(foreign, 404, "another site's name reaches nothing");
  await previews.stop("project:site");
  await assert.rejects(fetch(view.url));
}));
