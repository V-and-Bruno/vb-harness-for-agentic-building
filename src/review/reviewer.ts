// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ModelUnavailableError } from "../errors.ts";
import { LocalDocs } from "../evidence/local-docs.ts";
import { Retriever } from "../evidence/retrieve.ts";
import { type Framework, detectFramework } from "../evidence/version.ts";
import { isFile, readJson, writeJson } from "../fsx.ts";
import { type Comparison, type Results, isOkComparison } from "../gates/baseline.ts";
import type { Stack } from "../gates/gate.ts";
import type { Runner } from "../gates/runner.ts";
import type { Client } from "../model/client.ts";
import type { Json } from "../parse.ts";
import { type Task, parsePlan, taskText } from "../plan/plan.ts";
import type { RepoMap } from "../repo/map.ts";
import type { Worktree } from "../repo/worktree.ts";
import type { Events } from "../state/events.ts";
import type { RunStore } from "../state/run-store.ts";
import type { TaskReviewer } from "../task/attempt.ts";
import { type Confirmation, Confirmer } from "./confirm.ts";
import { type Defect, type FollowUp, addDefects, followUp, isFollowUp, readDefects, writeDefects } from "./defects.ts";
import type { Claim, ReviewContext } from "./context.ts";
import type { Scope } from "./coverage.ts";
import { type Change, reviewChange } from "./discover.ts";
import type { Level } from "./findings.ts";

/** A follow-up fix task made from a confirmed claim, and the failing test it must make pass. */

/** One claim in a review record. */
export interface ClaimRecord {
  id: string;
  file: string;
  line: number;
  severity: Level;
  problem: string;
  outcome: Claim["outcome"];
  reason: string | null;
  reasons: string[];
  foundBy: string[];
  citations: { id: string; ref: string; url: string | null; quote: string }[];
  /** the test that confirmed a finding */
  test?: string;
  /** a question: why the claim was accepted before its test, and what happened to the test */
  claimReason?: string | null;
  detail?: string;
}

/** What one review found, as saved in tasks/<id>/review.json and final_review.json. Only findings are confirmed (I8). */
export interface ReviewRecord {
  summary: string;
  findings: ClaimRecord[];
  questions: ClaimRecord[];
  abstained: ClaimRecord[];
  rejected: ClaimRecord[];
  suspicious: string[];
  failures: string[];
}

export interface ReviewerOptions {
  client: Client;
  config: Config;
  worktree: Worktree;
  stack: Stack;
  runner: Runner;
  baseline: Results;
  events: Events;
  store: RunStore;
  map: RepoMap | null;
  cacheDir: string | null;
}

export const TYPE_PARSERS: readonly string[] = ["tsc", "astro_check", "mypy", "pyright", "go_vet", "cargo_check"];

/**
 * The review hook of the task loop, and the final review (DESIGN.md 5.4 step 6, 5.5, 8). Review never blocks a commit:
 * claims confirmed by a failing test become follow-up fix tasks (at most maxReviewFixTasks per task) or defects that the
 * build names at its end, and everything else is recorded for the report.
 */
export class Reviewer implements TaskReviewer {
  readonly #o: ReviewerOptions;
  readonly #framework: Framework;
  readonly #docs: LocalDocs | null;
  readonly #followUps = new Map<string, FollowUp[]>();

  constructor(options: ReviewerOptions) {
    this.#o = options;
    const { stack, worktree, cacheDir } = options;
    const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
    this.#framework = detectFramework(worktree.root, text(stack.framework["name"]) ?? stack.name, text(stack.framework["lockfilePackage"]) ?? stack.name);
    const local = text(stack.docs["local"]);
    this.#docs = local === null ? null : LocalDocs.load(local, cacheDir);
  }

  /** Review one task's change before its commit. */
  async review({ task, diff, gates }: { task: Task; diff: string; gates: readonly Comparison[] }): Promise<void> {
    const { store, config, events } = this.#o;
    const isFix = isFollowUp(task.id);
    const typed = gates.filter((c) => TYPE_PARSERS.includes(this.#o.stack.gates.get(c.gate)?.parser ?? ""));
    const typecheckPassed = typed.length > 0 && typed.every(isOkComparison);
    // A follow-up has one defect to fix, so it is not held to the whole request.
    const request = isFix ? null : store.readRequest();
    const scope: Scope | null = request === null ? null : { request, task: taskText(task), others: this.#otherTasks(task) };
    try {
      const { record, confirmed } = await this.#run(task.id, task.id, { diff, subject: `task ${task.id}`, typecheckPassed, scope });
      // Its confirmed claims make no further tasks, so fixes do not chain. What gets no task is told when the build ends.
      const most = isFix ? 0 : config.limits.maxReviewFixTasks;
      if (!isFix) this.#followUps.set(task.id, confirmed.slice(0, most).map((c, i) => followUp(task, defectOf(c, task.id), `${task.id}R${i + 1}`)));
      addDefects(store, confirmed.slice(most).map((c) => defectOf(c, task.id)));
      store.writeTaskFile(task.id, "review.json", record);
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      events.emit("review.discover", "rejected", { task: task.id, reason: "model.unavailable", detail: error.message.slice(0, 300) });
    }
  }

  /** @returns the confirmed claims of a task as fix tasks; each is returned once */
  takeFollowUps(taskId: string): FollowUp[] {
    const found = this.#followUps.get(taskId) ?? [];
    this.#followUps.delete(taskId);
    return found;
  }

  /**
   * Review the whole run's diff after integration. Confirmed claims make no tasks at this point: the build ends, says
   * what is wrong, and repairs it when the user asks.
   * @returns whether the model was there to do it
   */
  async final(diff: string, typecheckPassed: boolean): Promise<boolean> {
    const { events, store } = this.#o;
    events.emit("final_review", "stage_started");
    const request = store.readRequest();
    try {
      const { record, confirmed } = await this.#run(null, "final", { diff, subject: "the whole run", typecheckPassed, scope: request === null ? null : { request, task: null, others: [] } });
      writeJson(store.finalReviewPath, record);
      writeDefects(store, readDefects(store).filter((d) => d.task !== null || d.tried)); // an earlier review of the whole is replaced
      addDefects(store, confirmed.map((c) => defectOf(c, null)));
      events.emit("final_review", "stage_finished", { detail: `${record.findings.length} findings, ${record.questions.length} questions` });
      return true;
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      events.emit("final_review", "rejected", { reason: "model.unavailable", detail: error.message.slice(0, 300) });
      return false;
    }
  }

  async #run(task: string | null, name: string, change: Change): Promise<{ record: ReviewRecord; confirmed: Confirmed[] }> {
    const { client, config, events, worktree, stack, runner, baseline, map } = this.#o;
    const site = stack.docs["siteUrl"];
    const retriever = this.#docs === null ? null : new Retriever(this.#framework, this.#docs, typeof site === "string" ? site : null);
    const ctx: ReviewContext = { client, config, events, task, label: `${name}.review`, root: worktree.root, protectedPaths: stack.protectedPaths, map, framework: this.#framework, retriever,
      notes: stack.reviewNotes };
    const { claims, ...rest } = await reviewChange(ctx, change);
    const confirmer = new Confirmer({ ctx, stack, runner, baseline, name });
    const confirmed: Confirmed[] = [];
    const questions: ClaimRecord[] = [];
    for (const claim of claims.filter((c) => c.outcome === "accept")) {
      const result = await confirmer.confirm(claim);
      if (result.status === "confirmed") confirmed.push(result);
      else questions.push({ ...recordOf(claim), claimReason: claim.reason, reason: result.reason, detail: result.detail });
    }
    const withOutcome = (outcome: Claim["outcome"]): ClaimRecord[] => claims.filter((c) => c.outcome === outcome).map(recordOf);
    const record: ReviewRecord = { ...rest, findings: confirmed.map((c) => ({ ...recordOf(c.claim), test: c.test.path })), questions, abstained: withOutcome("abstain"), rejected: withOutcome("reject") };
    return { record, confirmed };
  }

  // The plan's other tasks, with the files each one owns.
  #otherTasks(task: Task): string[] {
    const { planPath } = this.#o.store;
    if (!isFile(planPath)) return [];
    return parsePlan(readJson(planPath) as Json).tasks.filter((t) => t.id !== task.id && !isFollowUp(t.id))
      .map((t) => `${t.id}: ${t.title} (${[...t.files.create, ...t.files.modify].join(", ")})`);
  }
}

type Confirmed = Extract<Confirmation, { status: "confirmed" }>;

function recordOf({ id, finding: f, severity, outcome, reason, reasons, citations }: Claim): ClaimRecord {
  return { id, file: f.file, line: f.line, severity, problem: f.problem, outcome, reason, reasons, foundBy: f.foundBy,
    citations: citations.map(({ evidence: e, quote }) => ({ id: e.id, ref: e.ref, url: e.url, quote })) };
}

const defectOf = ({ claim, test }: Confirmed, task: string | null): Defect => ({ file: claim.finding.file, line: claim.finding.line ?? 0, problem: claim.finding.problem, test, task, tried: false });
