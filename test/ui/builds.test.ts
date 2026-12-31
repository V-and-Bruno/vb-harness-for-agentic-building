// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import type { Pipeline, StartOptions } from "../../src/pipeline.ts";
import { readEvents } from "../../src/state/events.ts";
import { reasonText } from "../../src/state/reasons.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { Builds, type BuildsOptions, LOST } from "../../src/ui/builds.ts";
import { withDir } from "../support/helpers.ts";
import { Recorder } from "../support/ui.ts";

const ID = "r20260101-000000-abcd";
type Start = (store: RunStore, o: StartOptions) => Promise<void>;

/** Builds whose pipeline runs start. */
function buildsWith(tmp: string, start: Start, extra: Partial<BuildsOptions> = {}): Builds {
  const pipeline = { start: (o: StartOptions) => start(new RunStore(join(tmp, "runs"), o.runId ?? ""), o) } as unknown as Pipeline;
  return new Builds({ runsDir: join(tmp, "runs"), pipeline: () => pipeline, pollMs: 1, ...extra });
}
const unused: Start = async () => { throw new Error("not used"); };
const crash: Start = async (store) => {
  store.writeRun({ status: "running" });
  throw new TypeError("comparison failed");
};

/** A saved run, as an earlier start of the app left it. */
function saved(tmp: string, run: Json): RunStore {
  const store = new RunStore(join(tmp, "runs"), ID);
  store.writeRun(run);
  return store;
}
const lock = (store: RunStore, pid: number): void => fs.writeFileSync(store.lockPath, JSON.stringify({ pid }));
async function ended(builds: Builds, id: string): Promise<void> {
  while (builds.isRunning(id)) await sleep(2);
}

test("a run that throws is marked failed, not left running, and every connection learns why", () => withDir(async (tmp) => {
  const builds = buildsWith(tmp, crash);
  const id = builds.start("build it", tmp);
  await ended(builds, id);
  const store = new RunStore(join(tmp, "runs"), id);
  const { status, exitCode, error } = store.readRun();
  assert.deepEqual([status, exitCode, error], ["failed", 1, "comparison failed"]);
  const event = readEvents(store.eventsPath).at(-1);
  assert.deepEqual([event?.stage, event?.kind, event?.reason], ["report", "rejected", "harness.crashed"]);
  assert.equal(reasonText("harness.crashed"), "the harness stopped on an internal error");
  for (const sink of [new Recorder(), new Recorder()]) {
    await builds.events(id, 0, sink);
    assert.ok(sink.sent.some(([name]) => name === "failed"));
  }
}));

// A field run's app was closed mid-build: run.json still said "planning" and the sidebar said Building for ever.
test("a run no process holds any more shows as stopped", () => withDir((tmp) => {
  const builds = buildsWith(tmp, unused);
  const store = saved(tmp, { status: "planning" });
  assert.equal(builds.status(ID), "stopped", "no lock: nobody runs it");
  assert.equal(builds.info(ID)["interrupted"], true);
  lock(store, process.pid);
  assert.equal(builds.status(ID), "planning", "a live lock: the command line runs it");
  lock(store, 999_999_999);
  assert.equal(builds.status(ID), "stopped", "the holder is gone");
  store.updateRun({ status: "done" });
  assert.equal(builds.status(ID), "done");
}));

// A field run failed at intake before it wrote run.json: its card said "running" for ever.
test("a run that never saved a status shows as failed and its stream ends", () => withDir(async (tmp) => {
  const builds = buildsWith(tmp, unused);
  const store = new RunStore(join(tmp, "runs"), ID);
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(store.eventsPath, `${JSON.stringify({ seq: 1, stage: "intake", kind: "stage_started" })}\n`);
  assert.equal(builds.status(ID), "failed");
  assert.equal(builds.info(ID)["error"], LOST);
  const sink = new Recorder();
  await builds.events(ID, 0, sink);
  assert.deepEqual(sink.sent.at(-1), ["end", { status: "failed" }]);
  assert.throws(() => builds.resume(ID), new ConfigError(LOST));
  lock(store, process.pid);
  assert.equal(builds.status(ID), null, "a live lock: the command line is still at intake");
}));

test("the app sees what is wrong with a finished run, and only that can be repaired", () => withDir(async (tmp) => {
  const asked: string[] = [];
  const builds = buildsWith(tmp, unused, { pipeline: () => ({ repair: async (id: string) => { asked.push(id); throw new Error("no model"); } }) as unknown as Pipeline });
  const store = saved(tmp, { status: "done", defects: [] });
  assert.throws(() => builds.repair(ID), /nothing to repair/);
  const defects = [{ file: "index.html", line: 3, problem: "The link leads nowhere.", tried: false }];
  const unchecked = { count: 1, why: "the project has no test command", items: [{ file: "index.html", line: 3, problem: "Check default icon.", why: "the project has no test command" }] };
  store.updateRun({ defects, unchecked });
  const sink = new Recorder();
  await builds.events(ID, 0, sink);
  const runView = sink.sent.find(([name]) => name === "run")?.[1] as Json;
  assert.deepEqual(runView["defects"], defects);
  assert.deepEqual(runView["unchecked"], unchecked);
  builds.repair(ID);
  while (builds.isRunning(ID)) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([asked, builds.status(ID)], [[ID], "done"], "a repair that could not begin takes nothing away");
}));

// Regression: on Windows, reading run.json while another process renames a new copy over it fails on either side.
test("the stream survives run.json being rewritten while it reads", () => withDir(async (tmp) => {
  const builds = buildsWith(tmp, async (store) => {
    for (let i = 0; i < 300; i += 1) {
      store.writeRun({ status: "running", step: i, pad: "x".repeat(2000) });
      if (i % 5 === 0) await sleep(0);
    }
    store.updateRun({ status: "done", exitCode: 0 });
  });
  const id = builds.start("build it", tmp);
  const sink = new Recorder();
  await builds.events(id, 0, sink);
  assert.deepEqual(sink.sent.at(-1), ["end", { status: "done" }]);
  assert.ok(!sink.sent.some(([name]) => name === "failed"));
}));

test("stop asks a running build to stop, and it ends stopped", () => withDir(async (tmp) => {
  const builds = buildsWith(tmp, async (store, { stop }) => {
    store.writeRun({ status: "running" });
    while (stop?.() !== true) await sleep(2);
    store.updateRun({ status: "stopped", exitCode: 2 });
  });
  const id = builds.start("build it", tmp);
  while (builds.status(id) !== "running") await sleep(2);
  assert.equal(builds.stop(id), true);
  await ended(builds, id);
  assert.equal(builds.status(id), "stopped");
  assert.equal(builds.stop(id), false, "a finished build has nothing to stop");
  assert.throws(() => builds.stop(ID), /^ConfigError: no run/);
  assert.throws(() => builds.stop("../escape"), ConfigError);
}));

test("stop works from the first moment, before the run has any files", () => withDir(async (tmp) => {
  const go = Promise.withResolvers<void>();
  const builds = buildsWith(tmp, async (store, { stop }) => {
    await go.promise;
    store.writeRun({ status: stop?.() === true ? "stopped" : "done" });
  });
  const id = builds.start("build it", tmp);
  assert.equal(builds.stop(id), true);
  go.resolve();
  await ended(builds, id);
  assert.equal(builds.status(id), "stopped");
}));

test("extras are asked once per state, and only a running agent-mode run takes notes", () => withDir(async (tmp) => {
  let asked = 0;
  const store = saved(tmp, { status: "done", mode: "pipeline" });
  const builds = buildsWith(tmp, unused, { extras: async () => ({ canPreview: (asked += 1) > 0 }) });
  await builds.events(ID, 0, new Recorder());
  assert.equal(asked, 1);
  assert.throws(() => builds.note(ID, "late note"), /only a running agent-mode run reads notes/);
  assert.equal(fs.existsSync(join(store.dir, "notes.jsonl")), false);
}));
