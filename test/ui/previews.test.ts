// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "../../src/errors.ts";
import { type DevServer, Previews } from "../../src/ui/previews.ts";

test("one preview per key, with the port filled in; all stop with the app", async () => {
  const started: { argv: readonly string[]; cwd: string; server: DevServer }[] = [];
  let port = 5000;
  const previews = new Previews(async (argv, { cwd }) => {
    let alive = true;
    const server: DevServer = { get alive() { return alive; }, output: "\x1b[32mready\x1b[0m in 120 ms\n", stop: async () => void (alive = false) };
    started.push({ argv, cwd, server });
    return server;
  }, async () => (port += 1));
  const argv = ["npx", "astro", "dev", "--host", "127.0.0.1", "--port", "{port}"];
  const start = (key: string) => previews.start(key, { argv, cwd: `/p/${key}`, env: {}, label: key });

  const first = await start("project:site");
  assert.deepEqual([first.key, first.url, first.alive, first.output], ["project:site", "http://127.0.0.1:5001/", true, "ready in 120 ms"]);
  assert.deepEqual([started[0]?.argv.at(-1), started[0]?.cwd], ["5001", "/p/project:site"]);
  assert.equal((await start("project:site")).url, first.url, "asking again reuses the running one");
  assert.equal(started.length, 1);

  await start("run:r1");
  await start("run:r2");
  await assert.rejects(start("run:r3"), ConfigError);
  assert.equal(await previews.stop("run:r1"), true);
  assert.equal(await previews.stop("run:r1"), false);
  assert.deepEqual((await previews.list()).map((p) => p.key), ["project:site", "run:r2"]);
  await previews.stopAll();
  assert.deepEqual(await previews.list(), []);
  assert.ok(started.every((s) => !s.server.alive));
});
