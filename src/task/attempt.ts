// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { Config } from "../config.ts";
import { PathError } from "../errors.ts";
import { isFile, join } from "../fsx.ts";
import type { FigmaTools } from "../figma/tools.ts";
import { type Comparison, type Results, compareGate, isOkComparison } from "../gates/baseline.ts";
import type { Diagnostic, Gate, Stack } from "../gates/gate.ts";
import type { GateResult, Runner } from "../gates/runner.ts";
import { SYNTAX, checkSyntax } from "../gates/syntax.ts";
import type { Client } from "../model/client.ts";
import { BYTES_PER_TOKEN } from "../model/tokens.ts";
import { type Task, acceptanceTests, taskText, writable } from "../plan/plan.ts";
import { NODE_FALLBACK_GATE, isNodeTestFile, runnableTestGate } from "../review/confirm.ts";
import type { RepoMap } from "../repo/map.ts";
import { normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";
import type { Worktree } from "../repo/worktree.ts";
import type { EventFields, Events, Kind, Stage } from "../state/events.ts";
import type { RunStore } from "../state/run-store.ts";
import { clip } from "../text.ts";
import { fence } from "../untrusted.ts";
import { renderDiagnostics } from "./diagnostics.ts";
import type { Edit } from "./edits.ts";
import type { Summarizer } from "./summarizer.ts";

/** Reviews one task's change. Findings go to the events and the records; they never decide whether a task is done. */
export interface TaskReviewer {
  review(o: { task: Task; diff: string; gates: readonly Comparison[] }): Promise<void>;
}

/** What working on a task needs from the run. */
export interface TaskContext {
  client: Client;
  config: Config;
  worktree: Worktree;
  stack: Stack;
  runner: Runner;
  baseline: Results;
  events: Events;
  store: RunStore;
  /** null skips review */
  reviewer: TaskReviewer | null;
  /** the context map of the worktree, scanned again before each gather */
  map: RepoMap | null;
  summarizer: Summarizer | null;
  /** the designs the user linked to */
  figma?: FigmaTools | null | undefined;
}

export interface TaskOptions {
  /** one-line summaries of tasks already committed */
  done?: readonly string[];
  /** files the plan gives to tasks still to come, each with that task's id */
  reserved?: ReadonlyMap<string, string>;
  /** files the harness wrote before the task ran; not changes of the task while they are as they were */
  seeded?: readonly string[];
}

/** A check of a task. gate is null for a name the acceptance list uses but the stack does not define: always skipped, always blocking. */
export interface TaskGate { name: string; blocking: boolean; gate: Gate | null }
export interface Failing { check: TaskGate; comparison: Comparison }

/** Ends the task as blocked. */
export class Blocked extends Error {
  /** a reason code */
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

const MAX_REQUEST_CHARS = 6000;
/** A planned task always declares files to change, so ending with nothing changed means it did not do its job. */
const NO_CHANGES = "task.no_changes";

/** One go at a task: what it has touched, its checks, and its saved state. Shared by both ways of doing the work. */
export class Attempt {
  readonly ctx: TaskContext;
  readonly task: Task;
  readonly done: readonly string[];
  readonly reserved: ReadonlyMap<string, string>;
  readonly nonce = randomBytes(6).toString("hex");
  readonly touched = new Set<string>();
  readonly created = new Set<string>();
  fixRounds = 0;
  lastGates: Comparison[] = [];
  /** valid edits of a reply whose other edits were refused, kept for blocked.patch */
  pendingEdits: Edit[] = [];
  readonly #seeded: Map<string, Buffer>;
  #askedForChanges = false;
  #startedAt: string | null = null;

  constructor(ctx: TaskContext, task: Task, { done = [], reserved = new Map(), seeded = [] }: TaskOptions) {
    this.ctx = ctx;
    this.task = task;
    this.done = done;
    this.reserved = reserved;
    this.#seeded = new Map(seeded.flatMap((p) => {
      const rel = normalizedOrNull(p);
      const data = rel === null ? null : this.read(rel);
      return rel === null || data === null ? [] : [[rel, data] as const];
    }));
  }

  /** @returns a file of the worktree, or null when it does not exist or may not be read */
  read(rel: string): Buffer | null {
    try {
      const full = resolveInWorktree(this.ctx.worktree.root, rel);
      return isFile(full) ? fs.readFileSync(full) : null;
    } catch (error) {
      if (error instanceof PathError) return null;
      throw error;
    }
  }

  // --- records ---

  emit(stage: Stage, kind: Kind, fields: EventFields = {}): void {
    this.ctx.events.emit(stage, kind, { task: this.task.id, attempt: this.fixRounds + 1, ...fields, ...(fields.detail ? { detail: clip(fields.detail, 300) } : {}) });
  }

  /** Save the task's state, so a stopped run can go on from here. */
  save(state: string, { commit = null, reason = null }: { commit?: string | null; reason?: string | null } = {}): void {
    this.ctx.store.writeTaskState(this.task.id, { id: this.task.id, state, fixRounds: this.fixRounds, commit, reason,
      touched: [...this.touched].sort(), created: [...this.created].sort() });
  }

  // --- prompt text ---

  fence(text: string): string { return fence(text, this.nonce); }

  /** @returns the task as planned, fenced (planner output is model output, I9) */
  taskText(): string { return this.fence(taskText(this.task)); }

  /**
   * The request the plan came from. A planner that sums up a task drops details (a live run lost every colour value of
   * a theme), so whoever does the work sees the request itself for exact values, names and text.
   * @param room available prompt tokens; a large one lets a longer request through
   * @returns null when the run has no request.md
   */
  requestText(room = 0): string | null {
    const text = (this.ctx.store.readRequest() ?? "").trim();
    if (text === "") return null;
    const limit = Math.min(Math.max(Math.floor(room * 0.2 * BYTES_PER_TOKEN), MAX_REQUEST_CHARS), MAX_REQUEST_CHARS * 4);
    return this.fence(text.length > limit ? `${clip(text, limit)}\n[request cut at ${limit} characters]` : text);
  }

  /** @returns the new problems of failing checks, for a prompt; the caller fences them */
  problems(diagnostics: readonly Diagnostic[]): string {
    return renderDiagnostics(diagnostics, { root: this.ctx.worktree.root, stack: this.ctx.stack, map: this.ctx.map });
  }

  // --- checks ---

  /** Run the task's checks. @returns the blocking ones that are not ok. @throws Blocked when one cannot run */
  async runGates(): Promise<Failing[]> {
    const { runner, baseline, store, worktree } = this.ctx;
    this.save("gating");
    this.emit("task.gates", "stage_started");
    const files = [...this.touched].filter((rel) => isFile(join(worktree.root, rel))).sort();
    const tests = acceptanceTests(this.task);
    const results: Failing[] = [];
    for (const check of this.#checks()) {
      const base = baseline.get(check.name) ?? null;
      const runWith = check.gate === NODE_FALLBACK_GATE ? runner.asNode() : runner;
      const current = check.gate === null ? undefinedGate(check.name)
        : base?.status === "skipped" ? base // its tool was missing at intake; running it again cannot help
          : await runWith.run(check.gate, { files, tests });
      const comparison = compareGate(current, base, check.gate?.scope === "tests" && tests.length > 0);
      this.#emitGate(check, comparison);
      results.push({ check, comparison });
    }
    // Before the task's own checks are believed: files none of them opens must be readable too.
    const broken = this.ctx.stack.gates.has(SYNTAX) ? null
      : await checkSyntax({ root: worktree.root, files, before: (rel) => worktree.committed(rel), runner, scratch: join(store.taskDir(this.task.id), "syntax") });
    if (broken !== null) {
      const own = { check: { name: SYNTAX, blocking: true, gate: null }, comparison: compareGate(broken, null) };
      this.#emitGate(own.check, own.comparison);
      results.unshift(own);
    }
    this.lastGates = results.map((r) => r.comparison);
    store.writeTaskFile(this.task.id, `gates-${this.fixRounds}.json`, this.lastGates.map((c) => c.current));
    this.emit("task.gates", "stage_finished");
    const failing = results.filter(({ check, comparison: c }) => check.blocking && !isOkComparison(c) && !this.#harmlessSkip(check, c));
    const skipped = failing.find((f) => f.comparison.verdict === "skipped");
    if (skipped) throw new Blocked(`gate.skipped:${skipped.check.name}`, skipped.comparison.current.reason ?? "");
    return failing;
  }

  /** @returns new problems of the failing checks, at most maxDiagnostics */
  diagnostics(failing: readonly Failing[]): Diagnostic[] {
    return failing.flatMap(({ check, comparison: c }) => (c.newDiagnostics.length > 0 ? c.newDiagnostics : [{
      file: null, line: null, col: null, code: check.name, severity: "error", message: c.current.reason ?? `${check.name} ${c.current.status}`,
    }])).slice(0, this.ctx.config.limits.maxDiagnostics);
  }

  // The task's gate items plus alwaysGates, plus the test gate when tests are listed, cheapest first.
  #checks(): TaskGate[] {
    const { stack, store, baseline } = this.ctx;
    const names = new Set([...this.task.acceptance.flatMap((a) => (a.kind === "gate" ? [a.gate] : [])), ...stack.alwaysGates]);
    const tests = acceptanceTests(this.task);
    const unit = runnableTestGate(stack, baseline);
    if (unit && tests.length > 0) names.add(unit.name);
    const list = [...names].map((name) => stack.gates.get(name) ?? name).sort((a, b) => rank(a) - rank(b))
      .map((g) => (typeof g === "string" ? { name: g, blocking: true, gate: null } : { name: g.name, blocking: g.blocking, gate: g }));
    // Repair/follow-up tasks carrying confirm-test.json must still run their confirming test when no configured test gate can run.
    if (unit === undefined && tests.length > 0 && tests.every(isNodeTestFile) && isFile(join(store.taskDir(this.task.id), "confirm-test.json"))) {
      list.push({ name: NODE_FALLBACK_GATE.name, blocking: true, gate: NODE_FALLBACK_GATE });
    }
    return list;
  }

  // A gate that could not run says nothing about this task when the task does not name it and it did not run at intake
  // either: it is recorded and does not block. One the task names, one that ran at intake, and one the stack does not
  // define still block.
  #harmlessSkip(check: TaskGate, c: Comparison): boolean {
    if (c.verdict !== "skipped" || check.gate === null || this.task.acceptance.some((a) => a.kind === "gate" && a.gate === check.name)) return false;
    return (this.ctx.baseline.get(check.name)?.status ?? "skipped") === "skipped";
  }

  #emitGate(check: TaskGate, c: Comparison): void {
    const subject = check.name;
    const { status, ms, reason } = c.current;
    const why = reason ?? `${c.newDiagnostics.length} new problems`;
    if (isOkComparison(c)) this.emit("task.gates", "accepted", { subject, detail: c.verdict, ms });
    else if (this.#harmlessSkip(check, c)) this.emit("task.gates", "skipped", { subject, detail: `could not run, not blocking: ${reason}` });
    // An advisory gate (format, by default) never stops a task, so it is not counted as a rejected output.
    else if (!check.blocking) this.emit("task.gates", "skipped", { subject, detail: `advisory, not blocking: ${why}` });
    else this.emit("task.gates", "rejected", { subject, reason: `gate.${status === "skipped" || status === "timeout" ? status : "failed"}:${subject}`, detail: why, ms });
  }

  // --- a task that changed nothing ---

  /** Remember the last commit: a framework's own tool may save its work with git, and that is a change of the task too. */
  async started(): Promise<void> { this.#startedAt = await this.ctx.worktree.head(); }

  /** @returns the current commit when a framework's own tool committed past the task's starting point, or null */
  async movedHead(): Promise<string | null> {
    if (this.#startedAt === null) return null;
    const head = await this.ctx.worktree.head();
    return head === this.#startedAt ? null : head;
  }

  /** @returns whether the worktree differs from the last commit, apart from seeded files left as they were */
  async hasChanges(): Promise<boolean> {
    if ((await this.movedHead()) !== null) return true;
    return (await this.ctx.worktree.changedFiles()).some((rel) => {
      const seeded = this.#seeded.get(normalizedOrNull(rel) ?? rel);
      return seeded === undefined || this.read(rel)?.equals(seeded) !== true;
    });
  }

  /**
   * A task whose checks pass but that changed nothing gets one more round, told so. Passing checks prove nothing here:
   * they passed before the task too (I7).
   * @throws Blocked when it was asked once already, or no round is left
   */
  requireAnotherRound(maxRounds: number): void {
    const files = this.declaredFiles();
    this.emit("task.apply", "rejected", { subject: "task", reason: NO_CHANGES, detail: `nothing changed in ${files}` });
    if (this.#askedForChanges) throw new Blocked(NO_CHANGES, `the task made no changes to ${files}, even after a round that asked for them`);
    if (this.fixRounds >= maxRounds) throw new Blocked(NO_CHANGES, `the task made no changes to ${files}, and no round was left to ask again`);
    this.#askedForChanges = true;
  }

  /** @returns the files the task was to create, modify or delete */
  declaredFiles(): string {
    return [...new Set([...writable(this.task), ...this.task.files.delete])].join(", ");
  }
}

function rank(gate: Gate | string): number {
  return typeof gate === "string" ? -1 : gate.costRank;
}

function undefinedGate(name: string): GateResult {
  return { gate: name, status: "skipped", exitCode: null, diagnostics: [], reason: `the stack defines no gate named ${name}`, ms: 0, argv: [] };
}
