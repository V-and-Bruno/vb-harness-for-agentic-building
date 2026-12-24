// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../../src/config.ts";
import type { Json } from "../../src/parse.ts";
import { COMMIT_TYPES, parsePlan } from "../../src/plan/plan.ts";
import { type CommitTask, DEFAULT_TRAILER, buildCommitMessage, commitMatchesTask, commitSubject } from "../../src/task/commit-message.ts";

const task = (over: Partial<CommitTask> = {}): CommitTask => ({ id: "T1", title: "Add the Badge component", type: null, ...over });
const build = (t: CommitTask, template = DEFAULT_TRAILER, gates = ["typecheck", "build"]) => buildCommitMessage({ task: t, template, model: "some-model", version: "9.9.9", gates });

test("the subject is conventional when the plan gives a type", () => {
  assert.equal(build(task()), "T1: Add the Badge component\n\nGates passed: typecheck, build\nHarness-Task: T1");
  assert.equal(build(task({ type: "feat" })), "feat: add the Badge component\n\nGates passed: typecheck, build\nHarness-Task: T1");
  assert.equal(commitSubject(task({ type: "docs", title: "README setup steps" })), "docs: README setup steps", "an acronym keeps its case");
  assert.equal(commitSubject(task({ type: "fix", title: "Fix: Prices are rounded" })), "fix: prices are rounded", "the type is not doubled");
});

test("the trailer fills its placeholders", () => {
  const last = (template: string, gates?: string[]) => build(task({ type: "fix" }), template, gates).split("\n").slice(-2);
  assert.deepEqual(last("Commit by {model} from vb-harness {version}. {checks} checks passed ({gates})"), ["Commit by some-model from vb-harness 9.9.9. 2 checks passed (typecheck, build)", "Harness-Task: T1"]);
  assert.equal(last("{checks} checks passed, {checks} gates ran", ["typecheck"])[0], "1 check passed, 1 gate ran");
  assert.equal(last("{checks} checks passed", [])[0], "0 checks passed");
  const config = (commit: Json) => parseConfig({ profiles: { default: { baseUrl: "http://127.0.0.1:8080/v1" } }, ...commit }).commitTrailer;
  assert.deepEqual([config({}), config({ commit: { trailer: "By {model}" } })], [DEFAULT_TRAILER, "By {model}"]);
  for (const bad of [{ trailer: "{token}" }, { author: "x" }]) assert.throws(() => config({ commit: bad }), { name: "ParseError" });
});

test("a commit is matched to its task by trailer, then by subject", () => {
  const t = task({ type: "feat" });
  const subject = commitSubject(t);
  assert.ok(commitMatchesTask(build(t), subject, t));
  assert.ok(!commitMatchesTask(build(t), subject, { ...t, id: "T2" }), "the same subject from another task");
  assert.ok(commitMatchesTask("T1: legacy", "T1: legacy", t) && commitMatchesTask(subject, subject, t));
  assert.ok(!commitMatchesTask("feat: other", "feat: other", t));
});

test("a plan keeps a known commit type and refuses another", () => {
  const type = (value: string) => parsePlan({ tasks: [{ id: "T1", title: "x", intent: "x", files: { create: ["a.ts"] }, acceptance: [{ kind: "gate", gate: "build" }], type: value }] }).tasks[0]?.type;
  for (const known of COMMIT_TYPES) assert.equal(type(known), known);
  assert.throws(() => type("feature"), { name: "ParseError" });
});
