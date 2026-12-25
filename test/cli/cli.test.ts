// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { uiCommand } from "../../src/cli/ui-command.ts";
import * as exec from "../../src/exec.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { VERSION } from "../../src/version.ts";
import { cli, fakeIo } from "../support/cli.ts";
import { ROOT, childEnv, withDir } from "../support/helpers.ts";
import { request } from "../support/ui.ts";

test("--version and --help answer whatever follows them", async () => {
  assert.equal(JSON.parse(fs.readFileSync(join(ROOT, "package.json"), "utf8")).version, VERSION);
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  for (const args of [["--version"], ["--version", "extra"]]) assert.deepEqual(await cli(args), [0, `${VERSION}\n`, ""]);
  for (const args of [["--help"], ["--help", "extra"], ["-h"]]) {
    const [code, out] = await cli(args);
    assert.equal(code, 0);
    assert.ok(out.startsWith("Usage: harness"));
    assert.match(out, /^ {4}run {8}plan and build a request in a repository$/m);
    assert.ok(out.includes("Documentation: https://vb-harness.vandbruno.net"));
  }
  const [code, out] = await cli(["run", "--help"]);
  assert.equal(code, 0);
  assert.ok(out.includes("--from-plan"));
});

test("npm start runs the harness, and says so when Node.js is too old", async () => {
  const r = await exec.run([process.execPath, "scripts/start.js", "--version"], { cwd: ROOT, env: childEnv(), timeoutSec: 60 });
  assert.match(r.stdout, new RegExp(VERSION.replaceAll(".", "\\.")));
  const old = "Object.defineProperty(process.versions, 'node', { value: '18.19.1' }); import('./scripts/start.js')";
  const refused = await exec.run([process.execPath, "-e", old], { cwd: ROOT, env: childEnv(), timeoutSec: 60 });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /needs Node\.js 22\.18 or newer\. This is 18\.19\.1/);
});

test("wrong use exits with 2 and says what is wrong", async () => {
  const cases: [string[], string][] = [
    [["frobnicate"], "unknown command"], [["push"], "unknown command"], [["--nope"], "unknown option"], [["run", "--nope"], "--nope"], [["report", "../../etc/passwd"], "no run"],
    [["run", "--repo", ".", "--request", "x", "extra"], "unexpected argument"], [["steer"], "RUN_ID"], [["resume"], "RUN_ID"], [["ui", "stray"], "unexpected argument"], [["ui", "--port", "x"], "--port x"],
    [["ui", "--lan", "8.8.8.8", "--no-open"], "private network address"],
  ];
  for (const [args, message] of cases) {
    const [code, , err] = await cli(args);
    assert.equal(code, 2, args.join(" "));
    assert.ok(err.includes(message), `${args.join(" ")}: ${err}`);
  }
});

test("harness ui serves the app until it is stopped, and says when the port is taken", () => withDir(async (tmp) => {
  const { io, out } = fakeIo({ ...(process.env as Env) });
  const { promise, resolve } = Promise.withResolvers<void>();
  const running = uiCommand(["--port", "0", "--no-open", "--config", join(tmp, "config.json")], io, promise);
  while (!out.text.includes("harness app:")) await new Promise((r) => setTimeout(r, 5));
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(out.text)?.[1]);
  assert.equal((await request(port, "GET", "/")).status, 200);
  await assert.rejects(uiCommand(["--port", String(port), "--no-open", "--config", join(tmp, "config.json")], io), new RegExp(`try --port ${port + 1}`));
  resolve();
  assert.equal(await running, 0);
  await assert.rejects(request(port, "GET", "/"));
}));
