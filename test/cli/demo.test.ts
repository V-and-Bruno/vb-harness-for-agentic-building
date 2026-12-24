// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { demoReply, pruneSites } from "../../src/demo.ts";
import { join } from "../../src/fsx.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { cli } from "../support/cli.ts";
import { withDir } from "../support/helpers.ts";

test("the demo runs a whole build with a fix round and marks its report", () => withDir(async (tmp) => {
  const [code, out, err] = await cli(["demo", "--config", join(tmp, "config.json"), "--json"]);
  assert.equal(code, 0, err);
  const { status, run, report } = JSON.parse(out);
  assert.equal(status, "done");
  const at = join(tmp, "demo/runs", run);
  assert.ok(JSON.parse(fs.readFileSync(join(at, "run.json"), "utf8")).demo);
  assert.equal(JSON.parse(fs.readFileSync(join(at, "tasks/T1/state.json"), "utf8")).fixRounds, 1, "the first edit fails the check and the fix passes");
  const text = fs.readFileSync(report, "utf8");
  assert.ok(text.includes("a scripted model answered, not a real one"));
  assert.match(text, /\| T2 \| Add total\(\) with tax \| done \|/);
  assert.equal(fs.existsSync(join(tmp, "config.json")), false, "the demo has its own config");
  assert.ok(err.includes("no real model runs"));
}));

test("the scripted model answers a run's steps and nothing else", () => {
  const ask = (system: string, user = "x") => demoReply({ messages: [{ role: "system", content: system }, { role: "user", content: user }] });
  assert.deepEqual(JSON.parse(ask("You plan a feature")).tasks.map((t: any) => t.id), ["T1", "T2"]);
  assert.equal(JSON.parse(ask("You fix a change", "T1: Double the price")).edits[0].replace, "  return n * 2;");
  assert.equal(ask("Say OK"), "OK", "the capability probe gets plain text");
});

test("old demo projects are removed, but not recent ones or one in use", () => withDir((tmp) => {
  const names = ["site-20260101-000001-aaaa", "site-20260101-000002-bbbb", "site-20260101-000003-cccc", "site-20260101-000004-dddd"];
  for (const name of names) fs.mkdirSync(join(tmp, name));
  const store = new RunStore(join(tmp, "runs"), "r20260101-000001-aaaa");
  store.writeRun({ status: "running", repo: join(tmp, names[0] ?? "") });
  fs.writeFileSync(store.lockPath, JSON.stringify({ pid: process.pid }));
  pruneSites(tmp, 2);
  assert.deepEqual(fs.readdirSync(tmp).filter((d) => d.startsWith("site-")).sort(), [names[0], names[2], names[3]]);
}));
