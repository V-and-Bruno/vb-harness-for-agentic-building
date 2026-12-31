// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import type { Config } from "./config.ts";
import type { FigmaTools } from "./figma/tools.ts";
import { dirname, isFile, join, readJson, writeAtomic, writeJson } from "./fsx.ts";
import { type Comparison, compareGate, isOkComparison } from "./gates/baseline.ts";
import type { Setup } from "./intake.ts";
import type { Client } from "./model/client.ts";
import { type Json, isObject } from "./parse.ts";
import { type Plan, type Task, ordered, planJson, writable } from "./plan/plan.ts";
import { RepoMap } from "./repo/map.ts";
import { normalizePath, normalizedOrNull, resolveInWorktree } from "./repo/paths.ts";
import { writeReport } from "./report/render.ts";
import { NODE_FALLBACK_GATE, isNodeTestFile, removeTempTest, runnableTestGate } from "./review/confirm.ts";
import { addDefects, repairedBy, shownDefects, uncheckedOf, type UncheckedSummary } from "./review/defects.ts";
import { Reviewer, TYPE_PARSERS } from "./review/reviewer.ts";
import type { TaskContext } from "./task/attempt.ts";
import { type Outcome, REVIEW_CONTEXT, TaskLoop } from "./task/loop.ts";
import { Summarizer } from "./task/summarizer.ts";

/** How a task ended within a run; a skipped one never ran. */
export type TaskOutcome = Omit<Outcome, "status"> & { status: Outcome["status"] | "skipped" };

export interface RunOutcome {
  tasks: TaskOutcome[];
  integration: Comparison[];
  /** 0: all done and integration green, 1: blocked or regressed, 2: stopped or the model went away */
  exitCode: 0 | 1 | 2;
  /** mistakes that a test proved and that are still there: everything was built, and this is wrong with it */
  defects: ReturnType<typeof shownDefects>;
  /** request points the review doubted and could not check (never defects: I8) */
  unchecked: UncheckedSummary;
}

export interface RunOptions {
  config: Config;
  client: Client;
  setup: Setup;
  cacheDir: string | null;
  /** asked between tasks: true ends the run "stopped", so resume can continue it */
  stop?: (() => boolean) | undefined;
  /** the context map from planning */
  map?: RepoMap | null | undefined;
  /** the designs the user linked to */
  figma?: FigmaTools | null | undefined;
}

const STOPPED_BY_USER = "stopped by the user; harness resume continues the run";
const STATUS = ["done", "failed", "stopped"] as const;

/** The task queue, the integration checks and the final review of one run (DESIGN.md 5). */
export class Run {
  readonly #o: RunOptions;
  readonly #ctx: TaskContext;
  readonly #reviewer: Reviewer | null;

  constructor(options: RunOptions) {
    const { config, client, setup, cacheDir } = options;
    this.#o = options;
    const map = options.map ?? new RepoMap(setup.worktree.root, { cacheDir, protectedPaths: setup.stack.protectedPaths });
    this.#reviewer = config.review === "off" ? null : new Reviewer({ ...setup, client, config, map, cacheDir });
    this.#ctx = { ...setup, client, config, map, reviewer: this.#reviewer, summarizer: new Summarizer(client), figma: options.figma };
  }

  /**
   * Run every task in dependency order. Dependants of a task that is not done are skipped; independent tasks go on. A
   * model outage stops the queue, and so does a stop request: it is asked before each task, before integration and before
   * the final review, never in the middle of a task, so committed work stays.
   * @param resume continue each task from its saved state instead of starting fresh
   */
  async execute(given: Plan, resume = false): Promise<RunOutcome> {
    const { store, worktree } = this.#o.setup;
    let plan = given;
    writeJson(store.planPath, planJson(plan));
    store.updateRun({ status: "running" });
    const outcomes = new Map<string, TaskOutcome>();
    let halt: string | null = null;
    const stopped = (): void => {
      if (halt === null && this.#o.stop?.() === true) halt = STOPPED_BY_USER;
    };
    const queue = ordered(plan);
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
      stopped();
      const missing = task.dependsOn.find((d) => outcomes.get(d)?.status !== "done");
      if (halt !== null || missing !== undefined) {
        outcomes.set(task.id, this.#skip(task, halt ?? `depends on ${missing}, which is ${outcomes.get(missing ?? "")?.status ?? "not done"}`));
        continue;
      }
      const saved = resume ? store.readTaskState(task.id) : null;
      if (resume && ["pending", "skipped"].includes(String(saved?.["state"] ?? "pending"))) {
        // A stop before the task saved any state can still leave edits behind: start from the last commit.
        const created = Array.isArray(saved?.["created"]) ? saved["created"].filter((p) => typeof p === "string") : [];
        if (created.length > 0 || (await worktree.isDirty())) await worktree.revert(created);
      }
      const done = plan.tasks.filter((t) => outcomes.get(t.id)?.status === "done").map((t) => `${t.id}: ${t.title}`);
      const outcome = await this.#runTask(task, saved, done, queue);
      outcomes.set(task.id, outcome);
      if (outcome.reason === "model.unavailable") halt = "the model server is unavailable";
      const extra = outcome.status === "done" ? this.#followUps(plan, task) : [];
      plan = { ...plan, tasks: [...plan.tasks, ...extra] };
      queue.unshift(...extra);
    }
    stopped();
    const integration = halt === null ? await this.#integrate(plan, outcomes) : [];
    stopped();
    if (halt === null) await this.#finalReview(integration, [...outcomes.values()]);
    if (halt === null) plan = this.#giveUpRepairs(plan, outcomes);
    return this.#finish([...outcomes.values()], halt === null ? integration : [], halt !== null);
  }

  // Finished tasks keep their outcome on resume; skipped tasks and those stopped by a model outage run again.
  #runTask(task: Task, saved: Json | null, done: string[], later: readonly Task[]): Promise<Outcome> {
    const loop = new TaskLoop(this.#ctx);
    const options = { done, reserved: reservedFiles(later), seeded: this.#seed(task) };
    const state = String(saved?.["state"] ?? "pending");
    const before = { id: task.id, fixRounds: Number(saved?.["fixRounds"]) || 0, gates: [] };
    if (saved === null || state === "pending" || state === "skipped") return loop.run(task, options);
    if (state === "done") {
      const commit = typeof saved["commit"] === "string" ? saved["commit"] : null;
      return Promise.resolve({ ...before, status: "done", commit, reason: null, detail: "finished before resume" });
    }
    if (state !== "blocked") return loop.resume(task, saved, options);
    if (saved["reason"] === "model.unavailable") return loop.run(task, options);
    return Promise.resolve({ ...before, status: "blocked", commit: null, reason: typeof saved["reason"] === "string" ? saved["reason"] : null, detail: "blocked before resume" });
  }

  #skip(task: Task, why: string): TaskOutcome {
    const { events, store } = this.#o.setup;
    events.emit("task.gather", "skipped", { task: task.id, subject: "task", detail: why });
    store.writeTaskState(task.id, { id: task.id, state: "skipped", reason: why });
    return { id: task.id, status: "skipped", commit: null, fixRounds: 0, reason: null, detail: why, gates: [] };
  }

  // Confirmed review claims of a finished task become fix tasks that run next. Each keeps its failing test in
  // tasks/<id>/confirm-test.json until it runs, and the plan on disk lists it, so a resumed run has it too.
  #followUps(plan: Plan, task: Task): Task[] {
    const { events, store } = this.#o.setup;
    const extra = (this.#reviewer?.takeFollowUps(task.id) ?? []).filter((f) => !plan.tasks.some((t) => t.id === f.task.id));
    for (const { task: fix, test } of extra) {
      store.writeTaskFile(fix.id, "confirm-test.json", test);
      events.emit("review.confirm_test", "split", { task: task.id, subject: fix.id, detail: `fix task for a claim confirmed by ${test.path}` });
    }
    const tasks = extra.map((f) => f.task);
    if (tasks.length > 0) writeJson(store.planPath, planJson({ ...plan, tasks: [...plan.tasks, ...tasks] }));
    return tasks;
  }

  // A repair that did not work is undone, so the build is what it was before: finished, with the mistake still in it.
  #giveUpRepairs(plan: Plan, outcomes: Map<string, TaskOutcome>): Plan {
    const { store } = this.#o.setup;
    const failed = [...outcomes.values()].flatMap((o) => {
      const defect = o.status === "blocked" ? repairedBy(store, o.id) : null;
      return defect === null ? [] : [{ id: o.id, defect }];
    });
    if (failed.length === 0) return plan;
    addDefects(store, failed.map(({ defect }) => ({ ...defect, tried: true })));
    for (const { id } of failed) outcomes.delete(id);
    const left = { ...plan, tasks: plan.tasks.filter((t) => !failed.some((f) => f.id === t.id)) };
    writeJson(store.planPath, planJson(left));
    return left;
  }

  // Write a follow-up task's failing test into the worktree before the task runs.
  #seed(task: Task): string[] {
    const { store, worktree, stack } = this.#o.setup;
    const file = join(store.taskDir(task.id), "confirm-test.json");
    const saved = isFile(file) ? readJson(file) : null;
    if (!isObject(saved)) return [];
    const path = normalizePath(saved["path"]);
    const full = resolveInWorktree(worktree.root, path, stack.protectedPaths);
    if (!isFile(full)) writeAtomic(full, String(saved["content"] ?? ""));
    return [path];
  }

  // Integration gates and the full test suite, compared with the baseline (DESIGN.md 5.5).
  async #integrate(plan: Plan, outcomes: ReadonlyMap<string, TaskOutcome>): Promise<Comparison[]> {
    const { events, stack, baseline, runner, store, worktree } = this.#o.setup;
    events.emit("integration", "stage_started");
    const out: Comparison[] = [];
    for (const gate of [...stack.gates.values()].filter((g) => g.phase === "integration" || g.scope === "tests").sort((a, b) => a.costRank - b.costRank)) {
      const base = baseline.get(gate.name);
      const cmp = compareGate(base?.status === "skipped" ? base : await runner.run(gate), base);
      const { status, reason, ms } = cmp.current;
      if (isOkComparison(cmp)) events.emit("integration", "accepted", { subject: gate.name, detail: cmp.verdict, ms });
      else if (this.#neverRan(cmp)) events.emit("integration", "skipped", { subject: gate.name, detail: `could not run at baseline either: ${reason ?? ""}`.slice(0, 300), ms });
      else {
        const kind = status === "skipped" || status === "timeout" ? status : "failed";
        events.emit("integration", "rejected", { subject: gate.name, reason: `gate.${kind}:${gate.name}`, detail: (reason ?? `${cmp.newDiagnostics.length} new problems`).slice(0, 300), ms });
      }
      out.push(cmp);
    }
    // Re-run confirming tests saved by completed tasks when no configured test gate can run, cleaning up afterwards.
    if (runnableTestGate(stack, baseline) === undefined) {
      for (const task of plan.tasks) {
        if (outcomes.get(task.id)?.status !== "done") continue;
        const file = join(store.taskDir(task.id), "confirm-test.json");
        const saved = isFile(file) ? readJson(file) : null;
        if (!isObject(saved)) continue;
        const path = normalizePath(saved["path"]);
        if (!isNodeTestFile(path)) continue;
        const full = resolveInWorktree(worktree.root, path, stack.protectedPaths);
        const existed = isFile(full);
        const dirExisted = fs.existsSync(dirname(full));
        try {
          if (!existed) writeAtomic(full, String(saved["content"] ?? ""));
          const cmp = compareGate(await runner.asNode().run(NODE_FALLBACK_GATE, { tests: [path] }), null, true);
          const { status, reason, ms } = cmp.current;
          if (isOkComparison(cmp)) events.emit("integration", "accepted", { subject: NODE_FALLBACK_GATE.name, detail: `${task.id}: ${cmp.verdict}`, ms });
          else {
            const kind = status === "skipped" || status === "timeout" ? status : "failed";
            events.emit("integration", "rejected", { subject: NODE_FALLBACK_GATE.name, reason: `gate.${kind}:${NODE_FALLBACK_GATE.name}`, detail: `${task.id}: ${reason ?? `${cmp.newDiagnostics.length} new problems`}`.slice(0, 300), ms });
          }
          out.push(cmp);
        } finally {
          if (!existed) removeTempTest(worktree.root, path, !dirExisted);
        }
      }
    }
    events.emit("integration", "stage_finished");
    return out;
  }

  // The review of everything the run committed (DESIGN.md 5.5 step 2).
  async #finalReview(integration: readonly Comparison[], outcomes: readonly TaskOutcome[]): Promise<void> {
    const { worktree, stack, store } = this.#o.setup;
    const head = await worktree.head();
    if (this.#reviewer === null || head === worktree.baseSha || store.readRun()["reviewedHead"] === head) return;
    const typed = [...stack.gates.values()].filter((g) => TYPE_PARSERS.includes(g.parser ?? "")).map((g) => g.name);
    const ran = integration.filter((c) => typed.includes(c.gate));
    const done = outcomes.filter((o) => o.status === "done");
    const passed = ran.length > 0 ? ran.every(isOkComparison) : done.length > 0 && typed.some((g) => done.every((o) => o.gates.includes(g)));
    if (await this.#reviewer.final(await worktree.rangePatch(REVIEW_CONTEXT), passed)) store.updateRun({ reviewedHead: head });
  }

  async #finish(tasks: TaskOutcome[], integration: Comparison[], stopped: boolean): Promise<RunOutcome> {
    const { store, events, stack, worktree } = this.#o.setup;
    const green = tasks.every((t) => t.status === "done") &&
      integration.every((c) => isOkComparison(c) || stack.gates.get(c.gate)?.blocking === false || this.#neverRan(c));
    const exitCode = stopped ? 2 : green ? 0 : 1;
    const defects = shownDefects(store);
    const unchecked = uncheckedOf(store);
    store.updateRun({ status: STATUS[exitCode], exitCode, head: await worktree.head(), defects, unchecked });
    writeJson(join(store.dir, "integration.json"), integration.map((c) => ({ gate: c.gate, verdict: c.verdict, status: c.current.status, reason: c.current.reason })));
    events.emit("report", "stage_started");
    writeReport(store);
    events.emit("report", "stage_finished", { detail: "report.md" });
    return { tasks, integration, exitCode, defects, unchecked };
  }

  // A gate whose tool is missing now and was missing at intake says nothing about this run's changes.
  #neverRan(c: Comparison): boolean {
    return c.verdict === "skipped" && this.#o.setup.baseline.get(c.gate)?.status === "skipped";
  }
}

// The files that tasks still to come are planned to write or delete, each with the first task that plans it. An agent
// that writes one leaves its task with nothing to change, and a run whose work was all there failed for it.
function reservedFiles(tasks: readonly Task[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of tasks) {
    for (const file of [...writable(t), ...t.files.delete]) {
      const path = normalizedOrNull(file) ?? file;
      if (!out.has(path)) out.set(path, t.id);
    }
  }
  return out;
}
