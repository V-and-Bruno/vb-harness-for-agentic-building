// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError, TaskTooLargeError } from "../errors.ts";
import { isDir, isFile, join, readTextOrNull } from "../fsx.ts";
import type { GateResult } from "../gates/runner.ts";
import type { Stack } from "../gates/gate.ts";
import { PROTECTED, normalizePath, normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";
import { isUntouched } from "../starter.ts";
import { clip } from "../text.ts";
import { requiredSections } from "../task/gather.ts";
import { fence } from "../untrusted.ts";
import { type Acceptance, type Plan, type Task, changes, ordered, taskText } from "./plan.ts";

/** One failed plan check: a reason code (DESIGN.md 10.3) and a message fed back to the planner. */
export interface Issue { task: string | null; reason: string; message: string }

/**
 * A test file by the common conventions: a .test. or .spec. (or _test / _spec) name, or a file under a test folder. A
 * field plan once named a page as its own test, and the unit gate then ran the test runner on the page.
 */
export const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|[._](?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$/;
const MAX_REQUEST_RESERVE = 6000;
const QUOTED = /`([^`\n]+)`/g;
/** A relative file path: at least one folder and an extension. The first folder has no inner dot: that leaves out domains. */
const NAMED_PATH = /^\.?[\w[\]()-]+\/(?:[\w.[\]()-]+\/)*[\w.[\]()-]+\.[A-Za-z0-9]+$/;

/** After this many answered rounds the planner is told to decide with what it has, before it may ask once more. */
export const MAX_QUESTION_ROUNDS = 2;

export interface CheckOptions {
  root: string;
  maxFiles: number;
  protectedPaths: readonly string[];
  /** gate names the stack defines */
  gates: readonly string[];
  /** the implementer's token budget for the task and its files; without it the size check is skipped */
  budget?: number | null;
  /** gates the baseline could not run here, with why */
  unavailable?: ReadonlyMap<string, string>;
  /** gates that run a task's tests */
  testGates?: readonly string[];
  /** the request the plan answers; without it the check that the plan covers the files it names is skipped */
  request?: string | null;
  /** blocking questions the user already answered; without tasks, asking one again is sent back */
  answeredQuestions?: readonly string[];
  /** how many rounds of blocking questions the user has already answered */
  answeredRounds?: number;
}

/** Check a plan against the worktree (DESIGN.md 5.3). @returns empty when the plan passes */
export function checkPlan(plan: Plan, o: CheckOptions): Issue[] {
  const issues = [...empty(plan), ...repeatedQuestions(plan, o.answeredQuestions ?? [], o.answeredRounds ?? 0), ...cycle(plan), ...besideStarter(plan, o.root), ...(o.request ? uncovered(plan, o.request, o) : [])];
  for (const task of plan.tasks) {
    const issue = (reason: string, message: string): Issue => ({ task: task.id, reason, message: `${task.id}${message}` });
    const bad = checkPaths(plan, task, o, issue);
    const n = changes(task).length;
    // A task that only inspects has nothing a gate can prove; its reading belongs to the task that makes the change.
    if (n === 0) {
      issues.push(issue("plan.no_changes", " creates, modifies and deletes no files. Every task must change something: fold the inspection " +
        `into the task that writes (list what it reads under files.read) and remove ${task.id}`));
    }
    issues.push(...bad);
    if (n > o.maxFiles) {
      issues.push(issue("plan.too_many_files", ` creates, modifies or deletes ${n} files; the limit is ${o.maxFiles} per task. Split it into smaller tasks`));
    }
    issues.push(...checkAcceptance(task, o, issue));
    if (o.budget != null && bad.length === 0) issues.push(...checkSize(task, o.budget, o));
  }
  return issues;
}

// A plan without tasks changes nothing, and nothing failed either: 14 of 28 benchmark runs ended "done" that way. Only a
// question the plan cannot go on without is a reason to have none.
function empty({ tasks, questions }: Plan): Issue[] {
  if (tasks.length > 0 || questions.some((q) => q.blocking)) return [];
  return [{ task: null, reason: "plan.empty", message: "The plan has no tasks, so nothing would change. Give at least one task that makes the change the request asks for; " +
    "if the right file is not certain, use the most likely one from the file list. Only when you cannot plan without an answer from the user, ask one question marked blocking" }];
}

// The words of a question, in any script.
const wordsOf = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** @returns whether the user answered this very question already */
export function isAnswered(question: string, answered: readonly string[]): boolean {
  const words = wordsOf(question);
  return words !== "" && answered.some((a) => wordsOf(a) === words);
}

const ASKING = ["plan.repeated_question", "plan.question_limit"];
/** @returns whether the plan was only sent back for asking once more */
export const isAsking = (issue: Issue): boolean => ASKING.includes(issue.reason);

// A plan without tasks that asks again: the planner is told to decide. It gets its replans for that, and no refusal.
function repeatedQuestions({ tasks, questions }: Plan, answered: readonly string[], rounds: number): Issue[] {
  if (tasks.length > 0) return [];
  return questions.filter((q) => q.blocking).flatMap((q): Issue[] => {
    if (isAnswered(q.text, answered)) {
      return [{ task: null, reason: "plan.repeated_question", message: `the user already answered "${clip(q.text, 160)}": do not ask it again. Decide from the repository and the answers you have, and return tasks` }];
    }
    return rounds < MAX_QUESTION_ROUNDS ? [] : [{ task: null, reason: "plan.question_limit", message: `the user already answered ${rounds} rounds of questions. Decide with what you have and return tasks; which file holds something is for you to find, not for the user` }];
  });
}

// A new website is one empty page, ready to be filled in. A field run wrote its page into a folder beside it: every check
// passed, and the user opened a website of sample words.
function besideStarter(plan: Plan, root: string): Issue[] {
  const all = plan.tasks.flatMap(changes);
  const page = all.find((p) => /\.html?$/i.test(p));
  if (page === undefined || all.includes("index.html") || !isUntouched(readTextOrNull(join(root, "index.html")) ?? "")) return [];
  return [{ task: null, reason: "plan.beside_home_page", message: `index.html is the home page and still has only sample words, but the plan writes ${page} instead. Use one task that modifies index.html and fills in the whole page there, and create no other page` }];
}

/** @returns the per-task gates that run a task's tests */
export function testGates(stack: Stack): string[] {
  return [...stack.gates.values()].filter((g) => g.scope === "tests" && g.phase === "task").map((g) => g.name);
}

/**
 * Tasks proven by a check that is not there, or by none, get the checks that do run. These run on every task anyway, so
 * a wrong name says nothing about the work: 7 of 8 small builds were refused for it before a line was written.
 * @param fixed is told what changed
 */
export function withRunnableChecks(plan: Plan, stack: Stack, unavailable: ReadonlyMap<string, string>, fixed: (detail: string) => void): Plan {
  const runs = [...stack.gates.values()].filter((g) => !unavailable.has(g.name)).sort((a, b) => a.costRank - b.costRank).map((g) => g.name);
  const always = runs.filter((g) => stack.alwaysGates.includes(g));
  const defaults = always.length > 0 ? always : runs.slice(0, 1);
  if (defaults.length === 0) return plan;
  const testsRun = testGates(stack).some((g) => runs.includes(g));
  const isUsable = (a: Acceptance): boolean => a.kind === "assert" || (a.kind === "gate" ? runs.includes(a.gate) : testsRun);
  return { ...plan, tasks: plan.tasks.map((t): Task => {
    if (t.acceptance.every(isUsable) && t.acceptance.some((a) => a.kind !== "assert")) return t;
    // What a test that cannot run was to prove stays, for the review.
    const kept = t.acceptance.flatMap((a): Acceptance[] => (isUsable(a) ? [a] : a.kind === "test" ? [{ kind: "assert", text: a.describe }] : []));
    const proven = kept.some((a) => a.kind !== "assert");
    // The file of such a test is not written either, unless it is all the task does.
    const dropped = new Set(t.acceptance.flatMap((a) => (a.kind === "test" && !isUsable(a) ? [a.path] : [])));
    const isRest = changes(t).some((p) => !dropped.has(p));
    fixed(`${t.id}: ${proven ? "names only checks that run here" : `proven by ${defaults.join(", ")}`}`);
    return { ...t, files: { ...t.files, create: t.files.create.filter((p) => !isRest || !dropped.has(p)) },
      acceptance: [...(proven ? [] : defaults.map((gate): Acceptance => ({ kind: "gate", gate }))), ...kept] };
  }) };
}

/** @returns the gates the baseline skipped (no task can be proven with them), with why */
export function unavailableGates(baseline: ReadonlyMap<string, GateResult>): Map<string, string> {
  return new Map([...baseline].filter(([, r]) => r.status === "skipped").map(([name, r]) => [name, clip(r.reason ?? "", 120)]));
}

/**
 * Paths a request names: anything in backticks that looks like one, and plain words two folders deep. One folder is not
 * enough in plain text, where "React/Next.js" looks the same as a path.
 */
export function namedPaths(request: string): string[] {
  const quoted = [...request.matchAll(QUOTED)].map((m) => m[1] ?? "");
  const plain = request.replace(QUOTED, " ").split(/[\s"'<>,;:!?]+/).map((w) => w.replace(/^\(/, "").replace(/[.)]+$/, "")).filter((w) => w.split("/").length > 2);
  return [...new Set([...quoted, ...plain].map((w) => w.replace(/^\.\//, "")).filter((w) => NAMED_PATH.test(w)))];
}

function cycle(plan: Plan): Issue[] {
  try {
    ordered(plan);
    return [];
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    const ids = plan.tasks.filter((t) => t.dependsOn.length > 0).map((t) => t.id).join(", ");
    return [{ task: null, reason: "plan.cycle", message: `tasks ${ids} depend on each other in a cycle; remove a dependency so they can run in order` }];
  }
}

const norm = (path: string): string => normalizedOrNull(path) ?? path;

// A file the request names that does not exist and that no task creates. A field plan dropped the page its request
// named, and every check still passed, because each one looks only at what the plan lists.
function uncovered(plan: Plan, request: string, o: CheckOptions): Issue[] {
  const created = new Set(plan.tasks.flatMap((t) => t.files.create.map(norm)));
  const missing = (rel: string): boolean => {
    try {
      return !fs.existsSync(resolveInWorktree(o.root, rel, o.protectedPaths));
    } catch (error) {
      if (error instanceof PathError) return false;
      throw error;
    }
  };
  return [...new Set(namedPaths(request).map(norm))].filter((rel) => !created.has(rel) && missing(rel)).map((rel) => ({
    task: null, reason: "plan.misses_request",
    message: `the request names ${rel}, which does not exist, and no task creates it; list it under files.create of the task that builds it`,
  }));
}

// What the tasks a task depends on leave behind, directly or not: a delete followed by a recreate counts as there, a
// create followed by a delete as gone.
function stateBefore(plan: Plan, task: Task): { created: Set<string>; deleted: Set<string> } {
  const needed = new Set<string>();
  const add = (t: Task): void => t.dependsOn.forEach((id) => {
    const found = plan.tasks.find((x) => x.id === id);
    if (found !== undefined && !needed.has(id)) add((needed.add(id), found));
  });
  add(task);
  let order = plan.tasks;
  try {
    order = ordered(plan);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error; // a cycle is reported on its own
  }
  const created = new Set<string>();
  const deleted = new Set<string>();
  for (const t of order.filter((x) => needed.has(x.id))) {
    for (const p of t.files.create.map(norm)) deleted.delete((created.add(p), p));
    for (const p of t.files.delete.map(norm)) created.delete((deleted.add(p), p));
  }
  return { created, deleted };
}

type MakeIssue = (reason: string, message: string) => Issue;

function checkPaths(plan: Plan, task: Task, o: CheckOptions, issue: MakeIssue): Issue[] {
  const { created, deleted } = stateBefore(plan, task);
  const removed = new Set(task.files.delete.map(norm));
  const issues = [...new Set(task.files.modify.map(norm))].filter((p) => removed.has(p))
    .map((p) => issue("plan.missing_path", `: ${p} is listed under both files.modify and files.delete; keep it in only one`));
  for (const kind of ["create", "modify", "read", "delete"] as const) {
    for (const rel of task.files[kind]) {
      try {
        const full = resolveInWorktree(o.root, rel, o.protectedPaths);
        const path = normalizePath(rel);
        if (kind === "create") {
          if (fs.existsSync(full) && !deleted.has(path)) issues.push(issue("plan.path_exists", `: ${rel} already exists (files.create); list it under files.modify instead`));
        } else if (isDir(full)) issues.push(issue("plan.missing_path", `: ${rel} is a directory (files.${kind}); list specific files instead`));
        else if (deleted.has(path)) issues.push(issue("plan.missing_path", `: ${rel} (files.${kind}) was deleted by an earlier task it depends on`));
        else if (!isFile(full) && !created.has(path)) {
          issues.push(issue("plan.missing_path", `: ${rel} does not exist (files.${kind}) and no task it depends on creates it; ` +
            "add the task that creates it to dependsOn, or list only existing files"));
        }
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
        issues.push(issue("plan.protected_path", `: ${rel} ${error.reason === PROTECTED ? "is a protected path" : "is outside the repository"} and cannot be part of a task`));
      }
    }
  }
  return issues;
}

function checkAcceptance(task: Task, o: CheckOptions, issue: MakeIssue): Issue[] {
  const { gates, unavailable = new Map<string, string>(), testGates: runTests = [] } = o;
  const runnable = gates.filter((g) => !unavailable.has(g)).join(", ");
  const hint = runnable === "" ? "no runnable gates are available in this repository" : `use one of ${runnable}`;
  const instead = `prove the task with ${runnable === "" ? "another gate" : `one of ${runnable}`}`;
  const issues: Issue[] = [];
  if (task.acceptance.every((a) => a.kind === "assert")) {
    issues.push(issue("plan.no_acceptance", " has no acceptance item of kind gate or test; add one so the task can be proven"));
  }
  for (const a of task.acceptance) {
    if (a.kind === "gate" && !gates.includes(a.gate)) issues.push(issue("plan.unknown_gate", `: there is no gate named ${a.gate}; ${hint}`));
    if (a.kind === "gate" && unavailable.has(a.gate)) {
      issues.push(issue("plan.gate_unavailable", `: the ${a.gate} gate cannot run in this repository (${unavailable.get(a.gate)}); ${hint}`));
    }
    if (a.kind === "test" && !TEST_FILE.test(a.path)) {
      issues.push(issue("plan.not_a_test_file", `: the test item's path ${a.path} is not a test file; give a test path such as tests/<name>.test.ts, or prove the task with a gate instead`));
    }
  }
  if (task.acceptance.some((a) => a.kind === "test") && runTests.every((g) => unavailable.has(g))) {
    const why = runTests.length === 0 ? "no per-task test gate is configured" : runTests.map((g) => `${g}: ${unavailable.get(g)}`).join("; ");
    issues.push(issue("plan.gate_unavailable", `: tests cannot run in this repository (${why}); ${instead}`));
  }
  return issues;
}

function checkSize(task: Task, budget: number, o: CheckOptions): Issue[] {
  const request = (o.request ?? "").trim();
  try {
    requiredSections({ task, root: o.root, budget, protectedPaths: o.protectedPaths, taskText: fence(taskText(task)),
      reserved: request === "" ? [] : [fence(clip(request, MAX_REQUEST_RESERVE))] });
    return [];
  } catch (error) {
    if (error instanceof TaskTooLargeError) return [{ task: task.id, reason: "plan.too_large_for_context", message: error.message }];
    throw error;
  }
}
