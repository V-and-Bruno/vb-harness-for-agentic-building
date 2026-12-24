// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import * as exec from "../../src/exec.ts";
import { SHARING_PAUSE_MS, SHARING_RETRIES, basename, join, readJson, sharingSafe, writeJson } from "../../src/fsx.ts";
import { STALE_MS, acquireLock, isAlive } from "../../src/state/lock.ts";
import { Notes } from "../../src/state/notes.ts";
import { Records } from "../../src/state/records.ts";
import { NODE, ROOT, childEnv, withDir } from "../support/helpers.ts";

const eacces = (): never => { throw Object.assign(new Error("run.json"), { code: "EACCES" }); };
const holder = (path: string): unknown => (JSON.parse(fs.readFileSync(path, "utf8")) as { pid: number }).pid;

test("a passing EACCES is retried, a lasting one still raises", () => {
  const pauses: number[] = [];
  let calls = 0;
  assert.equal(sharingSafe(() => ((calls += 1) < 3 ? eacces() : "read"), (ms) => pauses.push(ms)), "read");
  assert.deepEqual([calls, pauses], [3, [SHARING_PAUSE_MS, SHARING_PAUSE_MS]]);
  calls = 0;
  assert.throws(() => sharingSafe(() => { calls += 1; return eacces(); }, () => {}), { code: "EACCES" });
  assert.equal(calls, SHARING_RETRIES + 1);
});

test("a missing file raises at once, one mid-rename is waited for", () => withDir((dir) => {
  const path = join(dir, "run.json");
  assert.throws(() => readJson(path, () => assert.fail("nothing to wait for")), { code: "ENOENT" });
  fs.writeFileSync(`${path}.tmp`, '{"status":"done"}');
  assert.deepEqual(readJson(path, () => fs.renameSync(`${path}.tmp`, path)), { status: "done" });
}));

// The real race, between two processes: on Windows a reader and a renaming writer each hit EPERM now and then.
test("reads and atomic writes of one file never fail together", () => withDir(async (dir) => {
  const path = join(dir, "run.json");
  writeJson(path, { i: 0 });
  const code = `import("./src/fsx.ts").then((f) => { for (let i = 1; i <= 400; i += 1) f.writeJson(process.argv[1], { i, pad: "x".repeat(2000) }); })`;
  let done = false;
  const writer = exec.run([NODE, "-e", code, "--", path], { cwd: ROOT, env: childEnv() }).finally(() => { done = true; });
  while (!done) {
    for (let i = 0; i < 20; i += 1) readJson(path);
    await new Promise((r) => setImmediate(r));
  }
  const r = await writer;
  assert.ok(r.success, r.stderr);
  assert.equal((readJson(path) as { i: number }).i, 400);
  assert.deepEqual(fs.readdirSync(dir), ["run.json"], "no temporary file is left");
}));

test("records continue numbering after a resume", () => withDir((dir) => {
  const first = new Records(dir);
  first.write({ role: "planner", label: "plan", outcome: "accepted" });
  first.write({ role: "implementer", label: "T1 / x", outcome: "accepted" });
  assert.equal(basename(new Records(dir).write({ role: "fixer", label: "T1", outcome: "accepted" })), "0003-fixer-T1.json");
  assert.deepEqual(fs.readdirSync(dir).sort()[1], "0002-implementer-T1_x.json");
}));

test("notes are numbered, trimmed and survive a torn line", () => withDir((dir) => {
  const notes = new Notes(dir);
  assert.deepEqual([notes.add(" use Button "), notes.add("second")], [1, 2]);
  fs.appendFileSync(join(dir, "notes.jsonl"), '{"seq": 9');
  assert.equal(notes.add("third"), 3);
  assert.deepEqual(notes.read(1).map((n) => n.text), ["second", "third"]);
  assert.throws(() => notes.add("  "), /empty/);
}));

test("lock: one live holder at a time", () => withDir((dir) => {
  const path = join(dir, "run/harness.lock");
  const release = acquireLock(path);
  assert.ok(release);
  assert.equal(holder(path), process.pid);
  assert.equal(acquireLock(path), null);
  release();
  assert.ok(!fs.existsSync(path));
  assert.ok(acquireLock(path));
}));

test("lock: a dead or old holder is taken over, an unreadable one is judged by age", () => withDir((dir) => {
  const path = join(dir, "harness.lock");
  acquireLock(path, { pid: 999_999 });
  assert.ok(acquireLock(path, { alive: (pid) => pid !== 999_999 }));
  const later = (): number => Date.now() + STALE_MS + 60_000;
  assert.ok(acquireLock(path, { alive: () => true, now: later }));
  fs.writeFileSync(path, "garbage");
  assert.equal(acquireLock(path), null);
  assert.ok(acquireLock(path, { now: later }));
}));

test("lock: a stale release never deletes a newer holder's lock", () => withDir((dir) => {
  const path = join(dir, "harness.lock");
  const old = acquireLock(path, { pid: 999_999 });
  const next = acquireLock(path, { alive: (pid) => pid !== 999_999 });
  assert.ok(old && next);
  old();
  assert.equal(holder(path), process.pid);
  next();
  assert.ok(!fs.existsSync(path));
}));

test("isAlive checks a real process", () => {
  assert.ok(isAlive(process.pid));
  assert.ok(!isAlive(4_194_000 + Math.floor(Math.random() * 1000)));
});
