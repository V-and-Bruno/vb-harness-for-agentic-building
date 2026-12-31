// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { type Stack, parseStack } from "../../src/gates/gate.ts";
import type { GateResult } from "../../src/gates/runner.ts";
import type { Json } from "../../src/parse.ts";
import { type CheckOptions, type Issue, MAX_QUESTION_ROUNDS, checkPlan, isAnswered, isAsking, namedPaths, testGates, unavailableGates, withRunnableChecks } from "../../src/plan/checks.ts";
import { type Task, acceptanceLine, acceptanceTests, deletable, dependants, linkDependencies, ordered, parsePlan, planJson, writable } from "../../src/plan/plan.ts";
import { renderPrompt } from "../../src/prompts.ts";
import { starterFiles } from "../../src/starter.ts";
import { isReason } from "../../src/state/reasons.ts";
import { withDir, writeFiles } from "../support/helpers.ts";

const task = (id: string, over: Json = {}): Json => ({ id, title: `Task ${id}`, intent: "Do it.", files: { modify: ["src/a.ts"] }, dependsOn: [], acceptance: [{ kind: "gate", gate: "typecheck" }], ...over });
const writes = (path: string): Json => ({ kind: "test", path, write: true, describe: "a is 1" });

type Find = (tasks: Json[], over?: Partial<CheckOptions>) => Issue[];
const withChecks = (body: (find: Find, only: (tasks: Json[], over?: Partial<CheckOptions>) => Issue) => void) => withDir((root) => {
  writeFiles(root, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "b", "src/b.test.ts": "b", "src/big.ts": "x".repeat(30_000), ".env": "SECRET=1" });
  const find: Find = (tasks, over) => checkPlan(parsePlan({ tasks }), { root, maxFiles: 3, protectedPaths: [".env*", "tools/**"], gates: ["typecheck", "lint"], testGates: ["unit"], ...over });
  body(find, (tasks, over) => {
    const issues = find(tasks, over);
    assert.equal(issues.length, 1, JSON.stringify(issues));
    return issues[0]!;
  });
});

test("a good plan passes; a task must change something, but not too much", () => withChecks((find, only) => {
  assert.deepEqual(find([task("T1"), task("T2", { files: { create: ["src/c.ts"], read: ["src/b.ts"] }, dependsOn: ["T1"] })], { budget: 10_000 }), []);
  const idle = only([task("T1", { files: { read: ["src/a.ts"] } })]);
  assert.equal(idle.reason, "plan.no_changes");
  assert.match(idle.message, /T1 creates, modifies and deletes no files. Every task must change something: fold the inspection into the task that writes/);
  const many = only([task("T3", { files: { modify: ["src/a.ts", "src/b.ts"], create: ["src/c.ts", "src/d.ts"] } })]);
  assert.deepEqual([many.reason, many.message], ["plan.too_many_files", "T3 creates, modifies or deletes 4 files; the limit is 3 per task. Split it into smaller tasks"]);
  const big = only([task("T3", { files: { modify: ["src/big.ts"] } })], { budget: 2000 });
  assert.match(big.message, /^split T3: its files need ~\d+ tokens, the budget is 2000$/);
}));

test("a new website's own page is filled in, not left empty beside another one", () => withDir((root) => {
  writeFiles(root, starterFiles("bakery"));
  const find = (files: Json): string[] => checkPlan(parsePlan({ tasks: [task("T1", { files })] }), { root, maxFiles: 3, protectedPaths: [], gates: ["typecheck"] }).map((i) => i.reason);
  assert.deepEqual(find({ create: ["bakery/index.html", "bakery/style.css"] }), ["plan.beside_home_page"]);
  assert.deepEqual([find({ modify: ["index.html"] }), find({ modify: ["index.html"], create: ["menu.html"] }), find({ create: ["tool.js"] })], [[], [], []]);
  writeFiles(root, { "index.html": "<h1>Morning Crumb</h1>" });
  assert.deepEqual(find({ create: ["menu.html"] }), [], "the home page is written: more pages are fine");
}));

test("a test the task writes is one of its files", () => withChecks((find, only) => {
  const plan = parsePlan({ tasks: [task("T1", { acceptance: [writes("tests/a.test.ts")] })] });
  const [t] = plan.tasks;
  assert.deepEqual([t?.files.create, writable(t!)], [["tests/a.test.ts"], ["src/a.ts", "tests/a.test.ts"]]);
  assert.deepEqual(find([task("T1", { acceptance: [writes("tests/a.test.ts")] })]), []);
  assert.equal(only([task("T2", { acceptance: [writes("src/b.test.ts")] })]).reason, "plan.path_exists");
  assert.deepEqual(find([task("T3", { files: { modify: ["src/a.ts", "src/b.test.ts"] }, acceptance: [writes("src/b.test.ts")] })]), []);
  assert.equal(only([task("T4", { files: { modify: ["src/a.ts", "src/b.ts"], create: ["src/c.ts"] }, acceptance: [writes("tests/a.test.ts")] })]).reason, "plan.too_many_files");
  const page = only([task("T1", { acceptance: [writes("src/pages/admin/index.astro")] })]);
  assert.equal(page.reason, "plan.not_a_test_file");
  for (const path of ["tests/a.test.ts", "src/lib/price.spec.js", "test/unit/price.ts", "e2e/home.ts", "src/__tests__/a.tsx", "lib/price_test.rb"]) assert.deepEqual(find([task("T1", { acceptance: [writes(path)] })]), [], path);
}));

test("paths must exist, be new or be allowed, as listed", () => withChecks((find, only) => {
  const said = (files: Json): string[] => {
    const i = only([task("T1", { files })]);
    return [i.reason, i.message];
  };
  const missing = (p: string, list: string) => ["plan.missing_path", `T1: ${p} does not exist (files.${list}) and no task it depends on creates it; add the task that creates it to dependsOn, or list only existing files`];
  assert.deepEqual(said({ modify: ["src/nope.ts"] }), missing("src/nope.ts", "modify"));
  assert.deepEqual(said({ delete: ["src/gone.ts"] }), missing("src/gone.ts", "delete"));
  assert.deepEqual(said({ create: ["src/a.ts"] }), ["plan.path_exists", "T1: src/a.ts already exists (files.create); list it under files.modify instead"]);
  assert.deepEqual(said({ modify: [".env"] }), ["plan.protected_path", "T1: .env is a protected path and cannot be part of a task"]);
  assert.deepEqual(said({ create: ["../outside.ts"] }), ["plan.protected_path", "T1: ../outside.ts is outside the repository and cannot be part of a task"]);
  assert.equal(said({ delete: [".env"] })[0], "plan.protected_path");
  assert.ok(said({ modify: ["src"] })[1]?.includes("is a directory"));
  assert.ok(find([task("T1", { files: { modify: ["src/a.ts"], delete: ["src/a.ts"] } })]).some((i) => i.message.includes("both files.modify and files.delete")));
  assert.ok(only([task("T1", { files: { delete: ["src/b.ts"] } }), task("T2", { files: { modify: ["src/b.ts"] }, dependsOn: ["T1"] })]).message.includes("was deleted by an earlier task"));
}));

test("a file an earlier task creates may be used by tasks that depend on it", () => withChecks((find, only) => {
  const css = "src/styles/global.css";
  const t1 = task("T1", { files: { create: [css] } });
  const t2 = task("T2", { files: { create: ["src/Header.astro"], read: [css] }, dependsOn: ["T1"] });
  assert.deepEqual(find([t1, t2, task("T3", { files: { modify: [css, "src/Header.astro"] }, dependsOn: ["T2"] })], { budget: 10_000 }), []);
  const stray = only([t1, task("T4", { files: { create: ["src/x.ts"], read: [css] } })]);
  assert.deepEqual([stray.reason, stray.task], ["plan.missing_path", "T4"]);
}));

test("acceptance must be provable here", () => withChecks((find, only) => {
  const said = (acceptance: Json[], over?: Partial<CheckOptions>): string[] => {
    const i = only([task("T1", { acceptance })], over);
    return [i.reason, i.message];
  };
  assert.deepEqual(said([{ kind: "assert", text: "looks right" }]), ["plan.no_acceptance", "T1 has no acceptance item of kind gate or test; add one so the task can be proven"]);
  assert.deepEqual(said([{ kind: "gate", gate: "vibes" }]), ["plan.unknown_gate", "T1: there is no gate named vibes; use one of typecheck, lint"]);
  const lint = new Map([["lint", "tool not installed: x"]]);
  assert.deepEqual(said([{ kind: "gate", gate: "lint" }], { unavailable: lint }), ["plan.gate_unavailable", "T1: the lint gate cannot run in this repository (tool not installed: x); use one of typecheck"]);
  assert.match(said([{ ...writes("src/a.test.ts"), write: false }], { unavailable: lint, testGates: ["lint"] })[1] ?? "", /T1: tests cannot run in this repository \(lint: tool not installed/);
  assert.ok(said([writes("tests/test_price.py")], { testGates: [] })[1]?.includes("no per-task test gate"));
  const all = new Map([["unit", "no vitest"], ["jest", "no jest"], ["typecheck", "no tsc"], ["lint", "no eslint"]]);
  const none = said([writes("tests/test_price.py")], { unavailable: all, testGates: ["unit", "jest"] })[1] ?? "";
  assert.ok(none.includes("unit: no vitest; jest: no jest") && !none.includes("use one of "));
  assert.ok(said([{ kind: "gate", gate: "nope" }], { unavailable: all })[1]?.includes("no runnable gates are available"));
  assert.deepEqual(find([task("T3", { acceptance: [{ ...writes("src/a.test.ts"), write: false }] })], { testGates: ["lint"] }), []);
  const result = (status: GateResult["status"], reason: string | null): GateResult => ({ gate: "g", status, exitCode: null, diagnostics: [], reason, ms: 0, argv: [] });
  assert.deepEqual([...unavailableGates(new Map([["unit", result("skipped", "tool not installed")], ["build", result("passed", null)]]))], [["unit", "tool not installed"]]);
  assert.deepEqual(testGates(parseStack("s", { gates: { unit: { argv: ["x"], scope: "tests", when: "task" }, e2e: { argv: ["y"], scope: "tests", when: "integration" } } })), ["unit"]);
}));

test("files the request names must be in the plan", () => withChecks((find, only) => {
  const request = "Add `src/i18n/ui.ts` and `src/pages/[lang]/index.astro`.";
  const strings = task("T1", { files: { create: ["src/i18n/ui.ts"] } });
  const i = only([strings], { request });
  assert.deepEqual([i.reason, i.task, i.message], ["plan.misses_request", null,
    "the request names src/pages/[lang]/index.astro, which does not exist, and no task creates it; list it under files.create of the task that builds it"]);
  assert.deepEqual(find([task("T1", { files: { create: ["src/i18n/ui.ts", "src/pages/[lang]/index.astro"] } })], { request }), []);
  assert.deepEqual(find([strings]), [], "a plan written by hand has no request");
  for (const fine of ["Keep `src/b.ts` as it is and change `src/a.ts`.", "Never read `tools/run.rb`, or `../outside/a.ts`."]) assert.deepEqual(find([task("T1")], { request: fine }), [], fine);
}));

test("what counts as a file named in a request", () => {
  for (const [text, paths] of [["Add `src/a.ts`, then `src/a.ts` again.", ["src/a.ts"]], ["Add `./src/a.ts`.", ["src/a.ts"]],
    ["Edit src/pages/a.astro (and docs/guides/b.md).", ["src/pages/a.astro", "docs/guides/b.md"]], ["Add `.github/workflows/ci.yml`.", [".github/workflows/ci.yml"]],
    ["Serve `/en/` and `/api/health.json`, use `astro/zod` and `home.title`.", []], ["Use `@scope/pkg.js`, `src/**/*.ts`, `tests/<name>.test.ts` and `src/{a,b}.ts`.", []],
    ["See https://example.com/a/b/c.png and `example.com/logo.png`.", []], ["Works with React/Next.js.", []]] as const) assert.deepEqual(namedPaths(text), paths, text);
});

test("the planner's prompt carries what the checks demand", () => {
  const prompt = (tests: boolean) => renderPrompt("planner_system", { maxFiles: 3, gates: "typecheck", tests, maxCreateLines: 150 });
  for (const part of ["Do not plan tasks that only inspect", 'files that a task in "dependsOn" creates', 'To remove a file, list it under "delete"', 'add a "test" item that writes a test for each such behaviour']) assert.ok(prompt(true).includes(part), part);
  const noTests = 'use "gate" and "assert" items only, never "test"';
  assert.deepEqual([prompt(true).includes(noTests), prompt(false).includes(noTests), prompt(false).includes("writes a test for each such behaviour")], [false, true, false]);
  const rules = renderPrompt("edit_rules", { files: "src/a.ts, tests/a.test.ts", tests: ["tests/a.test.ts"], readonlyTests: [], deletes: "src/b.test.ts", rewriteBytes: 4096 });
  for (const part of ["Edit only these files: src/a.ts, tests/a.test.ts.", "Write the test for this task exactly at tests/a.test.ts", 'Delete these files, each with a "delete" edit: src/b.test.ts.']) assert.ok(rules.includes(part), part);
  assert.ok(renderPrompt("fix_system", { rules: "" }).includes('rewrite the whole file with one "create" edit'));
});

// --- reading a plan ---

test("a plan is read, saved and read back the same", () => withDir((dir) => {
  const plan = parsePlan({ tasks: [task("T1", { files: { modify: ["src/a.ts"], delete: ["src/old.ts"] }, acceptance: [{ kind: "gate", gate: "typecheck" }, { ...writes("tests/unit/x.test.ts"), describe: "x works" }, { kind: "assert", text: "no layout shift" }] })],
    questions: [{ text: "Which currency?", blocking: true }] });
  const [t] = plan.tasks;
  assert.deepEqual([acceptanceTests(t!), deletable(t!)], [["tests/unit/x.test.ts"], ["src/a.ts", "src/old.ts"]]);
  assert.deepEqual(t?.acceptance.map(acceptanceLine), ["check typecheck passes", "test tests/unit/x.test.ts (write it): x works", "review: no layout shift"]);
  assert.deepEqual([plan.questions[0]?.blocking, parsePlan(planJson(plan))], [true, plan]);
  writeFiles(dir, { "tests/x.test.ts": "ok" });
  const [known] = parsePlan({ tasks: [task("T1", { acceptance: [writes("tests/x.test.ts")] })] }, dir).tasks;
  assert.deepEqual([known?.files.create, known?.files.modify], [[], ["src/a.ts", "tests/x.test.ts"]], "a test that exists is changed, not created");
}));

test("a bad plan names the field", () => {
  const refuses = (tasks: Json[], message: RegExp) => assert.throws(() => parsePlan({ tasks }), message);
  refuses([task("T1", { files: { modify: null } })], /^ParseError: tasks\[0\]\.files\.modify: expected array of strings/);
  refuses([task("T1"), task("T1")], /tasks\[1\]\.id: duplicate id T1/);
  refuses([task("T1", { dependsOn: ["T9"] })], /tasks\[0\]\.dependsOn: no task T9/);
  refuses([task("T1", { acceptance: [{ kind: "vibe" }] })], /tasks\[0\]\.acceptance\[0\]\.kind: expected one of gate, test, assert/);
  refuses([task("../T1")], /tasks\[0\]\.id: expected id like T1/);
  refuses([task("1bad")], /starts with a letter, 1-16/);
});

test("tasks run in order of their dependencies, and missing ones are added", () => withChecks((_, only) => {
  const plan = parsePlan({ tasks: [task("T2", { dependsOn: ["T1"] }), task("T1"), task("T3", { dependsOn: ["T2"] })] });
  assert.deepEqual([ordered(plan).map((t) => t.id), dependants(plan, "T1")], [["T1", "T2", "T3"], ["T2", "T3"]]);
  const cycle = [task("T1", { dependsOn: ["T2"] }), task("T2", { dependsOn: ["T1"] })];
  assert.throws(() => ordered(parsePlan({ tasks: cycle })), /dependency cycle among T1, T2/);
  assert.equal(only(cycle).message, "tasks T1, T2 depend on each other in a cycle; remove a dependency so they can run in order");
  const linked = (...tasks: [string, string[], string[], string[]][]) =>
    linkDependencies(parsePlan({ tasks: tasks.map(([id, create, read, dependsOn]) => task(id, { files: { create, read }, dependsOn })) })).tasks.map((t) => t.dependsOn);
  assert.deepEqual(linked(["T1", ["a.ts"], [], []], ["T2", [], ["a.ts"], []], ["T3", [], ["a.ts", "b.ts"], []]), [[], ["T1"], ["T1"]]);
  assert.deepEqual(linked(["T1", ["a.ts"], [], []], ["T2", ["b.ts"], [], ["T1"]], ["T3", [], ["a.ts"], ["T2"]])[2], ["T2"], "already implied");
  assert.deepEqual(linked(["T1", ["a.ts"], [], []], ["T2", ["a.ts"], [], []], ["T3", [], ["a.ts"], []])[2], [], "two creators are left for the checks");
  assert.equal(linked(["T1", ["a.ts"], ["b.ts"], []], ["T2", ["b.ts"], ["a.ts"], []]).flat().length, 1, "never a cycle");
  assert.deepEqual(linkDependencies(parsePlan({ tasks: [task("T1", { files: { create: ["./src/tmp.ts"] } }), task("T2", { files: { delete: ["src/tmp.ts"] } })] })).tasks[1]?.dependsOn, ["T1"]);
}));

test("a question may offer answers; what is no short answer is left out and never costs the plan", () => {
  const optionsOf = (options: unknown) => parsePlan({ tasks: [], questions: [{ text: "Which currency?", blocking: true, options }] } as Json).questions[0]?.options;
  assert.deepEqual(optionsOf(["Euro", " US  dollar ", "Euro", "", 3]), ["Euro", "US dollar"]);
  assert.deepEqual(optionsOf(["1", "2", "3", "4", "5"]), ["1", "2", "3", "4"]);
  for (const bad of [undefined, null, "Euro", ["Euro"], ["x".repeat(200), "Euro"], {}]) assert.deepEqual(optionsOf(bad), [], JSON.stringify(bad));
  const plan = parsePlan({ tasks: [], questions: [{ text: "Which?", blocking: false, options: ["A", "B"] }, { text: "Why?" }] } as Json);
  assert.deepEqual((planJson(plan) as any).questions, [{ text: "Which?", blocking: false, options: ["A", "B"] }, { text: "Why?", blocking: false }]);
});

test("a blocking question that was already answered is rejected only when there are no tasks; a new question still passes", () => withDir((root) => {
  writeFiles(root, { "src/a.ts": "export const a = 1;\n" });
  const opts: CheckOptions = { root, maxFiles: 3, protectedPaths: [], gates: ["typecheck"], answeredQuestions: ["Where is the job-pruning logic?"], answeredRounds: 1 };
  const repeat = checkPlan(parsePlan({ tasks: [], questions: [{ text: "where is the  job pruning logic", blocking: true }] }), opts);
  assert.equal(repeat.length, 1);
  assert.equal(repeat[0]?.reason, "plan.repeated_question");
  assert.match(repeat[0]?.message ?? "", /already answered .*do not ask it again/);
  assert.deepEqual(checkPlan(parsePlan({ tasks: [], questions: [{ text: "Should expired runs be deleted immediately?", blocking: true }] }), opts), [], "a new blocking question still reaches the user in rounds 1-2");
  assert.deepEqual(checkPlan(parsePlan({ tasks: [task("T1")], questions: [{ text: "Where is the job-pruning logic?", blocking: true }] }), opts), [], "a plan with tasks is kept even if it repeats a question");
  assert.deepEqual(checkPlan(parsePlan({ tasks: [task("T1")], questions: [{ text: "Where is the job-pruning logic?", blocking: false }] }), opts), [], "a non-blocking note does not pause the run");
}));

test("questions are told apart in every script, and after two rounds the planner is told to decide", () => withDir((root) => {
  writeFiles(root, { "src/a.ts": "export const a = 1;\n" });
  assert.equal(isAnswered("Сколько файлов в 2 папках?", ["Удалить файлы старше 2 дней?"]), false, "the shared digit is not the question");
  assert.equal(isAnswered("какой  порт  8082", ["Какой порт 8082?"]), true);
  assert.equal(isAnswered("???", ["!!!"]), false);
  const opts: CheckOptions = { root, maxFiles: 3, protectedPaths: [], gates: ["typecheck"], answeredQuestions: ["Q1", "Q2"], answeredRounds: MAX_QUESTION_ROUNDS };
  const ask = { text: "A brand new question?", blocking: true };
  const issues = checkPlan(parsePlan({ tasks: [], questions: [ask] }), opts);
  assert.deepEqual(issues.map((i) => [i.reason, isAsking(i)]), [["plan.question_limit", true]]);
  assert.deepEqual(checkPlan(parsePlan({ tasks: [], questions: [ask] }), { ...opts, answeredRounds: 1 }), []);
  assert.deepEqual(checkPlan(parsePlan({ tasks: [task("T1")], questions: [ask] }), opts), []);
}));

test("every reason the plan checks give is one the run log knows", () => {
  const source = fs.readFileSync(new URL("../../src/plan/checks.ts", import.meta.url), "utf8");
  const used = [...source.matchAll(/"(plan\.[a-z_]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(used.length > 5);
  assert.deepEqual(used.filter((r) => !isReason(r)), []);
});

test("a task gets the project's own checks when it names none that run here", () => {
  const stack = (unit: boolean): Stack => parseStack("s", { gates: { build: { argv: ["b"], costRank: 5 }, present: { argv: ["p"], costRank: 1 }, ...(unit ? { unit: { argv: ["u"], scope: "tests" } } : {}) }, alwaysGates: ["present"] });
  const said: string[] = [];
  const fill = (over: Json, s = stack(false), gone: [string, string][] = []): Task =>
    withRunnableChecks(parsePlan({ tasks: [task("T1", { files: { modify: ["src/a.ts"] }, ...over })] }), s, new Map(gone), (d) => said.push(d)).tasks[0]!;
  const present = { kind: "gate", gate: "present" };
  for (const gate of ["test", "src/a.ts", "formatIsoDate"]) assert.deepEqual(fill({ acceptance: [{ kind: "gate", gate }] }).acceptance, [present], gate);
  assert.deepEqual(fill({ acceptance: [{ kind: "assert", text: "rounds" }] }).acceptance, [present, { kind: "assert", text: "rounds" }]);
  assert.deepEqual(said.at(-1), "T1: proven by present");
  assert.deepEqual(fill({ acceptance: [{ kind: "gate", gate: "lint" }, { kind: "gate", gate: "build" }] }).acceptance, [{ kind: "gate", gate: "build" }], "a check that is there stays");
  assert.deepEqual(fill({ acceptance: [{ kind: "gate", gate: "vibes" }] }, stack(false), [["present", "tool missing"]]).acceptance, [{ kind: "gate", gate: "build" }]);

  const written = { files: { create: ["tests/a.test.ts"], modify: ["src/a.ts"] }, acceptance: [{ kind: "test", path: "tests/a.test.ts", write: true, describe: "rounds to cents" }] };
  const without = fill(written);
  assert.deepEqual([without.acceptance, without.files.create], [[present, { kind: "assert", text: "rounds to cents" }], []], "the wish of a test that cannot run goes to the review");
  const before = said.length;
  assert.deepEqual(fill(written, stack(true)).acceptance.map((a) => a.kind), ["test"]);
  assert.equal(said.length, before, "a good task is left alone");
  assert.deepEqual(fill({ acceptance: [{ kind: "gate", gate: "vibes" }] }, stack(false), [["present", "x"], ["build", "x"]]).acceptance, [{ kind: "gate", gate: "vibes" }], "nothing runs here: the plan check says so");
});
