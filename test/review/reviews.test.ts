// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { compareGate } from "../../src/gates/baseline.ts";
import { join } from "../../src/fsx.ts";
import { intake } from "../../src/intake.ts";
import type { Json } from "../../src/parse.ts";
import { parsePlan } from "../../src/plan/plan.ts";
import { RepoMap } from "../../src/repo/map.ts";
import type { RunResult } from "../../src/pipeline.ts";
import { factsOf } from "../../src/progress.ts";
import { renderReport } from "../../src/report/render.ts";
import { loadRun } from "../../src/report/sources.ts";
import { Confirmer } from "../../src/review/confirm.ts";
import { buildRequestFileContext } from "../../src/review/coverage.ts";
import { type ReviewRecord, Reviewer } from "../../src/review/reviewer.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { parseStack } from "../../src/gates/gate.ts";
import { Runner } from "../../src/gates/runner.ts";
import { Events, type RunEvent, readEvents } from "../../src/state/events.ts";
import { reasonText } from "../../src/state/reasons.ts";
import { type ChatBody, type FakeLlm, type Reply, textOf } from "../support/fake-llm.ts";
import { parallelTest as test, writeFiles } from "../support/helpers.ts";
import { DONE, REVIEW_SETUP, claim, concede, confirmTest, discovery, json, verdict } from "../support/review-fixture.ts";
import { PRICE, type Ran, type Script, TAX, lastOf, pipelineFor, planReply, replace, runClient, stepOf, storeOf, systemOf, task, toolReply, withFixture, withRun } from "../support/run-fixture.ts";

const T1 = task("T1", "Double the price", [PRICE]);
const DOUBLE = replace(PRICE, "  return n;", "  return n * 2;");
const ROUND = replace(PRICE, "  return n * 2;", "  return Math.round(n * 2 * 100) / 100;");
const outcomes = (r: Ran): string[][] => r.tasks.map((t) => [t.id, t.status]);
const reviewOf = (r: Ran): ReviewRecord => JSON.parse(fs.readFileSync(join(r.store.taskDir("T1"), "review.json"), "utf8")) as ReviewRecord;
const claims = (list: ReviewRecord["findings"]): unknown[][] => list.map((c) => [c.id, c.reason]);

// --- a claim that a test confirms ---

const CONFIRM = "tests/harness-confirm-T1-C1.test.txt";
const reviewed = (confirm: Reply): Script => ({
  "T1 implement": DOUBLE, "T1R1 implement": ROUND, confirm, review: [discovery([claim(PRICE, 2, "Prices are not rounded to cents, so fractional amounts reach the page.", "return n * 2;")]), discovery([])],
  verify: [DONE, json({ verdicts: [verdict(1, "return n * 2;")] })], challenge: [DONE, concede("price(0.333) returns 0.666, not 0.67.")] });

test("a claim that a failing test confirms becomes a fix task with that test", () => withRun([T1], { ...REVIEW_SETUP, script: reviewed(confirmTest(CONFIRM, "expect_includes src/lib/price.ts Math.round\n")) }, async (r) => {
  assert.deepEqual([outcomes(r), r.outcome.exitCode], [[["T1", "done"], ["T1R1", "done"]], 0]);
  const log = (await r.git("log", "--format=%s", "main..HEAD")).trim().split("\n");
  assert.equal(log[1], "T1: Double the price", "review does not hold back the task it reviewed");
  assert.match(log[0] ?? "", /^fix: prices are not rounded/);
  assert.equal(r.read(CONFIRM), "expect_includes src/lib/price.ts Math.round\n", "the test is committed with the fix");
  assert.ok(r.read(PRICE).includes("Math.round"));
  assert.deepEqual(reviewOf(r).findings.map((f) => [f.id, f.test]), [["C1", CONFIRM]]);
  const plan = JSON.parse(fs.readFileSync(r.store.planPath, "utf8")) as { tasks: Json[] };
  assert.deepEqual(plan.tasks.map((t) => t["id"]), ["T1", "T1R1"], "a resumed run knows the fix task");
  assert.deepEqual(plan.tasks[1]?.["acceptance"], [{ kind: "test", path: CONFIRM, write: true, describe: "fails while the defect is present" }, { kind: "gate", gate: "typecheck" }]);
  assert.ok(fs.existsSync(r.store.finalReviewPath));
}));

// The review of the whole build comes last: what it proves is said at the end, and repaired when the user asks.
const LAST = "tests/harness-confirm-final-C1.test.txt";
const NOT_ROUNDED = "Prices are not rounded to cents, so fractional amounts reach the page.";
const foundLast = (repair: Reply | Reply[]): Script => ({ ...reviewed(confirmTest(LAST, "expect_includes src/lib/price.ts Math.round\n")), plan: planReply([T1]), "T1R1 implement": repair, "T1R1 fix": repair, "T1R1 retry": repair, "T1R2 implement": ROUND,
  review: [discovery([]), discovery([]), discovery([claim(PRICE, 2, NOT_ROUNDED, "return n * 2;")]), discovery([])] }); // each review asks twice
const built = (script: Script, body: (p: { pipeline: ReturnType<typeof pipelineFor>; run: RunResult; store: ReturnType<typeof storeOf>; tree: string }) => Promise<void>) => () => withFixture({ ...REVIEW_SETUP, script }, async (f) => {
  const pipeline = pipelineFor(f);
  const run = await pipeline.start({ repo: f.repo, request: "Make the price double." });
  const store = storeOf(f, run.runId);
  await body({ pipeline, run, store, tree: String(store.readRun()["worktree"]) });
});

test("a build whose last review proves a mistake says so, and repairs it when asked", built(foundLast(ROUND), async ({ pipeline, run, store, tree }) => {
  assert.deepEqual([run.status, run.exitCode, run.outcome?.defects], ["done", 0, [{ file: PRICE, line: 2, problem: NOT_ROUNDED, tried: false }]]);
  assert.deepEqual(store.readRun()["defects"], run.outcome?.defects, "the app reads it there");
  assert.match(renderReport(loadRun(store)), /Still wrong, and a test shows it: Prices are not rounded/);
  assert.equal(factsOf(store).complete, false, "no reward for a build that is not right");
  const fixed = await pipeline.repair(run.runId);
  assert.deepEqual([fixed.status, fixed.outcome?.tasks.map((t) => [t.id, t.status]), fixed.outcome?.defects], ["done", [["T1", "done"], ["T1R1", "done"]], []]);
  assert.match(fs.readFileSync(join(tree, PRICE), "utf8"), /Math\.round/);
  assert.ok(fs.existsSync(join(tree, LAST)), "its test stays");
  assert.equal(factsOf(store).complete, true);
  await assert.rejects(pipeline.repair(run.runId), /no proven mistakes/);
}));

test("a repair that does not work is undone, and the build stays finished", built(foundLast(replace(PRICE, "  return n * 2;", "  return n * 2; // rounded")), async ({ pipeline, run, store, tree }) => {
  const before = fs.readFileSync(join(tree, PRICE), "utf8");
  const after = await pipeline.repair(run.runId);
  assert.deepEqual([after.status, after.exitCode, after.outcome?.tasks.map((t) => t.id)], ["done", 0, ["T1"]]);
  assert.deepEqual(after.outcome?.defects.map((d) => [d.problem, d.tried]), [[NOT_ROUNDED, true]]);
  assert.equal(fs.readFileSync(join(tree, PRICE), "utf8"), before);
  assert.equal(fs.existsSync(join(tree, LAST)), false);
  const again = await pipeline.repair(run.runId);
  assert.deepEqual([again.outcome?.tasks.map((t) => t.id), again.outcome?.defects], [["T1", "T1R2"], []], "a second try gets a number of its own");
  assert.equal(store.readRun()["status"], "done");
}));

test("a mistake in a fix makes no further fix, and is not forgotten", () => withRun([T1], { ...REVIEW_SETUP, script: { ...reviewed(json({})),
  confirm: [confirmTest(CONFIRM, "expect_includes src/lib/price.ts Math.round\n"), confirmTest(CONFIRM.replace("T1", "T1R1"), "expect_includes src/lib/price.ts isNaN\n")],
  review: [discovery([claim(PRICE, 2, NOT_ROUNDED, "return n * 2;")]), discovery([]), discovery([claim(PRICE, 2, "An empty price becomes NaN.", "return Math.round(n * 2 * 100) / 100;")]), discovery([])],
  verify: [DONE, json({ verdicts: [verdict(1, "return n * 2;")] }), DONE, json({ verdicts: [verdict(1, "return Math.round(n * 2 * 100) / 100;")] })],
  challenge: [DONE, concede("price(0.333) returns 0.666, not 0.67."), DONE, concede("price(NaN) returns NaN.")] } }, (r) => {
  assert.deepEqual([outcomes(r), r.outcome.defects.map((d) => d.problem)], [[["T1", "done"], ["T1R1", "done"]], ["An empty price becomes NaN."]]);
}));

test("a test that cannot be written leaves a question and no task", () => withRun([T1], { ...REVIEW_SETUP, script: reviewed(json({ edits: [], tests: [], notes: "no runner for this" })) }, (r) => {
  assert.deepEqual(outcomes(r), [["T1", "done"]]);
  assert.deepEqual([reviewOf(r).findings, claims(reviewOf(r).questions)], [[], [["C1", "confirm.test_not_writable"]]]);
}));

// --- the check against the request ---

const REQUEST = "Double the price and round it to cents.";
const GAP = "tests/harness-confirm-T1-G1.test.txt";
const item = (status: string, requirement = "Round to cents."): Json => ({ requirement, status, file: PRICE, why: "It returns n * 2 unrounded." });
const checked = (items: Json[], check: (r: Ran) => void, { request = REQUEST, script = {}, tasks = [T1] }: { request?: string | null; script?: Script; tasks?: Json[] } = {}) => withRun(tasks,
  { ...REVIEW_SETUP, ...(request === null ? {} : { request }), script: { "T1 implement": DOUBLE, "T1R1 implement": ROUND, request: json({ items }), confirm: confirmTest(GAP, "expect_includes src/lib/price.ts Math.round\n"), ...script } }, check);

test("something the request asks for and the change leaves out is fixed, once a test shows it", async () => {
  await checked([item("met", "Double the price."), item("missing")], (r) => {
    assert.deepEqual(outcomes(r), [["T1", "done"], ["T1R1", "done"]]);
    const [found] = reviewOf(r).findings;
    assert.deepEqual([found?.id, found?.test, found?.reason, found?.file], ["G1", GAP, "request.gap", PRICE]);
    assert.match(found?.problem ?? "", /^The request asks for this and the change does not do it: Round to cents\./);
    assert.equal(r.asked("verify").length, 0, "a failing test is the proof, so the verifier is not asked");
    assert.equal(r.asked("request").length, 2, "T1 and the final review; not the fix task");
  });
  await checked([item("missing")], (r) => {
    assert.deepEqual(outcomes(r), [["T1", "done"]]);
    assert.deepEqual([reviewOf(r).findings, claims(reviewOf(r).questions)], [[], [["G1", "confirm.test_passes"]]], "no failing test, no finding (I8)");
  }, { script: { confirm: confirmTest(GAP, "expect_includes src/lib/price.ts return\n") } });
});

test("open request.gap claims record unchecked on run.json while keeping defects, status, and exitCode unchanged", () => withFixture({
  ...REVIEW_SETUP,
  script: {
    plan: planReply([T1]),
    "T1 implement": DOUBLE,
    request: json({ items: [item("missing")] }),
    confirm: json({ edits: [], tests: [], notes: "cannot write test" }),
  },
}, async (f) => {
  const pipeline = pipelineFor(f);
  const run = await pipeline.start({ repo: f.repo, request: REQUEST });
  const store = storeOf(f, run.runId);
  assert.equal(run.status, "done");
  assert.equal(run.exitCode, 0);
  assert.deepEqual(run.outcome?.defects, []);
  assert.equal(run.outcome?.unchecked.count, 1);
  assert.equal((store.readRun()["unchecked"] as { count?: number } | undefined)?.count, 1);
  assert.match(renderReport(loadRun(store)), /The build could not confirm that 1 point of the request is done \(no check test could be written\)/);
  assert.ok(!f.llm.chats.filter((b) => stepOf(b) === "request").every((b) => !lastOf(b).includes("full file,")), "request check receives full changed file context");
}));

test("buildRequestFileContext includes small files in full and expands context around edits for large files", () => withFixture({}, async (f) => {
  const smallPath = "src/lib/small.ts";
  const bigPath = "src/lib/big.ts";
  const bigLines = Array.from({ length: 500 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  writeFiles(f.repo, { [smallPath]: "export const EXISTING = true;\nexport const val = 1;\n", [bigPath]: `${bigLines.join("\n")}\n` });
  const smallDiff = { path: smallPath, oldPath: smallPath, added: false, deleted: false, binary: false, truncated: 0, lines: [{ kind: "+" as const, text: "export const val = 1;", oldLine: null, newLine: 2 }] };
  const bigDiff = { path: bigPath, oldPath: bigPath, added: false, deleted: false, binary: false, truncated: 0, lines: [{ kind: "+" as const, text: "export const line250 = 250;", oldLine: null, newLine: 250 }] };
  const ctx = { root: f.repo, protectedPaths: [".env"] };
  const full = buildRequestFileContext(ctx, [smallDiff], 4000);
  assert.ok(full.includes(`### FILE: ${smallPath} (full file, 2 lines)`) && full.includes("EXISTING"));
  const sliced = buildRequestFileContext(ctx, [bigDiff], 4000);
  assert.ok(sliced.includes(`### FILE: ${bigPath} (lines 220-280 of 500)`), `expected expanded radius around line 250, got ${sliced.split("\n", 1)[0]}`);
  assert.equal(buildRequestFileContext(ctx, [smallDiff], 10), "", "stays empty when room is too small");
}));

test("the request check makes no claims without gaps, and says when it could not run", async () => {
  await checked([item("met"), item("elsewhere")], (r) => {
    assert.deepEqual([...reviewOf(r).findings, ...reviewOf(r).questions], []);
    assert.equal(r.asked("confirm").length, 0);
  });
  await checked([item("maybe")], (r) => {
    assert.deepEqual(outcomes(r), [["T1", "done"]]);
    assert.ok(reviewOf(r).failures.some((f) => f.startsWith("request-check: ")), JSON.stringify(reviewOf(r).failures));
  });
  await checked([item("missing")], (r) => assert.equal(r.asked("request").length, 0), { request: null });
});

test("the request check sees the request, its task and who owns the rest", () => checked([item("met")], (r) => {
  assert.deepEqual(outcomes(r), [["T1", "done"], ["T2", "done"]]);
  const prompts = r.asked("request").map(lastOf);
  for (const part of [REQUEST, "T1: Double the price", `T2: Raise the tax (${TAX})`]) assert.ok(prompts[0]?.includes(part), part);
  assert.ok(prompts[2]?.includes(REQUEST) && !prompts[2].includes("This change is one task"), "the final check holds the whole run to the whole request");
}, { script: { "T2 implement": replace(TAX, "0.2", "0.25") }, tasks: [T1, task("T2", "Raise the tax", [TAX], { dependsOn: ["T1"] })] }));

// --- replays of claims that were published as findings once and were wrong; none may become one ---

const CARD = `import type { Plan, Billing } from "../types";
import { ICONS } from "./icons";

export function PricingCard({ plan, billing }: { plan: Plan; billing: Billing }) {
  const { Icon, size } = ICONS[plan.icon];
  return <p><Icon size={size} />{price.format(plan.prices[billing])}</p>;
}
`;
const STEPS = `export function watch(steps: Element[], show: (i: number) => void) {
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) show(steps.indexOf(entry.target));
  });
  steps.forEach((s) => observer.observe(s));
}
`;
const CACHE = `export async function page(db: Db, cache: Cache, slug: string) {
  const version = await db.contentVersion(slug);
  const key = \`\${slug}:\${version}\`;
  return (await cache.get(key)) ?? render(slug);
}
`;
const ICON_LINE = "const { Icon, size } = ICONS[plan.icon];";
const PRICE_LINE = "return <p><Icon size={size} />{price.format(plan.prices[billing])}</p>;";
const STEP_LINE = "for (const entry of entries) if (entry.isIntersecting) show(steps.indexOf(entry.target));";
const CACHE_LINE = "return (await cache.get(key)) ?? render(slug);";
const CLAIMS = [
  claim("src/components/PricingCard.tsx", 5, "ICONS[plan.icon] is read without a check, so an unknown icon crashes the render.", ICON_LINE),
  claim("src/components/PricingCard.tsx", 6, "plan.prices[billing] has no null check, so a missing price renders NaN.", PRICE_LINE),
  claim("src/lib/steps.ts", 3, "show() runs only when a step enters, so the sequence never moves backward.", STEP_LINE),
  claim("src/lib/cache.ts", 4, "A publish can be served stale from the cache after the content changes.", CACHE_LINE),
];

// The verifier fetches the card's type before judging, and the challenge fetches cache.ts before defending it.
function replay(body: ChatBody): Reply {
  const system = systemOf(body);
  const all = body.messages.map(textOf).join("\n");
  const tools = "tools" in body;
  const fetched = body.messages.some((m) => m.role === "tool");
  const step = stepOf(body);
  if (step === "review") return discovery(system.startsWith("You are a careful") ? CLAIMS : []);
  if (step === "verify") {
    if (tools && all.includes("PricingCard") && !fetched) return toolReply("find_symbol", { name: "Plan" });
    if (tools) return DONE;
    return json({ verdicts: all.includes("PricingCard.tsx")
      ? [verdict(1, ICON_LINE, { requires_type_violation: true, reason: "PlanIcon is a union of the ICONS keys" }), verdict(2, PRICE_LINE, { depends_on_unseen: true, unseen: "price.format" }), verdict(3, STEP_LINE)]
      : [verdict(1, CACHE_LINE)] });
  }
  if (step === "challenge") {
    const cache = all.includes("src/lib/cache.ts");
    if (tools) return cache && !fetched ? toolReply("read_file", { path: "src/lib/cache.ts", start_line: 1, end_line: 5 }) : DONE;
    return cache ? json({ defence: "The key includes the content version read on every request (line 3), so a stale copy cannot match.", defence_holds: true, concede_reason: "", unseen: "" })
      : concede("Scrolling back up never calls show with an earlier index.");
  }
  if (step === "confirm") return confirmTest(/"path": "([^"]+)"/.exec(system)?.[1] ?? "", "expect_includes src/lib/steps.ts entry.isIntersecting\n");
  throw new Error(`unexpected request: ${step}`);
}

const replayed = (o: { top?: Json; stack?: Json }, check: (r: { record: ReviewRecord; reasons: Record<string, string | null>; events: RunEvent[]; llm: FakeLlm; report: () => string; root: string; followUps: number }) => void) =>
  withFixture({ ...REVIEW_SETUP, ...o, chat: replay }, async (f) => {
    const store = storeOf(f, "replay");
    const setup = await intake({ config: f.config, repo: f.repo, store, env: f.env, cacheDir: join(f.tmp, ".cache") });
    const { worktree, stack, runner, baseline, events } = setup;
    writeFiles(worktree.root, { "src/components/PricingCard.tsx": CARD, "src/lib/steps.ts": STEPS, "src/lib/cache.ts": CACHE });
    const typecheck = compareGate(await runner.run(stack.gates.get("typecheck")!), baseline.get("typecheck"));
    const reviewer = new Reviewer({ client: runClient(f.config, store), config: f.config, worktree, stack, runner, baseline, events, store, map: new RepoMap(worktree.root, { protectedPaths: stack.protectedPaths }), cacheDir: null });
    const plan = { tasks: [task("T1", "Pricing", ["src/types.ts"])] };
    await reviewer.review({ task: parsePlan(plan).tasks[0]!, diff: await worktree.patch(10), gates: [typecheck] });
    const record = JSON.parse(fs.readFileSync(join(store.taskDir("T1"), "review.json"), "utf8")) as ReviewRecord;
    fs.writeFileSync(store.planPath, JSON.stringify(plan));
    store.writeRun({ status: "done" });
    check({ record, events: readEvents(store.eventsPath), llm: f.llm, root: worktree.root, followUps: reviewer.takeFollowUps("T1").length, report: () => renderReport(loadRun(store)),
      reasons: Object.fromEntries([...record.rejected, ...record.abstained, ...record.questions].map((c) => [c.id, c.reason])) });
  });

test("claims that were wrong before never become findings", () => replayed({}, ({ record, reasons, events, llm, root, followUps }) => {
  assert.deepEqual([record.findings, followUps], [[], 0], "I8: nothing unconfirmed is a finding");
  assert.deepEqual(reasons, { C1: "verify.requires_type_violation", C2: "verify.unseen_code", C3: "confirm.test_passes", C4: "challenge.defence_holds" });
  assert.deepEqual(record.questions.map((q) => [q.id, q.outcome]), [["C3", "accept"]]);
  assert.ok(!fs.readdirSync(join(root, "tests")).some((f) => f.startsWith("harness-confirm-")), "the confirming test is removed");
  const verify = llm.chats.filter((b) => stepOf(b) === "verify");
  assert.ok(verify.some((b) => b.messages.some((m) => /export (type PlanIcon|interface Plan)/.test(textOf(m)))), "the verifier saw the declared type");
  assert.ok(!verify.some((b) => /severity|confidence/i.test(lastOf(b))), "verification never sees severity");
  assert.equal(events.find((e) => e.stage === "review.judge" && e.reason === "verify.unseen_code")?.kind, "skipped");
}));

test("claims left when the verifier's budget is spent are recorded, not dropped", () => replayed({ top: { maxVerifierCalls: 1 } }, ({ record, reasons, events, report }) => {
  assert.deepEqual([reasons["C3"], reasons["C4"], record.findings], ["verify.abstained", "verify.abstained", []]);
  assert.match(events.find((e) => e.stage === "review.verify" && e.kind === "skipped")?.detail ?? "", /verifier budget \(maxVerifierCalls 1\) is spent; 1 claims left unverified/);
  assert.match(report(), /Not verified \(T1, `src\/lib\/cache\.ts:4`, the run's verifier budget .*\): A publish can be served stale/);
}));

test("a stack's review notes reach the reviewer and the verifier", () => replayed({ stack: { reviewNotes: ["Astro escapes {expression} output; only set:html inserts raw HTML."] } }, ({ llm }) => {
  for (const step of ["review", "verify"]) assert.ok(systemOf(llm.chats.find((b) => stepOf(b) === step)!).includes("- Astro escapes {expression} output; only set:html inserts raw HTML."), step);
  assert.ok(reasonText("request.nothing_to_check") !== "");
}));

test("Confirmer falls back to built-in node --test for JS modules when no test gate exists, and cleans up", () => withFixture({
  script: {
    confirm: [
      confirmTest(
        "tests/harness-confirm-self-G1.test.mjs",
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { double } from "../src/math.js";\ntest("doubles", () => { assert.equal(double(3), 6); });\n',
      ),
      confirmTest(
        "tests/harness-confirm-self-G2.test.mjs",
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { double } from "../src/math.js";\ntest("identity", () => { assert.equal(double(3), 3); });\n',
      ),
    ],
  },
}, async (f) => {
  writeFiles(f.repo, { "src/math.js": "export const double = (n) => n;\n" });
  const store = storeOf(f, "self-check");
  const events = new Events(store.eventsPath, "self-check");
  const stack = parseStack("js-only", { detect: ["src/math.js"], framework: { name: "JavaScript" }, gates: { noop: { argv: ["node", "-e", "0"], scope: "project" } }, alwaysGates: ["noop"] });
  const runner = new Runner(f.repo, gateEnv(f.env, []));
  const confirmer = new Confirmer({
    ctx: { client: runClient(f.config, store), config: f.config, events, task: null, label: "final.review", root: f.repo, protectedPaths: stack.protectedPaths, map: null, framework: { known: false, name: "JavaScript", package: "", declared: null, installed: null, major: null, source: "none", notes: [] }, retriever: null, notes: [] },
    stack, runner, baseline: new Map(), name: "self",
  });
  const baseClaim = { outcome: "accept" as const, reason: "request.gap", reasons: ["does not double"], severity: "high" as const, verdict: null, citations: [], finding: { file: "src/math.js", line: 1, severity: "high" as const, confidence: "medium" as const, problem: "Does not double.", evidence: "export const double = (n) => n;", mechanism: "returns n", preconditions: "", foundBy: ["request-check"] } };

  const confirmed = await confirmer.confirm({ ...baseClaim, id: "G1" });
  assert.equal(confirmed.status, "confirmed", JSON.stringify(confirmed));
  assert.equal(confirmed.test.path, "tests/harness-confirm-self-G1.test.mjs");
  assert.equal(fs.existsSync(join(f.repo, "tests")), false, "temp test file and empty tests/ folder must be removed");
  assert.ok(lastOf(f.llm.chats.find((b) => stepOf(b) === "confirm")!).includes("node:test"), "fallback prompt includes node:test hint");

  const passing = await confirmer.confirm({ ...baseClaim, id: "G2" });
  assert.equal(passing.status, "question");
  assert.equal(passing.reason, "confirm.test_passes");
  assert.equal(fs.existsSync(join(f.repo, "tests")), false);
}));

test("Confirmer keeps confirm.no_gate for non-Node stacks without a test gate", () => withFixture({}, async (f) => {
  writeFiles(f.repo, { "app.py": "def f(): return 1\n" });
  const store = storeOf(f, "py-only");
  const events = new Events(store.eventsPath, "py-only");
  const stack = parseStack("py-only", { detect: ["app.py"], framework: { name: "Python" }, gates: { noop: { argv: ["node", "-e", "0"], scope: "project" } }, alwaysGates: ["noop"] });
  const runner = new Runner(f.repo, gateEnv(f.env, []));
  const confirmer = new Confirmer({
    ctx: { client: runClient(f.config, store), config: f.config, events, task: null, label: "final.review", root: f.repo, protectedPaths: stack.protectedPaths, map: null, framework: { known: false, name: "Python", package: "", declared: null, installed: null, major: null, source: "none", notes: [] }, retriever: null, notes: [] },
    stack, runner, baseline: new Map(), name: "py",
  });
  const res = await confirmer.confirm({ id: "G1", outcome: "accept", reason: "request.gap", reasons: ["wrong"], severity: "high", verdict: null, citations: [], finding: { file: "app.py", line: 1, severity: "high", confidence: "medium", problem: "Returns 1.", evidence: "def f(): return 1", mechanism: "returns 1", preconditions: "", foundBy: ["request-check"] } });
  assert.equal(res.status, "question");
  assert.equal(res.reason, "confirm.test_not_writable");
  assert.match(res.detail, /^confirm\.no_gate:/);
  assert.equal(f.llm.chats.length, 0, "must not ask the model when no runner fits");
}));

test("Confirmer caps built-in fallback checks at 3 per review", () => withFixture({
  script: {
    confirm: [1, 2, 3].map((i) => confirmTest(
      `tests/harness-confirm-cap-G${i}.test.mjs`,
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n',
    )),
  },
}, async (f) => {
  writeFiles(f.repo, { "src/a.js": "export const a = 1;\n" });
  const store = storeOf(f, "cap");
  const events = new Events(store.eventsPath, "cap");
  const stack = parseStack("js-cap", { detect: ["src/a.js"], framework: { name: "JavaScript" }, gates: { noop: { argv: ["node", "-e", "0"], scope: "project" } }, alwaysGates: ["noop"] });
  const runner = new Runner(f.repo, gateEnv(f.env, []));
  const confirmer = new Confirmer({
    ctx: { client: runClient(f.config, store), config: f.config, events, task: null, label: "final.review", root: f.repo, protectedPaths: stack.protectedPaths, map: null, framework: { known: false, name: "JavaScript", package: "", declared: null, installed: null, major: null, source: "none", notes: [] }, retriever: null, notes: [] },
    stack, runner, baseline: new Map(), name: "cap",
  });
  const mk = (id: string) => ({ id, outcome: "accept" as const, reason: "request.gap", reasons: ["check"], severity: "high" as const, verdict: null, citations: [], finding: { file: "src/a.js", line: 1, severity: "high" as const, confidence: "medium" as const, problem: "Check.", evidence: "export const a = 1;", mechanism: "m", preconditions: "", foundBy: ["request-check"] } });
  for (const id of ["G1", "G2", "G3"]) {
    const r = await confirmer.confirm(mk(id));
    assert.equal(r.status, "question");
    assert.equal(r.reason, "confirm.test_passes");
  }
  const fourth = await confirmer.confirm(mk("G4"));
  assert.equal(fourth.status, "question");
  assert.match(fourth.detail, /^confirm\.fallback_limit:/);
  assert.equal(f.llm.chats.length, 3, "4th claim must not call the model");
}));

const MATH_JS = "src/lib/math.js";
const MATH_TASK = task("T1", "Add double", [MATH_JS]);
const MATH_TEST_T1 = "tests/harness-confirm-T1-G1.test.mjs";
const MATH_TEST_FINAL = "tests/harness-confirm-final-G1.test.mjs";
const MATH_TEST_CODE = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { double } from "../src/lib/math.js";\ntest("doubles", () => { assert.equal(double(3), 6); });\n';
const NO_TEST_GATE_SETUP = {
  files: { [MATH_JS]: "export function double(n) {\n  return n;\n}\n" },
  stack: { gates: { typecheck: { argv: [process.execPath, "tools/typecheck.mjs"], parser: "astro_check", costRank: 3 } }, alwaysGates: ["typecheck"] },
};
const mathBuggy = replace(MATH_JS, "  return n;", "  return n + 0;");
const mathFixedAfterBug = replace(MATH_JS, "  return n + 0;", "  return n * 2;");

test("follow-up task without a configured test gate fails when unfixed and passes with no stray tests/ when fixed", async () => {
  await withFixture({
    ...NO_TEST_GATE_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": mathFixedAfterBug,
      request: [json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_T1, MATH_TEST_CODE),
    },
  }, async (f) => {
    const res = await pipelineFor(f).start({ repo: f.repo, request: "Double the input." });
    assert.deepEqual([res.status, res.exitCode, res.outcome?.tasks.map((t) => [t.id, t.status])], ["done", 0, [["T1", "done"], ["T1R1", "done"]]]);
    const tree = String(storeOf(f, res.runId).readRun()["worktree"]);
    assert.match(fs.readFileSync(join(tree, MATH_JS), "utf8"), /return n \* 2;/);
    assert.equal(fs.existsSync(join(tree, "tests")), false, "must not leave a stray tests/ folder in a project without tests");
  });

  await withFixture({
    ...NO_TEST_GATE_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": replace(MATH_JS, "  return n + 0;", "  return n + 0; // still wrong"),
      "T1R1 fix": replace(MATH_JS, "  return n + 0; // still wrong", "  return n + 0; // still wrong"),
      request: [json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_T1, MATH_TEST_CODE),
    },
  }, async (f) => {
    const res = await pipelineFor(f).start({ repo: f.repo, request: "Double the input." });
    assert.deepEqual([res.status, res.exitCode, res.outcome?.tasks.map((t) => [t.id, t.status])], ["failed", 1, [["T1", "done"], ["T1R1", "blocked"]]]);
    const tree = String(storeOf(f, res.runId).readRun()["worktree"]);
    assert.equal(fs.existsSync(join(tree, "tests")), false, "failed follow-up must also leave no stray tests/ folder");
  });
});

test("pipeline.repair() without a configured test gate reverts failed repairs and cleans up passing ones", async () => {
  await withFixture({
    ...NO_TEST_GATE_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": mathFixedAfterBug,
      request: [json({ items: [] }), json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_FINAL, MATH_TEST_CODE),
    },
  }, async (f) => {
    const pipeline = pipelineFor(f);
    const first = await pipeline.start({ repo: f.repo, request: "Double the input." });
    assert.equal(first.outcome?.defects.length, 1);
    const fixed = await pipeline.repair(first.runId);
    assert.deepEqual([fixed.status, fixed.exitCode, fixed.outcome?.defects], ["done", 0, []]);
    const tree = String(storeOf(f, first.runId).readRun()["worktree"]);
    assert.match(fs.readFileSync(join(tree, MATH_JS), "utf8"), /return n \* 2;/);
    assert.equal(fs.existsSync(join(tree, "tests")), false, "passing repair must not leave a stray tests/ folder");
  });

  await withFixture({
    ...NO_TEST_GATE_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": replace(MATH_JS, "  return n + 0;", "  return n + 0; // still wrong"),
      "T1R1 fix": replace(MATH_JS, "  return n + 0; // still wrong", "  return n + 0; // still wrong"),
      request: [json({ items: [] }), json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_FINAL, MATH_TEST_CODE),
    },
  }, async (f) => {
    const pipeline = pipelineFor(f);
    const first = await pipeline.start({ repo: f.repo, request: "Double the input." });
    assert.equal(first.outcome?.defects.length, 1);
    const after = await pipeline.repair(first.runId);
    assert.deepEqual([after.status, after.exitCode, after.outcome?.defects.map((d) => d.tried)], ["done", 0, [true]]);
    const tree = String(storeOf(f, first.runId).readRun()["worktree"]);
    assert.doesNotMatch(fs.readFileSync(join(tree, MATH_JS), "utf8"), /still wrong/);
    assert.equal(fs.existsSync(join(tree, "tests")), false, "failed repair must not leave a stray tests/ folder");
  });
});

test("missing configured test gate falls back cleanly, ignores decoy runner tests, and cleans up", async () => {
  const MISSING_TEST_SETUP = {
    files: {
      [MATH_JS]: "export function double(n) {\n  return n;\n}\n",
      "tests/decoy.spec.ts": 'import { expect, test } from "vitest";\ntest("decoy", () => expect(1).toBe(1));\n',
    },
    stack: {
      gates: {
        typecheck: { argv: [process.execPath, "tools/typecheck.mjs"], parser: "astro_check", costRank: 3 },
        unit: { argv: ["nonexistent-test-runner-xyz", "{tests}"], scope: "tests", costRank: 4 },
      },
      alwaysGates: ["typecheck"],
    },
  };
  await withFixture({
    ...MISSING_TEST_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": mathFixedAfterBug,
      request: [json({ items: [] }), json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_FINAL, MATH_TEST_CODE),
    },
  }, async (f) => {
    const pipeline = pipelineFor(f);
    const first = await pipeline.start({ repo: f.repo, request: "Double the input." });
    assert.equal(first.outcome?.defects.length, 1);
    const confirmPrompt = lastOf(f.llm.chats.find((b) => stepOf(b) === "confirm")!);
    assert.ok(!confirmPrompt.includes("vitest"), "must not show an example written for the missing test runner");
    const fixed = await pipeline.repair(first.runId);
    assert.deepEqual([fixed.status, fixed.exitCode, fixed.outcome?.defects], ["done", 0, []]);
    const tree = String(storeOf(f, first.runId).readRun()["worktree"]);
    assert.match(fs.readFileSync(join(tree, MATH_JS), "utf8"), /return n \* 2;/);
    assert.deepEqual(fs.readdirSync(join(tree, "tests")), ["decoy.spec.ts"], "must not leave harness-confirm test behind");
  });

  await withFixture({
    ...MISSING_TEST_SETUP,
    script: {
      plan: planReply([MATH_TASK]),
      "T1 implement": mathBuggy,
      "T1R1 implement": replace(MATH_JS, "  return n + 0;", "  return n + 0; // still wrong"),
      "T1R1 fix": replace(MATH_JS, "  return n + 0; // still wrong", "  return n + 0; // still wrong"),
      request: [json({ items: [] }), json({ items: [{ requirement: "Double the input.", status: "missing", file: MATH_JS, why: "Returns n unchanged." }] }), json({ items: [] })],
      confirm: confirmTest(MATH_TEST_FINAL, MATH_TEST_CODE),
    },
  }, async (f) => {
    const pipeline = pipelineFor(f);
    const first = await pipeline.start({ repo: f.repo, request: "Double the input." });
    assert.equal(first.outcome?.defects.length, 1);
    const after = await pipeline.repair(first.runId);
    assert.deepEqual([after.status, after.exitCode, after.outcome?.defects.map((d) => d.tried)], ["done", 0, [true]]);
    const tree = String(storeOf(f, first.runId).readRun()["worktree"]);
    assert.doesNotMatch(fs.readFileSync(join(tree, MATH_JS), "utf8"), /still wrong/);
    assert.deepEqual(fs.readdirSync(join(tree, "tests")), ["decoy.spec.ts"], "failed repair must be undone with no stray test left behind");
  });
});

test("fallback test confirms only AssertionError, leaving TypeError/ENOENT not checked", () => withFixture({
  script: {
    confirm: [
      confirmTest(
        "tests/harness-confirm-guard-G1.test.mjs",
        'import test from "node:test";\ntest("boom", () => { throw new TypeError("bad call"); });\n',
      ),
      confirmTest(
        "tests/harness-confirm-guard-G2.test.mjs",
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("real", () => { assert.equal(1, 2); });\n',
      ),
    ],
  },
}, async (f) => {
  writeFiles(f.repo, { "src/a.js": "export const a = 1;\n" });
  const store = storeOf(f, "guard");
  const events = new Events(store.eventsPath, "guard");
  const stack = parseStack("js-guard", { detect: ["src/a.js"], framework: { name: "JavaScript" }, gates: { noop: { argv: [process.execPath, "-e", "0"], scope: "project" } }, alwaysGates: ["noop"] });
  const runner = new Runner(f.repo, gateEnv(f.env, []));
  const confirmer = new Confirmer({
    ctx: { client: runClient(f.config, store), config: f.config, events, task: null, label: "final.review", root: f.repo, protectedPaths: stack.protectedPaths, map: null, framework: { known: false, name: "JavaScript", package: "", declared: null, installed: null, major: null, source: "none", notes: [] }, retriever: null, notes: [] },
    stack, runner, baseline: new Map(), name: "guard",
  });
  const mk = (id: string) => ({ id, outcome: "accept" as const, reason: "request.gap", reasons: ["check"], severity: "high" as const, verdict: null, citations: [], finding: { file: "src/a.js", line: 1, severity: "high" as const, confidence: "medium" as const, problem: "Check.", evidence: "export const a = 1;", mechanism: "m", preconditions: "", foundBy: ["request-check"] } });
  const crash = await confirmer.confirm(mk("G1"));
  assert.equal(crash.status, "question");
  assert.equal(crash.reason, "confirm.test_not_writable");
  assert.match(crash.detail, /^confirm\.test_non_assertion:/);
  const real = await confirmer.confirm(mk("G2"));
  assert.equal(real.status, "confirmed");
}));
