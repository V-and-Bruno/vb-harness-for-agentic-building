// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../src/fsx.ts";
import type { Json } from "../src/parse.ts";
import type { GoOptions, Pipeline, RunResult, StartOptions } from "../src/pipeline.ts";
import { overview } from "../src/plan/overview.ts";
import { parsePlan } from "../src/plan/plan.ts";
import { foldInspections } from "../src/plan/planner.ts";
import { RepoMap } from "../src/repo/map.ts";
import { fold, readEvents } from "../src/state/events.ts";
import { acquireLock } from "../src/state/lock.ts";
import type { RunStore } from "../src/state/run-store.ts";
import { type ChatBody, error, ok } from "./support/fake-llm.ts";
import { git, parallelTest as test, withDir, writeFiles } from "./support/helpers.ts";
import { DOUBLED, FILES, type Fixture, type FixtureOptions, PRICE, TAX, lastOf, pipelineFor, planReply, replace, stepOf, storeOf, systemOf, task, withFixture } from "./support/run-fixture.ts";

const DOUBLE = replace(PRICE, "  return n;", "  return n * 2;");
const T1 = task("T1", "Double the price", [PRICE]);

interface P extends Fixture {
  pipeline: Pipeline;
  start(o?: Partial<StartOptions>): Promise<RunResult>;
  asked(step: string): ChatBody[];
  store(r: RunResult): RunStore;
}
const withPipeline = (o: FixtureOptions, body: (p: P) => Promise<void>): Promise<void> => withFixture(o, (f) => {
  const pipeline = pipelineFor(f);
  return body({ ...f, pipeline, start: (s = {}) => pipeline.start({ repo: f.repo, request: "Make the price double.", ...s }),
    asked: (step) => f.llm.chats.filter((b) => stepOf(b) === step), store: (r) => storeOf(f, r.runId) });
});
const built = { plan: planReply([T1]), "T1 implement": DOUBLE };
const status = (r: RunResult): unknown[] => [r.exitCode, r.status];

test("a request is planned and built, and the prompts show what the repository has", () => withPipeline(
  { script: built, files: { "package.json": '{"name": "site", "dependencies": {"astro": "^7.3.2"}, "devDependencies": {"vitest": "^4.1.0"}}\n' } }, async (p) => {
    const r = await p.start({ request: "Make the price double. The factor is exactly 2." });
    assert.deepEqual([...status(r), r.outcome?.tasks[0]?.status], [0, "done", "done"]);
    const planner = lastOf(p.asked("plan")[0]!);
    assert.ok(planner.includes("Make the price double."));
    assert.match(planner, /<untrusted-data id="[0-9a-f]+">\n.*src\/lib\/price\.ts \(\d+ bytes\)/s, "the file list is fenced");
    assert.ok(planner.includes("File src/lib/price.ts:"), "files named like the request are included");
    assert.match(planner, /Installed packages \(from package\.json; plan only with these, never an install\):\n<untrusted-data id="[0-9a-f]+">\nastro \^7\.3\.2\nvitest \^4\.1\.0 \(dev\)/);
    assert.match(lastOf(p.asked("T1 implement")[0]!), /Take exact values, names and text from it[\s\S]*?\n<untrusted-data id="[0-9a-f]+">\nMake the price double\. The factor is exactly 2\./);
    assert.equal(p.store(r).readRequest(), "Make the price double. The factor is exactly 2.");
  }));

test("a dependency the planner left out is added without asking again", () => withPipeline({ script: { plan: planReply([
  task("T1", "Add the helper", { create: ["src/lib/helper.ts"] }), task("T2", "Use the helper", { modify: [PRICE], read: ["src/lib/helper.ts"] })]) } }, async (p) => {
  const r = await p.start({ planOnly: true });
  const plan = JSON.parse(fs.readFileSync(r.planPath!, "utf8")) as { tasks: Json[] };
  assert.deepEqual(plan.tasks[1]?.["dependsOn"], ["T1"]);
  assert.equal(p.asked("plan").length, 1);
}));

test("a plan reply that cannot be used is asked for again, then fails the run with the reason", async () => {
  const broken = ok('{"tasks": [ {"id": "T1",, }');
  await withPipeline({ script: { ...built, plan: [broken, broken, planReply([T1])] } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [0, "done"]);
    assert.match(readEvents(p.store(r).eventsPath).find((e) => e.stage === "plan" && e.kind === "retried")?.detail ?? "", /replan 1: the reply could not be used \(model\./);
    assert.ok(lastOf(p.asked("plan")[2]!).includes("Your previous reply could not be used"));
  });
  await withPipeline({ script: { plan: ok("not json at all") } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [1, "failed"]);
    assert.match(r.error ?? "", /^planning failed: /);
    assert.deepEqual([p.store(r).readRun()["status"], p.store(r).readRun()["exitCode"]], ["failed", 1]);
  });
  await withPipeline({ script: { ...built, plan: [error(502, "structured output was incomplete (finish_reason=length)"), planReply([T1])] } }, async (p) => {
    const events = readEvents(p.store(await p.start()).eventsPath);
    const rejected = events.filter((e) => e.kind === "rejected");
    assert.deepEqual(rejected.map((e) => [e.stage, e.reason, e.subject]), [["plan", "model.truncated", "plan0"]]);
    assert.match(rejected[0]?.detail ?? "", /retried with thinking off/);
    assert.deepEqual([fold(events).reasons["model.truncated"], fold(events).stages["plan"]?.rejected], [1, 1]);
  });
});

const RED = { ...FILES, [TAX]: "export const rate = 0.2; // BROKEN\n" };
test("checks that already fail are reported, and can stop the run before any model call", async () => {
  await withPipeline({ script: built, files: RED }, async (p) => {
    const r = await p.start();
    assert.equal(r.status, "done", "tasks are judged on new problems only");
    assert.deepEqual(p.store(r).readRun()["baselineFailing"], ["typecheck"]);
    assert.match(readEvents(p.store(r).eventsPath).find((e) => e.stage === "intake" && e.reason === "gate.failed:typecheck")?.detail ?? "", /fails before the run \(1 problems?\)/);
    assert.match(fs.readFileSync(p.store(r).reportPath, "utf8"), /typecheck.*already failed before/);
  });
  await withPipeline({ files: RED, top: { requireGreenBaseline: true } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [2, "failed"]);
    assert.match(r.error ?? "", /already fail before any change.*:\n- typecheck: src\/lib\/tax\.ts:1: Type/s);
    assert.match(r.error ?? "", /choose Balanced/);
    assert.equal(p.llm.chats.length, 0);
    const given = await p.start({ request: null, plan: { tasks: [T1] } });
    assert.ok(given.planPath !== null && fs.existsSync(given.planPath), "the given plan was kept");
    assert.ok(!fs.existsSync(String(p.store(given).readRun()["worktree"])), "the working copy is removed");
  });
});

test("a check that cannot run here is not offered to the planner", () => {
  const onUnit = { ...T1, acceptance: [{ kind: "gate", gate: "unit" }] };
  return withPipeline({ gates: { unit: { argv: [`harness-test-no-such-tool-${process.pid}`], scope: "tests", costRank: 4 } }, script: { ...built, plan: [planReply([onUnit]), planReply([T1])] } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [0, "done"]);
    const system = systemOf(p.asked("plan")[0]!);
    assert.match(system, /Gates: typecheck, build\./);
    assert.ok(system.includes('never "test"'), "unit was the only test check");
    assert.equal(p.asked("plan").length, 1, "a check that is not there costs no second plan");
    const events = readEvents(p.store(r).eventsPath);
    assert.match(events.find((e) => e.subject === "checks filled in")?.detail ?? "", /^T1: proven by /);
    const skipped = events.find((e) => e.stage === "integration" && e.subject === "unit");
    assert.equal(skipped?.kind, "skipped");
    assert.match(skipped?.detail ?? "", /could not run at baseline either: command not found/);
  });
});

test("failed plan checks are fed back, up to a limit, and then the user gets the plan", async () => {
  await withPipeline({ script: { ...built, plan: [planReply([{ ...T1, files: { modify: ["src/lib/missing.ts"] } }]), planReply([T1])] } }, async (p) => {
    const r = await p.start();
    assert.equal(r.exitCode, 0);
    assert.match(lastOf(p.asked("plan")[1]!), /It failed these checks:\n<untrusted-data id="[0-9a-f]+">\n- T1: src\/lib\/missing.ts does not exist/);
    assert.ok(readEvents(p.store(r).eventsPath).some((e) => e.reason === "plan.missing_path"));
  });
  await withPipeline({ script: { plan: planReply([{ ...T1, files: { modify: ["src/lib/missing.ts"] } }]) } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [1, "plan_rejected"]);
    assert.equal(p.asked("plan").length, 1 + 2, "the first plan and maxReplanRounds replans");
    assert.deepEqual(r.issues.map((i) => i.reason), ["plan.missing_path"]);
    assert.ok(fs.existsSync(r.planPath!));
    assert.equal(p.llm.chats.length, 3, "nothing is built from a rejected plan");
  });
});

test("a plan without tasks is never a finished run", async () => {
  await withPipeline({ script: { ...built, plan: [planReply([]), planReply([T1])] } }, async (p) => {
    assert.deepEqual(status(await p.start()), [0, "done"]);
    assert.match(lastOf(p.asked("plan")[1]!), /The plan has no tasks, so nothing would change/);
  });
  await withPipeline({ script: { plan: planReply([], [{ text: "Which file is it?", blocking: false }]) } }, async (p) => {
    const r = await p.start();
    assert.deepEqual(status(r), [1, "plan_rejected"]);
    assert.deepEqual(r.issues.map((i) => i.reason), ["plan.empty"]);
  });
  await withPipeline({ script: { plan: planReply([], [{ text: "Which currency?", blocking: true }]) } }, async (p) => {
    assert.equal(status(await p.start())[1], "waiting", "a question it cannot go on without is a reason");
  });
});

test("tasks that only read are folded into the tasks that write", () => {
  const base = { title: "T", acceptance: [{ kind: "gate", gate: "typecheck" }] };
  const seen: string[] = [];
  const folded = (tasks: Json[]) => foldInspections(parsePlan({ tasks }), (d) => void seen.push(d)).tasks;
  const look = { ...base, id: "T1", intent: "Find why PATH is lost.", files: { read: ["lib/env.rb", "test/a.rb"] } };
  const out = folded([look, { ...base, id: "T2", intent: "Fix the test.", dependsOn: ["T1"], files: { modify: ["test/a.rb"] } },
    { ...base, id: "T3", intent: "Docs.", dependsOn: ["T2"], files: { modify: ["README.md"] } }]);
  assert.deepEqual(out.map((t) => [t.id, t.dependsOn]), [["T2", []], ["T3", ["T2"]]]);
  assert.deepEqual([out[0]?.files.read, out[0]?.intent], [["lib/env.rb"], "Fix the test.\nFirst: Find why PATH is lost."]);
  assert.deepEqual(seen, ["T1 -> T2"]);
  assert.deepEqual(folded([look]).map((t) => t.id), ["T1"], "a plan where nothing writes is left for the checks");
  const fan = folded([{ ...base, id: "T0", intent: "Read config.", files: { read: ["config.json"] }, acceptance: [{ kind: "assert", text: "config checked" }] },
    { ...base, id: "T1", intent: "Read price.", dependsOn: ["T0"], files: { read: ["price.ts"] } },
    { ...base, id: "T2", intent: "Edit A.", dependsOn: ["T1"], files: { modify: ["a.ts"] } }, { ...base, id: "T3", intent: "Edit B.", dependsOn: ["T1"], files: { modify: ["b.ts"] } }]);
  assert.deepEqual(fan.map((t) => t.id), ["T2", "T3"]);
  for (const t of fan) {
    assert.deepEqual([t.dependsOn, t.files.read.toSorted()], [[], ["config.json", "price.ts"]]);
    assert.ok(t.intent.includes("First: Read config."));
    assert.ok(t.acceptance.some((a) => a.kind === "assert" && a.text === "config checked"));
  }
});

test("the overview ranks files named in the request and reads every manifest", () => withDir(async (dir) => {
  writeFiles(dir, { "src/api/index.ts": "export const x = 1;\n", "src/notes.ts": "export const api = 1;\n",
    "package.json": JSON.stringify({ peerDependencies: { react: "^19.0.0" } }), Gemfile: 'gem "minitest", "~> 5.0"\n' });
  const parts = await overview({ root: dir, request: "Update the api endpoint", budget: 10_000, protectedPaths: [], map: new RepoMap(dir), nonce: "abc" });
  const text = parts.join("\n");
  for (const wanted of ["react ^19.0.0 (peer)", "minitest ~> 5.0", "File src/api/index.ts:"]) assert.ok(text.includes(wanted), text);
  assert.ok(parts[0]?.includes("Files in the repository:"));
}));

test("a plan that names no check is told so where tests run, and gets the project's checks in the end", () => withPipeline(
  { gates: { unit: { argv: ["node", "-e", "0"], scope: "tests", costRank: 4 } }, script: { ...built, plan: planReply([{ ...T1, acceptance: [{ kind: "assert", text: "looks fine" }] }]) } }, async (p) => {
    const r = await p.start();
    assert.deepEqual([...status(r), p.asked("plan").length], [0, "done", 1 + 2]);
    const reasons = readEvents(p.store(r).eventsPath).filter((e) => e.stage === "plan.check" && e.kind === "rejected").map((e) => e.reason);
    assert.deepEqual(reasons, ["plan.no_acceptance", "plan.no_acceptance"]);
  }));

test("questions that block pause the run until they are answered", () => withPipeline(
  { script: { ...built, plan: [planReply([T1], [{ text: "Which currency?", blocking: true }, { text: "Round up?", blocking: false }]), planReply([T1])] } }, async (p) => {
    const r = await p.start({ request: "Show prices." });
    assert.deepEqual([...status(r), r.questions, p.pipeline.questions(r.runId)], [3, "waiting", ["Which currency?"], ["Which currency?"]]);
    assert.equal((await p.pipeline.resume(r.runId)).exitCode, 3, "resume waits for the answers");
    await assert.rejects(async () => p.pipeline.answer(r.runId, ["USD", "extra"]), { name: "ConfigError" });
    assert.deepEqual(status(await p.pipeline.answer(r.runId, ["USD"])), [0, "done"]);
    assert.match(lastOf(p.asked("plan").at(-1)!), /Answers to your earlier questions:\n<untrusted-data id="[0-9a-f]+">\nQ: Which currency\?\nA: USD/);
    await assert.rejects(async () => p.pipeline.answer(r.runId, ["again"]), { name: "ConfigError" });
  }));

test("a question that was answered is sent back to the planner, and the build goes on", () => withPipeline(
  { script: { ...built, plan: [planReply([], [{ text: "Which currency?", blocking: true }]), planReply([], [{ text: "which  currency", blocking: true }]), planReply([T1])] } }, async (p) => {
    const r = await p.start({ request: "Show prices." });
    assert.deepEqual(status(await p.pipeline.answer(r.runId, ["USD"])), [0, "done"]);
    assert.match(lastOf(p.asked("plan").at(-1)!), /already answered .*do not ask it again/);
  }));

test("a planner that asks whatever it is told loses no build: the user is asked once more", () => withPipeline(
  { script: { ...built, plan: planReply([], [{ text: "Which currency?", blocking: true }]) } }, async (p) => {
    const r = await p.start({ request: "Show prices." });
    const again = await p.pipeline.answer(r.runId, ["USD"]);
    assert.deepEqual([...status(again), again.questions], [3, "waiting", ["Which currency?"]]);
  }));

test("stop before the first task ends the run without a question, and resume goes on", () => withPipeline(
  { script: { ...built, plan: [planReply([T1], [{ text: "Which currency?", blocking: true }]), planReply([T1])] } }, async (p) => {
    const early = await p.start({ request: "Show prices.", stop: () => true });
    assert.deepEqual([...status(early), p.asked("plan").length], [2, "stopped", 0], "no model was asked");
    const asked = await p.start({ request: "Show prices.", stop: () => p.asked("plan").length > 0 });
    assert.deepEqual([...status(asked), asked.questions], [2, "stopped", []]);
    assert.deepEqual(status(await p.pipeline.resume(asked.runId)), [3, "waiting"], "now the question comes");
    assert.deepEqual(status(await p.pipeline.answer(asked.runId, ["USD"], { stop: () => true })), [2, "stopped"]);
    assert.deepEqual(status(await p.pipeline.resume(asked.runId)), [0, "done"], "planned again, with the answer");
  }));

test("a plan can be edited before it is built", () => withPipeline({ script: built }, async (p) => {
  const r = await p.start({ planOnly: true });
  assert.deepEqual([...status(r), p.asked("T1 implement").length], [0, "planned", 0]);
  fs.writeFileSync(r.planPath!, fs.readFileSync(r.planPath!, "utf8").replace("Double the price", "Double the price, edited"));
  assert.equal((await p.pipeline.resume(r.runId)).exitCode, 0);
  assert.ok(lastOf(p.asked("T1 implement")[0]!).includes("T1: Double the price, edited"));
}));

/** A planned run that stopped while T1 was in a state, with the working copy as that state leaves it. */
async function interrupted(p: P, state: string | null, change: (dir: string) => unknown = () => {}, extra: Json = {}): Promise<{ r: RunResult; s: RunStore; dir: string }> {
  const r = await p.start({ request: null, plan: { tasks: [T1] }, planOnly: true });
  const s = p.store(r);
  s.updateRun({ status: "running", planOnly: false });
  const dir = String(s.readRun()["worktree"]);
  await change(dir);
  if (state !== null) s.writeTaskState("T1", { id: "T1", state, fixRounds: 0, touched: [PRICE], created: [], ...extra });
  return { r, s, dir };
}
const commits = async (p: P, dir: string): Promise<string[]> => (await git(dir, p.env, "log", "--format=%s", "main..HEAD")).trim().split("\n");

for (const state of [null, "pending", "gathering", "implementing", "applying"]) {
  test(`resume from ${state ?? "no state"} starts the task over`, () => withPipeline({ script: built }, async (p) => {
    const { r, s, dir } = await interrupted(p, state, (d) => writeFiles(d, { [PRICE]: "half-written", "src/lib/stray.ts": "partial" }), { created: ["src/lib/stray.ts"] });
    assert.equal((await p.pipeline.resume(r.runId)).exitCode, 0);
    assert.equal(p.asked("T1 implement").length, 1);
    assert.equal(fs.readFileSync(join(dir, PRICE), "utf8"), DOUBLED);
    assert.ok(!fs.existsSync(join(dir, "src/lib/stray.ts")), "partial work reverted");
    assert.deepEqual([await commits(p, dir), s.readTaskState("T1")?.["state"]], [["T1: Double the price"], "done"]);
  }));
}
for (const state of ["applied", "gating", "fixing", "reviewing", "committing"]) {
  test(`resume from ${state} goes on at the checks`, () => withPipeline({ script: built }, async (p) => {
    const { r, dir } = await interrupted(p, state, (d) => writeFiles(d, { [PRICE]: DOUBLED }));
    assert.equal((await p.pipeline.resume(r.runId)).exitCode, 0);
    assert.equal(p.asked("T1 implement").length, 0, "no new model call");
    assert.deepEqual(await commits(p, dir), ["T1: Double the price"]);
  }));
}

test("resume does not commit twice, and keeps finished tasks", async () => {
  await withPipeline({ script: built }, async (p) => {
    const { r, dir } = await interrupted(p, "committing", async (d) => {
      writeFiles(d, { [PRICE]: DOUBLED });
      await git(d, p.env, "add", "-A");
      await git(d, p.env, "commit", "-q", "-m", "T1: Double the price");
    });
    assert.equal((await p.pipeline.resume(r.runId)).exitCode, 0);
    assert.deepEqual([await commits(p, dir), p.asked("T1 implement").length], [["T1: Double the price"], 0]);
  });
  await withPipeline({ script: built }, async (p) => {
    const done = await p.pipeline.resume((await interrupted(p, "done", undefined, { commit: "abc1234" })).r.runId);
    assert.deepEqual([done.exitCode, done.outcome?.tasks[0]?.commit], [0, "abc1234"]);
    const blocked = await p.pipeline.resume((await interrupted(p, "blocked", undefined, { reason: "fix.same_errors_twice" })).r.runId);
    assert.deepEqual([blocked.exitCode, blocked.outcome?.tasks[0]?.status], [1, "blocked"]);
    assert.equal(p.llm.chats.length, 0);
    const outage = await p.pipeline.resume((await interrupted(p, "blocked", undefined, { reason: "model.unavailable" })).r.runId);
    assert.deepEqual([outage.exitCode, outage.outcome?.tasks[0]?.status], [0, "done"], "a task the model's outage stopped runs again");
  });
});

test("a stop ends the run between tasks, and resume continues it", async () => {
  // Asked before planning, before T1 and before T2: the third time is after T1.
  const afterFirst = (): GoOptions["stop"] => {
    let asked = 0;
    return () => (asked += 1) > 2;
  };
  await withPipeline({ script: { ...built, plan: planReply([T1, task("T2", "Raise the tax", [TAX])]), "T2 implement": replace(TAX, "0.2", "0.25") } }, async (p) => {
    const r = await p.start({ stop: afterFirst()! });
    const states = (x: RunResult) => x.outcome?.tasks.map((t) => [t.id, t.status]);
    assert.deepEqual([...status(r), states(r)], [2, "stopped", [["T1", "done"], ["T2", "skipped"]]]);
    assert.match(String(p.store(r).readTaskState("T2")?.["reason"]), /stopped by the user/);
    const again = await p.pipeline.resume(r.runId);
    assert.deepEqual([...status(again), states(again)], [0, "done", [["T1", "done"], ["T2", "done"]]]);
    assert.equal(p.asked("T1 implement").length, 1);
  });
  await withPipeline({ script: built }, async (p) => {
    const r = await p.start({ stop: afterFirst()! });
    assert.deepEqual([...status(r), r.outcome?.tasks[0]?.status, r.outcome?.integration.length], [2, "stopped", "done", 0]);
    const again = await p.pipeline.resume(r.runId);
    assert.deepEqual([...status(again), again.outcome?.integration.length], [0, "done", 1]);
  });
});

test("one process works on a run at a time, and unknown runs are refused", () => withPipeline({ script: built }, async (p) => {
  const { r, s } = await interrupted(p, null);
  const release = acquireLock(s.lockPath);
  await assert.rejects(async () => p.pipeline.resume(r.runId), /in use by another harness process/);
  release?.();
  assert.equal((await p.pipeline.resume(r.runId)).exitCode, 0);
  for (const id of ["r-missing", "../escape"]) await assert.rejects(async () => p.pipeline.resume(id), { name: "ConfigError" });
}));
