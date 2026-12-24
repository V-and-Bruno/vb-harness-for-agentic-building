// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join, walk } from "../../src/fsx.ts";
import { Events, STAGES, fold, readEvents, summarize } from "../../src/state/events.ts";
import { REASON_TEXT, reasonText } from "../../src/state/reasons.ts";
import { ROOT, withDir } from "../support/helpers.ts";

const FIXTURE = join(ROOT, "test/fixtures/events.jsonl");

const withEvents = (body: (events: Events, path: string, clock: { at: number }) => void): Promise<void> => withDir((dir) => {
  const clock = { at: Date.UTC(2026, 9, 15, 12, 0, 0) };
  const path = join(dir, "events.jsonl");
  body(new Events(path, "r7", () => new Date((clock.at += 1000))), path, clock);
});

test("events are appended with increasing seq", () => withEvents((events, path) => {
  events.emit("task.apply", "rejected", { task: "T2", subject: "replace src/a.ts", reason: "edit.search_not_found" });
  events.emit("task.gates", "rejected", { task: "T2", reason: "gate.failed:typecheck", ms: 1200, detail: null });
  assert.deepEqual(readEvents(path)[0], { seq: 1, at: "2026-10-15T12:00:01Z", run: "r7", stage: "task.apply", kind: "rejected",
    task: "T2", subject: "replace src/a.ts", reason: "edit.search_not_found" });
  assert.deepEqual(readEvents(path, 1).map((e) => e.seq), [2]);
  assert.equal(new Events(path, "r7").emit("report", "done").seq, 3, "seq continues after a restart");
}));

test("an unknown stage, kind, reason or field is refused", () => withEvents((events) => {
  const emit = events.emit.bind(events) as (...args: unknown[]) => unknown;
  assert.throws(() => emit("task.dance", "done"), TypeError);
  assert.throws(() => emit("task.apply", "maybe"), TypeError);
  assert.throws(() => emit("task.apply", "rejected", { reason: "edit.vibes" }), TypeError);
  assert.throws(() => emit("task.apply", "rejected", { secret: "x" }), TypeError);
}));

test("a torn last line is ignored", () => withEvents((events, path) => {
  events.emit("intake", "stage_started");
  fs.appendFileSync(path, '{"seq": 2, "st');
  assert.deepEqual(readEvents(path).map((e) => e.seq), [1]);
  events.emit("report", "done");
  assert.deepEqual(readEvents(path).map((e) => e.seq), [1, 2]);
}));

test("the summary folds counts, reasons, tasks and the rejection rate, and rebuilds a stale cache", () => withEvents((events, path) => {
  events.emit("task.implement", "stage_started", { task: "T1" });
  events.emit("task.implement", "accepted", { task: "T1", tokens: { in: 100, out: 40 } });
  events.emit("task.apply", "rejected", { task: "T1", reason: "edit.search_not_found" });
  events.emit("task.apply", "rejected", { task: "T1", reason: "edit.search_not_found" });
  events.emit("task.gates", "accepted", { task: "T1", ms: 500 });
  events.emit("task.commit", "done", { task: "T1", subject: "task" });
  events.emit("task.gather", "skipped", { task: "T2", subject: "task" });
  const s = summarize(path);
  assert.deepEqual(s.totals, { produced: 4, accepted: 2, rejected: 2, tokensIn: 100, tokensOut: 40, rejectionRate: 0.5, elapsedMs: 6000 });
  assert.deepEqual(s.reasons, { "edit.search_not_found": 2 });
  assert.deepEqual([s.tasks["T1"]?.status, s.tasks["T2"]?.status], ["done", "skipped"]);
  assert.equal(s.stages["task.gates"]?.ms, 500);
  assert.deepEqual(summarize(path), s, "read back from the cache");
  events.emit("report", "done");
  assert.equal(summarize(path).seq, 8);
}));

test("a blocked task that is retried goes back to running", () => withEvents((events, path) => {
  events.emit("task.implement", "blocked", { task: "T1", subject: "task", reason: "model.unavailable" });
  events.emit("task.implement", "stage_started", { task: "T1" });
  assert.equal(summarize(path).tasks["T1"]?.status, "running");
}));

test("a clock set back never gives a negative duration", () => withEvents((events, path, clock) => {
  events.emit("intake", "stage_started");
  clock.at -= 60_000;
  events.emit("report", "stage_finished");
  assert.equal(summarize(path).totals.elapsedMs, 0);
}));

test("the recorded run folds to known counts", () => {
  const f = fold(readEvents(FIXTURE));
  assert.equal(f.seq, 24);
  assert.deepEqual(f.totals, { produced: 12, accepted: 7, rejected: 5, tokensIn: 6100, tokensOut: 1300, rejectionRate: 0.4167, elapsedMs: 754_000 });
  assert.deepEqual(f.reasons, { "edit.search_not_found": 1, "gate.failed:typecheck": 1, "verify.refuted_by_code": 2, "verify.unseen_code": 1 });
  assert.deepEqual(f.stages["review.judge"], { started: 1, accepted: 2, rejected: 2, ms: 0 });
  assert.deepEqual(f.stages["task.gates"], { started: 2, accepted: 1, rejected: 1, ms: 41_000 });
  assert.deepEqual(f.tasks["T1"], { stage: "task.commit", status: "done", attempts: 2 });
  assert.deepEqual(f.tasks["T2"], { stage: "review.judge", status: "running", attempts: 1 });
  assert.deepEqual(readEvents(FIXTURE, 22).map((e) => e.seq), [23, 24]);
});

test("every reason code used in src has human text", () => {
  const used = walk(join(ROOT, "src")).filter((f) => f.endsWith(".ts")).flatMap((f) =>
    [...fs.readFileSync(join(ROOT, "src", f), "utf8").matchAll(/(?<!#log\()"((?:model|plan|edit|fix|verify|confirm|support|challenge|claim|agent|review)\.[a-z]+_[a-z_]+)"/g)].map((m) => m[1] ?? ""));
  const design = ["model.invalid_json", "model.schema_mismatch", "model.empty", "model.thinking_exhausted", "model.truncated", "model.context_overflow",
    "model.unavailable", "plan.too_many_files", "plan.missing_path", "plan.path_exists", "plan.protected_path", "plan.cycle", "plan.no_acceptance",
    "plan.too_large_for_context", "edit.search_not_found", "edit.search_ambiguous", "edit.undeclared_path", "edit.protected_path",
    "edit.outside_worktree", "edit.create_exists", "fix.same_errors_twice", "fix.rounds_exhausted", "claim.failed_checks", "verify.refuted_by_code",
    "verify.contradicted_by_docs", "verify.no_evidence", "verify.unseen_code", "verify.requires_type_violation", "verify.abstained",
    "support.docs_do_not_establish", "challenge.defence_holds", "confirm.test_passes", "confirm.test_not_writable"];
  for (const code of new Set([...design, ...used.filter((c) => !(STAGES as readonly string[]).includes(c)), ...REASON_TEXT.keys()])) {
    const text = reasonText(code);
    assert.ok(text !== "" && text !== code, code);
  }
  assert.equal(reasonText("gate.failed:typecheck"), "typecheck failed");
  assert.equal(reasonText("gate.skipped:e2e"), "e2e could not run");
  assert.throws(() => reasonText("made.up"), TypeError);
});
