// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import { type Config, profileFor } from "../config.ts";
import { ModelOutputError } from "../errors.ts";
import type { Stack } from "../gates/gate.ts";
import type { Client } from "../model/client.ts";
import { BYTES_PER_TOKEN, estimate } from "../model/tokens.ts";
import { tokensOf } from "../model/usage.ts";
import type { Json } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import { RepoMap } from "../repo/map.ts";
import type { Events } from "../state/events.ts";
import { EDIT_SET_SCHEMA } from "../task/edits.ts";
import { roomFor } from "../task/gather.ts";
import { Summarizer } from "../task/summarizer.ts";
import { clip } from "../text.ts";
import { fence } from "../untrusted.ts";
import { type Issue, checkPlan, isAnswered, isAsking, testGates, withRunnableChecks } from "./checks.ts";
import { overview } from "./overview.ts";
import { ACCEPTANCE_KINDS, COMMIT_TYPES, type Plan, type Task, changes, existsIn, linkDependencies, parsePlan, planJson } from "./plan.ts";

const TEXT = { type: "string" };
const TEXTS = { type: "array", items: TEXT };
const BOOL = { type: "boolean" };
const list = (required: string[], properties: Json): Json => ({ type: "array", items: { type: "object", required, properties } });
const PLAN_SCHEMA: Json = {
  type: "object", required: ["tasks"],
  properties: {
    tasks: list(["id", "title", "intent", "type", "files", "acceptance"], {
      id: TEXT, title: TEXT, intent: TEXT, type: { ...TEXT, enum: COMMIT_TYPES },
      files: { type: "object", properties: { create: TEXTS, modify: TEXTS, read: TEXTS, delete: TEXTS } },
      dependsOn: TEXTS,
      acceptance: list(["kind"], { kind: { ...TEXT, enum: ACCEPTANCE_KINDS }, gate: TEXT, path: TEXT, write: BOOL, describe: TEXT, text: TEXT }),
    }),
    questions: list(["text"], { text: TEXT, blocking: BOOL, options: TEXTS }),
  },
};
const BYTES_PER_LINE = 40;

/** The last plan; replans used; and what the checks still found (empty when the plan passed). */
export interface Planned { plan: Plan; rounds: number; issues: Issue[] }

export interface PlanRequest {
  request: string;
  /** worktree root */
  root: string;
  stack: Stack;
  /** the context map; made here when not given */
  map?: RepoMap | null;
  /** [question, answer] pairs from harness answer */
  answers?: readonly (readonly [string, string])[];
  /** how many rounds of blocking questions the user has already answered */
  answeredRounds?: number;
  /** gates the baseline could not run here, with why; never offered */
  unavailable?: ReadonlyMap<string, string>;
  /** what an investigating agent found in the repository (agent mode), model output */
  findings?: string | null;
}

/**
 * Calls the planner role, checks the plan, and feeds failed checks back (DESIGN.md 5.3), at most maxReplanRounds times;
 * after that the plan and its problems go to the user.
 */
export class Planner {
  readonly #client: Client;
  readonly #config: Config;
  readonly #events: Events;
  readonly #nonce = randomBytes(6).toString("hex");

  constructor({ client, config, events }: { client: Client; config: Config; events: Events }) {
    this.#client = client;
    this.#config = config;
    this.#events = events;
  }

  /** @throws ModelOutputError, ModelUnavailableError, ContextOverflowError */
  async plan(r: PlanRequest): Promise<Planned> {
    const { root, stack, unavailable = new Map<string, string>() } = r;
    const { maxReplanRounds, maxFilesPerTask } = this.#config.limits;
    this.#events.emit("plan", "stage_started");
    const withTests = testGates(stack);
    const system = renderPrompt("planner_system", {
      maxFiles: maxFilesPerTask, gates: [...stack.gates.keys()].filter((g) => !unavailable.has(g)).join(", "),
      tests: withTests.some((g) => !unavailable.has(g)), maxCreateLines: this.#maxCreateLines(),
    });
    const base = await this.#firstPrompt(system, r);
    // In agent mode, tasks read targeted ranges via read_file instead of stuffing whole files into one prompt.
    const budget = this.#config.mode === "agent" ? null : await this.#implementerRoom();
    let user = base;
    for (let rounds = 0; ; rounds += 1) {
      const last = rounds >= maxReplanRounds;
      let plan: Plan;
      try {
        plan = this.#linked(foldInspections(this.#tidied(await this.#ask(system, user, rounds), root), (detail) => this.#accepted("inspection folded into the task that writes", detail)));
      } catch (error) {
        if (!(error instanceof ModelOutputError) || last) throw error;
        // A cut-off or broken reply is one more round, not the end of the run: a field run lost everything to one.
        this.#events.emit("plan", "retried", { detail: `replan ${rounds + 1}: the reply could not be used (${error.reason})` });
        user = `${base}\n\n${renderPrompt("planner_output_retry", { reason: clip(error.message, 300) })}`;
        continue;
      }
      // Where the task's tests can run, the planner is first told to plan them.
      if (last || withTests.every((g) => unavailable.has(g))) plan = withRunnableChecks(plan, stack, unavailable, (detail) => this.#accepted("checks filled in", detail));
      const answeredQuestions = (r.answers ?? []).map(([q]) => q);
      const answeredRounds = r.answeredRounds ?? answeredQuestions.length;
      // Good work is not held up by a question that has its answer already.
      if (plan.tasks.length > 0) plan = { ...plan, questions: plan.questions.map((q) => (q.blocking && isAnswered(q.text, answeredQuestions) ? { ...q, blocking: false } : q)) };
      const issues = checkPlan(plan, { root, maxFiles: maxFilesPerTask, protectedPaths: stack.protectedPaths, gates: [...stack.gates.keys()],
        budget, unavailable, testGates: withTests, request: r.request, answeredQuestions, answeredRounds });
      // Told to decide and it still asks: the user is asked after all. A refused plan would lose everything answered so far.
      if (last && issues.length > 0 && issues.every(isAsking)) issues.length = 0;
      this.#report(issues);
      if (issues.length === 0 || last) {
        this.#events.emit("plan", "stage_finished", { detail: issues.length === 0 ? `${plan.tasks.length} tasks` : `gave up after ${rounds} replans` });
        return { plan, rounds, issues };
      }
      this.#events.emit("plan", "retried", { detail: `replan ${rounds + 1}: ${issues.length} problems` });
      user = `${base}\n\n${renderPrompt("planner_replan", { plan: this.#fence(JSON.stringify(planJson(plan), null, 2)), issues: this.#fence(issues.map((i) => `- ${i.message}`).join("\n")) })}`;
    }
  }

  async #ask(system: string, user: string, rounds: number): Promise<Plan> {
    try {
      const c = await this.#client.complete("planner", { system, user }, { label: `plan${rounds}`, parser: (raw) => parsePlan(raw), schema: PLAN_SCHEMA });
      this.#events.emit("plan", "accepted", { subject: `${c.value.tasks.length} tasks`, attempt: rounds + 1, model: c.model, profile: c.profile,
        tokens: tokensOf(c.usage), ms: c.ms });
      return c.value;
    } catch (error) {
      if (error instanceof ModelOutputError) this.#events.emit("plan", "rejected", { reason: error.reason, detail: clip(error.message, 300), attempt: rounds + 1 });
      throw error;
    }
  }

  // A file a task lists under both create and modify says one thing twice; only the disk can tell which. A field run
  // lost its whole plan, the right task on the right file, to this slip.
  #tidied(plan: Plan, root: string): Plan {
    const fixed: string[] = [];
    const tasks = plan.tasks.map((t) => {
      const both = t.files.create.filter((p) => t.files.modify.includes(p));
      if (both.length === 0) return t;
      fixed.push(`${t.id}: ${both.join(", ")}`);
      const there = both.filter((p) => existsIn(root, p));
      return { ...t, files: { ...t.files, create: t.files.create.filter((p) => !there.includes(p)), modify: t.files.modify.filter((p) => !both.includes(p) || there.includes(p)) } };
    });
    if (fixed.length > 0) this.#accepted("listed as new and changed", fixed.join("; "));
    return { ...plan, tasks };
  }

  // The plan with the dependencies the planner left out, which the events record.
  #linked(plan: Plan): Plan {
    const linked = linkDependencies(plan);
    const added = linked.tasks.flatMap((t, i) => t.dependsOn.filter((d) => !plan.tasks[i]?.dependsOn.includes(d)).map((d) => `${t.id} needs ${d}`));
    if (added.length > 0) this.#accepted("dependencies added", added.join(", "));
    return linked;
  }

  async #firstPrompt(system: string, { request, root, stack, answers = [], findings = null, map }: PlanRequest): Promise<string> {
    const room = (await roomFor(this.#client, "planner", system, PLAN_SCHEMA)) - estimate(request);
    const findingsCost = findings !== null ? estimate(findings) + 80 : 0;
    const overviewBudget = findings !== null
      ? Math.max(Math.min(Math.floor((room * 2) / 3), room - findingsCost), Math.floor(room / 3), 0)
      : Math.max(Math.floor((room * 2) / 3), 0);
    const summarizer = new Summarizer(this.#client);
    const sections = await overview({
      root, request, budget: overviewBudget, protectedPaths: stack.protectedPaths,
      map: map ?? new RepoMap(root, { protectedPaths: stack.protectedPaths }), summarize: (path, content) => summarizer.summarize(path, content), nonce: this.#nonce,
    });
    if (answers.length > 0) sections.push(`Answers to your earlier questions:\n${this.#fence(answers.map(([q, a]) => `Q: ${q}\nA: ${a}`).join("\n\n"))}`);
    if (findings !== null) {
      const maxFindingsChars = Math.max(400, (room - estimate(sections.join("\n\n")) - 80) * 3);
      const shown = findings.length > maxFindingsChars ? clip(findings, maxFindingsChars) : findings;
      sections.push("What an agent found by reading this repository before planning (its output, so check it against the files above):\n" + this.#fence(shown));
    }
    return renderPrompt("planner_user", { request, sections });
  }

  // About how many lines one new file can have and still fit in one implementer reply: half the output allowance (the
  // rest goes to thinking and the JSON around it). A field task asked for one 250-line file and every reply was cut off.
  #maxCreateLines(): number {
    return Math.max(Math.floor((profileFor(this.#config, "implementer").maxOutputTokens * BYTES_PER_TOKEN) / BYTES_PER_LINE / 2), 20);
  }

  // The implementer's budget, for the "fits the context" check.
  #implementerRoom(): Promise<number> {
    const rules = renderPrompt("edit_rules", { files: "", tests: [], readonlyTests: [], deletes: "", rewriteBytes: this.#config.limits.wholeFileRewriteMaxBytes });
    return roomFor(this.#client, "implementer", renderPrompt("implement_system", { rules }), EDIT_SET_SCHEMA);
  }

  #report(issues: readonly Issue[]): void {
    this.#events.emit("plan.check", "stage_started");
    for (const i of issues) this.#events.emit("plan.check", "rejected", { task: i.task, reason: i.reason, detail: clip(i.message, 300) });
    if (issues.length === 0) this.#events.emit("plan.check", "accepted", { detail: "all checks passed" });
    this.#events.emit("plan.check", "stage_finished");
  }

  #accepted(subject: string, detail: string): void {
    this.#events.emit("plan", "accepted", { subject, detail: clip(detail, 300) });
  }

  #fence(text: string): string {
    return fence(text, this.#nonce);
  }
}

/**
 * A task that changes no files (an inspection) cannot be proven by a gate. When another task writes, the inspection is
 * folded into it (its reading and its intent) instead of rejecting the plan: field runs lost every replan to this one
 * habit. A plan where nothing writes is left for the checks.
 * @param report gets "T1 -> T2" for each fold
 */
export function foldInspections(plan: Plan, report: (detail: string) => void = () => {}): Plan {
  const idle = plan.tasks.filter((t) => changes(t).length === 0);
  const writers = plan.tasks.filter((t) => changes(t).length > 0);
  const firstWriter = writers[0];
  if (idle.length === 0 || firstWriter === undefined) return plan;
  const gone = new Map(idle.map((t) => [t.id, t]));
  // A dependency on an inspection becomes one on what the inspection depended on.
  const realDeps = (ids: readonly string[], seen = new Set<string>()): string[] => ids.flatMap((d) => {
    if (seen.has(d)) return [];
    seen.add(d);
    const inspected = gone.get(d);
    return inspected === undefined ? [d] : realDeps(inspected.dependsOn, seen);
  });
  // Into the writers that depend on it, directly or through another inspection; else the next writer in the plan.
  const targets = (t: Task, seen = new Set<string>()): string[] => {
    if (seen.has(t.id)) return [];
    seen.add(t.id);
    const direct = writers.filter((w) => w.dependsOn.includes(t.id)).map((w) => w.id);
    if (direct.length > 0) return direct;
    const further = [...new Set(idle.filter((x) => x.dependsOn.includes(t.id)).flatMap((x) => targets(x, seen)))];
    if (further.length > 0) return further;
    return [(plan.tasks.slice(plan.tasks.indexOf(t) + 1).find((w) => !gone.has(w.id)) ?? firstWriter).id];
  };
  const into = new Map(idle.map((t) => [t.id, targets(t)]));
  const tasks = writers.map((w) => {
    const mine = idle.filter((t) => into.get(t.id)?.includes(w.id));
    const dependsOn = [...new Set(realDeps(w.dependsOn))].filter((d) => d !== w.id);
    const own = changes(w);
    const has = new Set(w.acceptance.map((a) => JSON.stringify(a)));
    return {
      ...w, dependsOn, intent: [w.intent, ...mine.map((t) => `First: ${t.intent}`)].join("\n"),
      files: mine.length === 0 ? w.files : { ...w.files, read: [...new Set([...w.files.read, ...mine.flatMap((t) => t.files.read)])].filter((p) => !own.includes(p)) },
      acceptance: [...w.acceptance, ...mine.flatMap((t) => t.acceptance.filter((a) => a.kind === "assert" && !has.has(JSON.stringify(a))))],
    };
  });
  report([...into].flatMap(([from, to]) => to.map((t) => `${from} -> ${t}`)).join(", "));
  return { ...plan, tasks };
}
