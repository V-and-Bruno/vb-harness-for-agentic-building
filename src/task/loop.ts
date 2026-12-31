// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { profileFor } from "../config.ts";
import { ContextOverflowError, ModelUnavailableError, TaskTooLargeError } from "../errors.ts";
import { isFile, join } from "../fsx.ts";
import { isOkComparison } from "../gates/baseline.ts";
import type { Json } from "../parse.ts";
import { type Task, acceptanceTests } from "../plan/plan.ts";
import { isNodeTestFile, removeTempTest, runnableTestGate } from "../review/confirm.ts";
import { isScoot } from "../scoot/stack.ts";
import { VERSION } from "../version.ts";
import { AgentWork } from "./agent-work.ts";
import { Attempt, Blocked, type TaskContext, type TaskOptions } from "./attempt.ts";
import { buildCommitMessage, commitMatchesTask } from "./commit-message.ts";
import { applyEdits } from "./edits.ts";
import { PipelineWork, editRules } from "./pipeline-work.ts";

/** How a task ended. commit is null when it was blocked. */
export interface Outcome {
  id: string;
  status: "done" | "blocked";
  commit: string | null;
  fixRounds: number;
  /** why it was blocked */
  reason: string | null;
  detail: string | null;
  /** names of the checks that passed */
  gates: string[];
}

const CONTINUE_AT_GATES = ["applied", "gating", "fixing", "reviewing", "committing"];
/**
 * review "light" skips the per-task review of a change this small whose gates passed first time. A field run's review of
 * 7 tiny files cost more than implementing and fixing them, and found nothing.
 */
const LIGHT_REVIEW_MAX_LINES = 80;
/** Lines around each change that a reviewer sees. */
export const REVIEW_CONTEXT = 10;

/**
 * The per-task state machine (DESIGN.md 5.4): gathering, implementing, applying, gating (with fix rounds), reviewing,
 * committing, then done or blocked. State is saved after every step. Only the checks mark a task done (I7).
 */
export class TaskLoop {
  readonly #ctx: TaskContext;

  constructor(ctx: TaskContext) {
    this.#ctx = ctx;
  }

  run(task: Task, options: TaskOptions = {}): Promise<Outcome> {
    const a = new Attempt(this.#ctx, task, options);
    return this.#guarded(a, () => this.#work(a));
  }

  /**
   * Continue a task from its saved state after a stop or crash. Before its edits were applied it starts over (partial
   * work is reverted); after that it goes on at the checks; a task whose commit already landed is done.
   * @param saved the task's state.json
   */
  resume(task: Task, saved: Json, options: TaskOptions = {}): Promise<Outcome> {
    const a = new Attempt(this.#ctx, task, options);
    const state = typeof saved["state"] === "string" ? saved["state"] : "";
    const names = (key: string): string[] => (Array.isArray(saved[key]) ? saved[key].filter((p) => typeof p === "string") : []);
    a.emit("task.gather", "retried", { detail: `resumed from ${state === "" ? "pending" : state}` });
    return this.#guarded(a, async () => {
      if (isScoot(this.#ctx.stack)) {
        // The framework knows which question comes next, so the answers given so far stay.
        names("created").forEach((p) => a.created.add(p));
        return await this.#hasLanded(task) ? this.#finish(a, await this.#ctx.worktree.head()) : this.#work(a);
      }
      if (!CONTINUE_AT_GATES.includes(state)) {
        await this.#ctx.worktree.revert(names("created"));
        return this.#work(a);
      }
      a.fixRounds = Number(saved["fixRounds"]) || 0;
      names("created").forEach((p) => (a.created.add(p), a.touched.add(p)));
      names("touched").forEach((p) => a.touched.add(p));
      if (await this.#hasLanded(task)) return this.#finish(a, await this.#ctx.worktree.head());
      await new PipelineWork(a).resume();
      return this.#reviewAndCommit(a);
    });
  }

  async #work(a: Attempt): Promise<Outcome> {
    a.save("gathering");
    await (this.#ctx.config.mode === "agent" ? new AgentWork(a) : new PipelineWork(a)).run();
    return this.#reviewAndCommit(a);
  }

  // Turn the ways a task can fail into a blocked outcome.
  async #guarded(a: Attempt, work: () => Promise<Outcome>): Promise<Outcome> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Blocked) return this.#block(a, error.reason, error.message);
      if (error instanceof TaskTooLargeError) return this.#block(a, "plan.too_large_for_context", error.message);
      if (error instanceof ContextOverflowError) return this.#block(a, "model.context_overflow", error.message);
      if (!(error instanceof ModelUnavailableError)) throw error;
      a.emit("task.implement", "rejected", { reason: "model.unavailable", detail: error.message });
      return this.#block(a, "model.unavailable", error.message);
    }
  }

  // The task's commit is already HEAD: the process stopped right after committing.
  async #hasLanded(task: Task): Promise<boolean> {
    const { worktree } = this.#ctx;
    return (await worktree.head()) !== worktree.baseSha && commitMatchesTask(await worktree.headMessage(), await worktree.headSubject(), task);
  }

  async #reviewAndCommit(a: Attempt): Promise<Outcome> {
    a.save("reviewing");
    await this.#review(a);
    a.save("committing");
    a.emit("task.commit", "stage_started");
    const { worktree, config, stack, baseline, store } = this.#ctx;
    // Where no configured test gate can run, never commit the harness's temporary confirming test or leave an empty tests/ folder.
    if (runnableTestGate(stack, baseline) === undefined && isFile(join(store.taskDir(a.task.id), "confirm-test.json"))) {
      for (const rel of acceptanceTests(a.task)) {
        if (isNodeTestFile(rel)) removeTempTest(worktree.root, rel);
      }
    }
    if (!(await worktree.isDirty())) return this.#finish(a, await a.movedHead());
    return this.#finish(a, await worktree.commit(buildCommitMessage({ task: a.task, template: config.commitTrailer, gates: passed(a),
      model: profileFor(config, "implementer").model, version: VERSION })));
  }

  #finish(a: Attempt, commit: string | null): Outcome {
    a.emit("task.commit", "done", { subject: "task", detail: commit?.slice(0, 12) ?? "no changes" });
    a.save("done", { commit });
    return { id: a.task.id, status: "done", commit, fixRounds: a.fixRounds, reason: null, detail: null, gates: passed(a) };
  }

  async #review(a: Attempt): Promise<void> {
    const { reviewer, config, worktree, stack } = this.#ctx;
    const skip = (detail: string): void => a.emit("review.discover", "skipped", { subject: "review", detail });
    if (reviewer === null) return skip(config.review === "off" ? "review is off (config: review)" : "review is not configured yet");
    const diff = await worktree.patch(REVIEW_CONTEXT);
    const lines = diff.split("\n").filter((l) => /^[+-]/.test(l) && !/^(?:\+\+\+|---)/.test(l)).length;
    const clean = a.fixRounds === 0 && a.lastGates.every((c) => stack.gates.get(c.gate)?.blocking === false || c.verdict === "pass");
    if (config.review === "light" && clean && lines <= LIGHT_REVIEW_MAX_LINES) return skip(`light review: the gates passed first time on a small change (${lines} lines)`);
    await reviewer.review({ task: a.task, diff, gates: a.lastGates });
  }

  // Save the patch and the last diagnostics, revert the task, and report it blocked. Valid edits of a reply that was
  // refused as a whole are applied for the patch first, so they are not lost.
  async #block(a: Attempt, reason: string, detail: string): Promise<Outcome> {
    const { worktree, store } = this.#ctx;
    let patch = await worktree.patch();
    if (patch === "" && a.pendingEdits.length > 0) {
      applyEdits(editRules(a, a.pendingEdits)).created.forEach((p) => a.created.add(p));
      patch = await worktree.patch();
    }
    if (patch !== "") store.writeTaskFile(a.task.id, "blocked.patch", patch);
    store.writeTaskFile(a.task.id, "blocked.json", { reason, detail, gates: a.lastGates.map((c) => c.current) });
    await worktree.revert([...a.created]);
    a.emit("task.commit", "blocked", { subject: "task", reason, detail });
    a.save("blocked", { reason });
    return { id: a.task.id, status: "blocked", commit: null, fixRounds: a.fixRounds, reason, detail, gates: passed(a) };
  }
}

function passed(a: Attempt): string[] {
  return a.lastGates.filter(isOkComparison).map((c) => c.gate);
}
