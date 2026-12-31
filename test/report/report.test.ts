// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join, writeJson } from "../../src/fsx.ts";
import { renderReport, writeReport } from "../../src/report/render.ts";
import { loadRun } from "../../src/report/sources.ts";
import { isSettled, renderStatus, statusJson } from "../../src/report/status.ts";
import type { Json } from "../../src/parse.ts";
import { Events, type Stage } from "../../src/state/events.ts";
import { reasonText } from "../../src/state/reasons.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { parallelTest, withDir } from "../support/helpers.ts";
import { DONE, REVIEW_SETUP, claim, concede, confirmTest, discovery, json, verdict } from "../support/review-fixture.ts";
import { PRICE, TAX, replace, task, withRun } from "../support/run-fixture.ts";

/** @returns the part of a report below a heading */
function section(report: string, name: string): string {
  const lines = report.split("\n");
  const start = lines.findIndex((l) => l.replace(/^#+ /, "") === name && l.startsWith("#"));
  assert.ok(start >= 0, `no section ${name}`);
  const end = lines.findIndex((l, i) => i > start && /^##+ /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}
const withStore = (id: string, body: (store: RunStore, emit: Events) => void) => withDir((tmp) => {
  const store = new RunStore(join(tmp, "runs"), id);
  body(store, new Events(store.eventsPath, id));
});

const QUOTE = "return n * 2;";
const CLAIM = claim(PRICE, 2, "Prices are not rounded | to cents\n## so fractional amounts <b>reach</b> the page.", QUOTE);
const WEAK = claim(PRICE, 2, "Doubling may overflow for huge prices.", QUOTE);

parallelTest("the report starts in plain words, and only confirmed claims are findings (I8)", () => withRun([task("T1", "Double | the price", [PRICE])], { ...REVIEW_SETUP, script: {
  "T1 implement": replace(PRICE, "  return n;", "  return n * 2;"), "T1R1 implement": replace(PRICE, "  return n * 2;", "  return Math.round(n * 2 * 100) / 100;"),
  review: [discovery([CLAIM, WEAK]), discovery([])], verify: [DONE, json({ verdicts: [verdict(1, QUOTE), verdict(2, QUOTE)] })],
  challenge: [DONE, concede("price(0.333) returns 0.666, not 0.67.")],
  confirm: [confirmTest("tests/harness-confirm-T1-C1.test.txt", `expect_includes ${PRICE} Math.round\n`), confirmTest("tests/harness-confirm-T1-C2.test.txt", `expect_includes ${PRICE} n * 2\n`)],
} }, ({ outcome, store }) => {
  assert.equal(outcome.exitCode, 0);
  const report = fs.readFileSync(store.reportPath, "utf8");
  assert.ok(report.indexOf("## What was made") < report.indexOf("## Technical details"));
  assert.ok(section(report, "What was made").includes("- Double \\| the price"));
  assert.match(section(report, "Technical details"), /- Status: \*\*done\*\* \(exit code 0\)/);
  assert.match(section(report, "Tasks"), /\| T1 \| Double \\\| the price \| done \| `[0-9a-f]{7}` \| 0 \| typecheck passed \|/, "titles cannot add table cells");
  assert.match(section(report, "Tasks"), /\| T1R1 \| .* \| done \|/);
  const findings = section(report, "Findings");
  for (const part of [`\`${PRICE}:2\``, "test `tests/harness-confirm-T1-C1.test.txt`", "Prices are not rounded \\| to cents ## so fractional amounts &lt;b&gt;reach&lt;/b&gt; the page."]) assert.ok(findings.includes(part), part);
  assert.ok(!findings.includes("overflow"), "I8: an unconfirmed claim is never a finding");
  assert.ok(section(report, "Questions").includes(`Unconfirmed claim (T1, \`${PRICE}:2\`, confirming test passes): Doubling may overflow`));
  assert.doesNotMatch(report, /^## so fractional/m, "model text cannot add headings");
  assert.match(section(report, "Cost"), /\| reviewer \| default \| \d+ \| \d+ \| \d+ \| (\d+|-) \|/);
  assert.ok(section(report, "Cost").includes("Models: `test-model`"));
  assert.match(section(report, "Checks against the baseline"), /\| unit \| passed \| passed \(pass\) \|/);
}));

const broken = replace(PRICE, "  return n;", "  return n * 2; // BROKEN 4");
parallelTest("blocked tasks say why, in the report and in the status", () => withRun([task("T1", "Double", [PRICE]), task("T2", "Tax", [TAX], { dependsOn: ["T1"] })],
  { script: { "T1 implement": broken, "T1 fix": replace(PRICE, "BROKEN 4", "BROKEN 4") } }, ({ store }) => {
    const report = fs.readFileSync(store.reportPath, "utf8");
    assert.match(section(report, "What is left"), /- Double \(it could not pass your project's checks\)\n- Tax \(it waits for a piece that was not finished\)/);
    const blocked = section(report, "Blocked tasks");
    assert.ok(blocked.includes(`- **T1**: ${reasonText("fix.same_errors_twice")}. Patch: \`tasks/T1/blocked.patch\`.`), blocked);
    assert.ok(blocked.includes(`  - typecheck: \`${PRICE}:2\` Value 4 is not a number.`), blocked);
    assert.match(section(report, "Rejected model output"), /\| \d+ \| typecheck failed \| `gate\.failed:typecheck` \| task\.gates \|/);
    assert.match(section(report, "Technical details"), /\*\*failed\*\* \(exit code 1\)/);
    const text = renderStatus(store);
    assert.match(text, /^Run r1 · failed · \d+s · \d+(\.\d+K?)?K? tok$/m);
    assert.match(text, /^Plan ✓ ── Tasks 2\/2 ✓ ── Integration ✓ ── Final review ○ ── Report ✓$/m);
    assert.match(text, /^T1    Double\s+✕ blocked: .+ \(tasks\/T1\/blocked\.patch\)$/m);
    assert.match(text, /^T2    Tax\s+↷ skipped: depends on T1/m);
    assert.match(text, /^Outputs  \d+ produced · \d+ accepted · \d+ rejected \(\d+%\)$/m);
    assert.match(text, /^\s+\d+  typecheck failed\s+task\.gates$/m);
  }));

// What a reader must know before trusting the numbers comes first. A run with none of these has no such section.
test("Read this first says what the numbers do not show", () => withStore("r20261020-120000-abcd", (store, events) => {
  const written = (run: Json): string => {
    store.writeRun(run);
    writeReport(store);
    return fs.readFileSync(store.reportPath, "utf8");
  };
  writeJson(store.baselinePath, { lint: { gate: "lint", status: "skipped", reason: "tool not installed: eslint" }, typecheck: { gate: "typecheck", status: "passed" } });
  events.emit("intake", "accepted", { subject: "identity", detail: "the config changed since the run started; the rest of the run uses the new one" });
  const report = written({ status: "stopped", review: "off" });
  const first = section(report, "Read this first");
  for (const part of ["- **Stopped early:** the tasks not done yet are listed below; `harness resume r20261020-120000-abcd` continues the run.",
    "- **Check not run:** `lint` could not run (tool not installed: eslint), so nothing in this run was checked by it.", "- **No review:** review was off (`review: off`)",
    "- **Changed mid-run:** the config changed since the run started"]) assert.ok(first.includes(part), part);
  assert.ok(!first.includes("typecheck") && report.indexOf("## Read this first") < report.indexOf("### Tasks"));
  writeJson(store.baselinePath, {});
  fs.writeFileSync(store.eventsPath, "");
  assert.ok(!written({ status: "done", review: "full" }).includes("## Read this first"), "nothing to say, no section");
  const failed = section(written({ status: "failed", error: "planning failed: no JSON\n## injected", review: "light" }), "Read this first");
  assert.ok(failed.includes("- **Run failed:** planning failed: no JSON ## injected") && failed.includes("- **Light review:**"));
}));

test("a run without a plan, and a status that stays plain text", () => withStore("r20261021-120000-abcd", (store, events) => {
  store.writeRun({ status: "running", questions: ["Use <b>bold</b>?"] });
  writeJson(store.baselinePath, { e2e: { gate: "e2e", status: "timeout", reason: "timed out" } });
  for (const stage of ["task.apply", "plan"] as const) events.emit(stage, "rejected", { reason: "model.invalid_json" });
  const md = renderReport(loadRun(store));
  for (const part of ["**Check not run:** `e2e` timed out", "No plan has been made yet.", "Wait for the build to finish.", "task.apply, plan"]) assert.ok(md.includes(part), part);
  const status = renderStatus(store);
  assert.ok(status.includes("Question: Use <b>bold</b>?") && status.includes("task.apply, plan"));
  assert.equal(statusJson(store)["status"], "running");
  fs.writeFileSync(store.lockPath, JSON.stringify({ pid: 999_999_999 }));
  assert.ok(isSettled(store), "a run whose process is gone does not change any more");
}));

test("a running task shows its steps", () => withStore("r1", (store, events) => {
  store.writeRun({ status: "running" });
  writeJson(store.planPath, { tasks: [task("T1", "Card", [PRICE]), task("T2", "Page", [PRICE], { dependsOn: ["T1"] })] });
  store.writeTaskState("T1", { id: "T1", state: "reviewing", fixRounds: 1 });
  const stages: Stage[] = ["task.gather", "task.implement", "task.apply", "task.gates", "task.fix", "review.discover", "review.verify", "review.challenge"];
  for (const stage of stages) events.emit(stage, "stage_started", { task: "T1", attempt: 2 });
  const text = renderStatus(store);
  assert.match(text, /^T1    Card\s+● review › challenge   \(attempt 2\)$/m);
  assert.ok(text.includes("gather ✓ implement ✓ apply ✓ gates ✓ fix ✓ review: discover ✓ verify ✓ judge ○ support ○ challenge ● confirm-test ○"), text);
  assert.match(text, /^T2    Page\s+○ waiting on T1$/m);
  assert.equal(isSettled(store), false);
}));

test("open request.gap claims change What is left without turning into defects, and say not checked", () => withStore("r20261022-120000-abcd", (store) => {
  store.writeRun({ status: "done", exitCode: 0, defects: [] });
  writeJson(store.planPath, { tasks: [task("T1", "Helper", [PRICE])] });
  store.writeTaskState("T1", { id: "T1", state: "done", commit: "abcdef123456", fixRounds: 0 });
  const withoutOpen = renderReport(loadRun(store));
  assert.ok(section(withoutOpen, "What is left").includes("- Nothing: every piece of the plan is finished."));

  const questions = Array.from({ length: 6 }, (_, i) => ({
    id: `G${i + 1}`, file: PRICE, line: 2 + i, severity: "high",
    problem: `The request asks for this and the change does not do it: Requirement ${i + 1}.`,
    outcome: "accept", reason: "confirm.test_not_writable", reasons: ["no test gate"], foundBy: ["request-check"],
    citations: [], claimReason: "request.gap", detail: "confirm.no_gate: the stack has no runnable test gate",
  }));
  writeJson(store.finalReviewPath, { summary: "", findings: [], questions, abstained: [], rejected: [], suspicious: [], failures: [] });
  const withOpen = renderReport(loadRun(store));
  const left = section(withOpen, "What is left");
  assert.ok(!left.includes("Nothing: every piece of the plan is finished."));
  assert.ok(left.includes("The review is not sure that 6 points of the request are done, and could not test it (the project has no test command)."));
  assert.ok(!/\b(?:missing|wrong)\b/i.test(left), `expected neutral 'not checked' wording, got: ${left}`);
  assert.equal(left.split("\n").filter((l) => l.startsWith("- Not checked (")).length, 5, "at most 5 point lines shown");
  assert.ok(section(withOpen, "Findings").includes("No verified findings."));
  assert.match(section(withOpen, "Technical details"), /- Status: \*\*done\*\* \(exit code 0\)/);

  // A test that was written and passed did check the point.
  writeJson(store.finalReviewPath, { summary: "", findings: [], questions: questions.map((q) => ({ ...q, reason: "confirm.test_passes", detail: "confirm.test_passes: the test passes" })), abstained: [], rejected: [], suspicious: [], failures: [] });
  assert.ok(section(renderReport(loadRun(store)), "What is left").includes("- Nothing: every piece of the plan is finished."));
}));
