// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { gateEnv } from "../../src/gates/env.ts";
import { parseGate } from "../../src/gates/gate.ts";
import { Runner } from "../../src/gates/runner.ts";
import { join, readJson } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { NODE, parallelTest as test, withDir, testClient } from "../support/helpers.ts";
import { type ChatBody, type Reply, textOf, withLlm } from "../support/fake-llm.ts";
import { type FixtureOptions, NO_FINDINGS, PRICE, type Ran, TAX, editReply, finish, replace, stepOf, systemOf, task, toolReply, withRun } from "../support/run-fixture.ts";

// Problems real runs had. A test file passes when price.ts doubles; the unrelated one always fails.
const RUNNER = `import * as fs from "node:fs";
const given = process.argv.slice(2);
const files = given.length > 0 ? given : fs.readdirSync("tests", { recursive: true }).map((f) => "tests/" + f.replaceAll("\\\\", "/")).filter((f) => f.endsWith(".spec.ts")).sort();
const price = fs.readFileSync("src/lib/price.ts", "utf8");
const failed = files.flatMap((f) => f.includes("unrelated") ? ["FAIL " + f + ": unrelated pre-existing failure"] : !fs.existsSync(f) ? ["FAIL " + f + ": file not found"]
  : price.includes("return n * 2;") ? [] : ["FAIL " + f + ": expected price to be doubled"]);
console.log(failed.length > 0 ? failed.join("\\n") : "PASS " + files.join(", "));
process.exitCode = failed.length > 0 ? 1 : 0;
`;
const MOTION = "tests/browser/motion.spec.ts";
const SETUP: FixtureOptions = { files: { "tools/test_runner.mjs": RUNNER, [MOTION]: "// existing acceptance test\n", "tests/unrelated.spec.ts": "// broken before\n" },
  gates: { unit: { argv: [NODE, "tools/test_runner.mjs", "{tests}"], scope: "tests", costRank: 4 } } };
const off = { top: { review: "off" } };
const PROOF = { acceptance: [{ kind: "test", path: MOTION, write: false, describe: "motion works" }] };
const fixMotion = task("T1", "Fix motion", [PRICE], PROOF);
const double = replace(PRICE, "  return n;", "  return n * 2;");
const unitOf = (r: Ran): Json | undefined => (readJson(join(r.store.taskDir("T1"), "gates-0.json")) as Json[]).find((g) => g["gate"] === "unit");

// The existing test was dropped from {tests}, and a failure as at baseline counted as proof.
test("an existing acceptance test that goes from red to green is proof", () => withRun([fixMotion], { ...SETUP, ...off, script: { "T1 implement": double } }, (r) => {
  assert.equal(r.tasks[0]?.status, "done");
  assert.ok(r.tasks[0]?.commit);
  assert.equal(unitOf(r)?.["status"], "passed");
  assert.ok((unitOf(r)?.["argv"] as string[]).includes(MOTION));
}));

test("one that stays red blocks the task", () => withRun([fixMotion], { ...SETUP, ...off, script: { "T1 implement": replace(PRICE, "  return n;", "  return n + 1;"), "T1 fix": replace(PRICE, "  return n + 1;", "  return n + 2;") } }, ({ tasks: [t] }) => {
  assert.deepEqual([t?.status, t?.commit ?? null], ["blocked", null]);
  assert.ok((t?.fixRounds ?? 0) >= 1, "it was sent to a fix round first");
}));

test("tests that failed before and are not part of the task do not block it", () => withRun([task("T1", "Raise the tax", [TAX])],
  { ...SETUP, ...off, always: ["unit"], script: { "T1 implement": replace(TAX, "export const rate = 0.2;", "export const rate = 0.25;") } }, (r) => assert.deepEqual([r.tasks[0]?.status, r.outcome.exitCode], ["done", 0])));

test("a light review still looks at a task whose check fails as before", () => withRun([task("T1", "Raise the tax", [TAX])], { top: { review: "light" },
  files: { [PRICE]: "export function price(n: number): number {\n  return n; // BROKEN\n}\n" }, script: { "T1 implement": replace(TAX, "export const rate = 0.2;", "export const rate = 0.25;") } }, (r) => {
  assert.equal(r.tasks[0]?.status, "done");
  assert.ok(!r.events.some((e) => e.task === "T1" && e.stage === "review.discover" && e.kind === "skipped"));
}));

const agent = (steps: Reply[]) => {
  let i = 0;
  return (b: ChatBody): Reply => (stepOf(b) === "agent" ? steps[Math.min(i++, steps.length - 1)]! : NO_FINDINGS);
};
const change = (text: string): Reply => toolReply("edit_file", { path: PRICE, search: "  return n;", replace: text });
test("agent mode: the existing test must turn green", () => withRun([fixMotion], { ...SETUP, top: { review: "off", mode: "agent" }, chat: agent([change("  return n * 2;"), toolReply("run_gate", { name: "unit" }), finish()]) }, (r) => {
  assert.equal(r.tasks[0]?.status, "done");
  assert.ok((unitOf(r)?.["argv"] as string[]).includes(MOTION));
}));
test("agent mode: a test left red blocks the task", () => withRun([fixMotion], { ...SETUP, top: { review: "off", mode: "agent", agent: { maxRounds: 1 } }, chat: agent([change("  return n + 1;"), finish("Tried.")]) },
  (r) => assert.equal(r.tasks[0]?.status, "blocked")));

test("without files the whole suite runs, with its own command when it has one", () => withDir(async (root) => {
  const runner = new Runner(root, gateEnv(process.env));
  const echo = [NODE, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--"];
  const plain = await runner.run(parseGate("unit", { argv: [...echo, "{tests}"], scope: "tests" }, "g"), { tests: [] });
  assert.deepEqual([plain.status, plain.argv], ["passed", echo]);
  const own = parseGate("unit", { argv: [...echo, "--files", "{tests}"], suiteArgv: echo, scope: "tests" }, "g");
  assert.deepEqual([(await runner.run(own, { tests: [] })).argv, (await runner.run(own, { tests: ["tests/a.spec.ts"] })).argv], [echo, [...echo, "--files", "tests/a.spec.ts"]]);
}));

const both = [{ op: "replace", path: PRICE, search: "  return n;", replace: "  return n * 2;" }, { op: "replace", path: TAX, search: "export const rate = 0.2;", replace: "export const rate = 0.25;" }];
const stray = { op: "create", path: MOTION, content: "// oops\n" };
test("a retry may drop the refused edit and keep the others", () => withRun([task("T1", "Update price and tax", [PRICE, TAX], PROOF)], { ...SETUP, ...off, script: { "T1 implement": editReply(...both, stray), "T1 retry": editReply() } }, (r) => {
  assert.equal(r.tasks[0]?.status, "done");
  assert.ok(r.read(PRICE).includes("return n * 2;") && r.read(TAX).includes("rate = 0.25;"));
  const system = systemOf(r.llm.chats[0]!);
  assert.match(system, /already exists.*must pass.*not create or edit/i);
  assert.ok(system.includes(MOTION));
}));

test("a task blocked on a refused edit still saves its good ones", () => withRun([task("T1", "Update price and tax", [PRICE, TAX])], { ...SETUP, ...off,
  script: { "T1 implement": editReply(...both, stray), "T1 retry": editReply({ op: "create", path: "tests/browser/other.spec.ts", content: "// still undeclared\n" }) } }, (r) => {
  assert.equal(r.tasks[0]?.status, "blocked");
  const patch = fs.readFileSync(join(r.store.taskDir("T1"), "blocked.patch"), "utf8");
  assert.ok(patch.includes("return n * 2;") && patch.includes("rate = 0.25;"));
}));

test("thinking set to none or to no tokens is off from the first request", () => withDir((dir) => withLlm({}, async (llm) => {
  for (const thinking of [{ control: "probe", effort: "none" }, { control: "probe", effort: "low", budgetTokens: 0 }]) {
    await testClient(llm.baseUrl, dir, { profile: { thinking } }).complete("implementer", { system: "s", user: "u" }, { label: "T1.implement" });
    assert.deepEqual(llm.chats.at(-1)?.["chat_template_kwargs"], { enable_thinking: false }, textOf(llm.chats[0]?.messages[0]));
  }
})));
