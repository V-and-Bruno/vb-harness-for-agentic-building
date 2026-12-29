// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError } from "../errors.ts";
import * as parse from "../parse.ts";
import type { Json } from "../parse.ts";
import { normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";

const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
export const ACCEPTANCE_KINDS = ["gate", "test", "assert"] as const;
/** Conventional Commits types a task's commit can carry. */
export const COMMIT_TYPES = ["feat", "fix", "chore", "docs", "test", "refactor", "style", "perf"] as const;

/** How a task is proven: a check, a test (which the task writes when write is true), or a point for the review. */
export type Acceptance =
  | { kind: "gate"; gate: string }
  | { kind: "test"; path: string; write: boolean; describe: string }
  | { kind: "assert"; text: string };

/** delete: files the task removes; each must exist when the task runs. */
export interface TaskFiles { create: string[]; modify: string[]; read: string[]; delete: string[] }

/** One small task (DESIGN.md 5.3). type is for its commit, or null when the plan gave none. */
export interface Task {
  id: string;
  title: string;
  intent: string;
  files: TaskFiles;
  dependsOn: string[];
  acceptance: Acceptance[];
  type: (typeof COMMIT_TYPES)[number] | null;
}

/** options: short answers the user can pick from; they may always answer in their own words. */
export interface Question { text: string; blocking: boolean; options: string[] }

/** A validated plan. Checks against the repository (paths, sizes) live in checks.ts. */
export interface Plan { tasks: Task[]; questions: Question[] }

const [MAX_OPTIONS, MAX_OPTION] = [4, 160];
const unique = (list: readonly string[]): string[] => [...new Set(list)];
const tests = (task: Task): Extract<Acceptance, { kind: "test" }>[] => task.acceptance.filter((a) => a.kind === "test");

/** @returns test paths the task may write */
export function writtenTests(task: Task): string[] { return tests(task).filter((a) => a.write).map((a) => a.path); }

/** @returns every test path that proves this task */
export function acceptanceTests(task: Task): string[] { return tests(task).map((a) => a.path); }

/** @returns existing test paths that must pass and must not be created or edited */
export function readonlyTests(task: Task): string[] { return tests(task).filter((a) => !a.write).map((a) => a.path); }

/** @returns every path the task may write */
export function writable(task: Task): string[] {
  const written = writtenTests(task);
  return unique([...task.files.create.filter((p) => !written.includes(p)), ...task.files.modify, ...written]);
}

/** @returns every path the task may delete */
export function deletable(task: Task): string[] { return unique([...task.files.modify, ...task.files.delete]); }

/** @returns every path the task creates, modifies or deletes */
export function changes(task: Task): string[] { return unique([...task.files.create, ...task.files.modify, ...task.files.delete]); }

/** @returns one line for prompts and reports */
export function acceptanceLine(a: Acceptance): string {
  if (a.kind === "gate") return `check ${a.gate} passes`;
  if (a.kind === "assert") return `review: ${a.text}`;
  return `test ${a.path}${a.write ? " (write it)" : " (existing; must pass, do not create or edit)"}: ${a.describe}`;
}

/** @returns the task as a model sees it (callers fence it: plans are model output, I9) */
export function taskText(task: Task): string {
  return `${task.id}: ${task.title}\n${task.intent}\n\nAcceptance:\n${task.acceptance.map((a) => `- ${acceptanceLine(a)}`).join("\n")}`;
}

/** Tasks in dependency order, keeping the plan's order where it is free. @throws ParseError on a dependency cycle */
export function ordered(plan: Plan): Task[] {
  const out: Task[] = [];
  const done = new Set<string>();
  while (out.length < plan.tasks.length) {
    const ready = plan.tasks.find((t) => !done.has(t.id) && t.dependsOn.every((d) => done.has(d)));
    if (ready === undefined) {
      throw new ParseError(`tasks: dependency cycle among ${plan.tasks.map((t) => t.id).filter((id) => !done.has(id)).join(", ")}`);
    }
    done.add(ready.id);
    out.push(ready);
  }
  return out;
}

/** @returns ids of every task that depends on id, directly or not */
export function dependants(plan: Plan, id: string): string[] {
  const found = new Set<string>();
  const todo = [id];
  for (let at = todo.shift(); at !== undefined; at = todo.shift()) {
    for (const t of plan.tasks) if (t.dependsOn.includes(at) && !found.has(t.id)) todo.push((found.add(t.id), t.id));
  }
  return [...found];
}

/**
 * The plan with each task depending on the task that creates a file it uses. Eval runs lost whole tasks to this: told
 * three times to add the dependency, a model sent the same plan back. Only a file exactly one other task creates is
 * linked, and never when that would make a cycle: those are left for the checks to report.
 */
export function linkDependencies(plan: Plan): Plan {
  const norm = (p: string): string => normalizedOrNull(p) ?? p;
  const creators = new Map<string, string[]>();
  for (const t of plan.tasks) for (const p of t.files.create) creators.set(norm(p), [...(creators.get(norm(p)) ?? []), t.id]);
  const deps = new Map(plan.tasks.map((t) => [t.id, [...t.dependsOn]]));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    from === to || (deps.get(from) ?? []).some((d) => !seen.has(d) && reaches((seen.add(d), d), to, seen));
  for (const task of plan.tasks) {
    for (const p of [...task.files.modify, ...task.files.read, ...task.files.delete]) {
      const [id, other] = creators.get(norm(p)) ?? [];
      if (id !== undefined && other === undefined && !reaches(task.id, id) && !reaches(id, task.id)) deps.get(task.id)?.push(id);
    }
  }
  return { ...plan, tasks: plan.tasks.map((t) => ({ ...t, dependsOn: deps.get(t.id) ?? [] })) };
}

/** @returns the plan in its JSON form, without empty optional parts */
export function planJson(plan: Plan): Json {
  return {
    tasks: plan.tasks.map(({ files, type, ...t }) => {
      const { delete: removed, ...rest } = files;
      return { ...t, files: removed.length === 0 ? rest : files, ...(type === null ? {} : { type }) };
    }),
    questions: plan.questions.map(({ options, ...q }) => (options.length === 0 ? q : { ...q, options })),
  };
}

/**
 * Strict parsing of planner output and plan files (DESIGN.md 5.3).
 * @param root worktree root, so an existing test a task writes counts as modified rather than created
 * @throws ParseError with the exact path, e.g. "tasks[2].files.modify: expected array of strings, got null"
 */
export function parsePlan(raw: unknown, root: string | null = null): Plan {
  const h = parse.object(raw, "plan");
  parse.knownKeys(h, ["tasks", "questions"], "");
  const list = parse.array(h["tasks"], "tasks").map((t, i) => parseTask(t, `tasks[${i}]`, root));
  const ids = list.map((t) => t.id);
  list.forEach((t, i) => {
    if (ids.indexOf(t.id) < i) throw new ParseError(`tasks[${i}].id: duplicate id ${t.id}`);
  });
  list.forEach((t, i) => t.dependsOn.forEach((d) => {
    if (!ids.includes(d)) throw new ParseError(`tasks[${i}].dependsOn: no task ${d}`);
    if (d === t.id) throw new ParseError(`tasks[${i}].dependsOn: a task cannot depend on itself`);
  }));
  const questions = parse.array(parse.field(h, "questions", []), "questions").map((q, i) => {
    const path = `questions[${i}]`;
    const o = parse.object(q, path);
    parse.knownKeys(o, ["text", "blocking", "options"], path);
    return { text: parse.str(o["text"], `${path}.text`), blocking: parse.bool(parse.field(o, "blocking", false), `${path}.blocking`), options: optionsOf(parse.field(o, "options", [])) };
  });
  return { tasks: list, questions };
}

// Only an offer to the user: what is not a short answer is left out, and never costs the plan. One alone is no choice.
function optionsOf(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string").map((v) => v.replace(/\s+/g, " ").trim()).filter((v) => v !== "" && v.length <= MAX_OPTION) : [];
  const few = unique(list).slice(0, MAX_OPTIONS);
  return few.length > 1 ? few : [];
}

function parseTask(raw: unknown, path: string, root: string | null): Task {
  const h = parse.object(raw, path);
  parse.knownKeys(h, ["id", "title", "intent", "files", "dependsOn", "acceptance", "type"], path);
  const id = parse.str(h["id"], `${path}.id`);
  if (!TASK_ID.test(id)) parse.fail(`${path}.id`, "id like T1 (starts with a letter, 1-16 letters/digits/-/_)", id);
  const given = parse.object(h["files"], `${path}.files`);
  parse.knownKeys(given, ["create", "modify", "read", "delete"], `${path}.files`);
  const list = (key: string): string[] => [...parse.strings(parse.field(given, key, []), `${path}.files.${key}`)];
  const files: TaskFiles = { create: list("create"), modify: list("modify"), read: list("read"), delete: list("delete") };
  const acceptance = parse.array(h["acceptance"], `${path}.acceptance`).map((a, i) => parseAcceptance(a, `${path}.acceptance[${i}]`));
  // A test the task writes is one of its files, so the edit rules, the checks and the file count all see it.
  const known = new Set([...files.create, ...files.modify].map((p) => normalizedOrNull(p) ?? p));
  for (const a of acceptance) {
    if (a.kind !== "test" || !a.write || known.has(normalizedOrNull(a.path) ?? a.path)) continue;
    known.add(normalizedOrNull(a.path) ?? a.path);
    files[root !== null && existsIn(root, a.path) ? "modify" : "create"].push(a.path);
  }
  return {
    id, title: parse.str(h["title"], `${path}.title`), intent: parse.str(h["intent"], `${path}.intent`), files,
    dependsOn: [...parse.strings(parse.field(h, "dependsOn", []), `${path}.dependsOn`)], acceptance,
    type: "type" in h ? parse.oneOf(h["type"], `${path}.type`, COMMIT_TYPES) : null,
  };
}

/** @returns whether a repository path exists in the worktree; false for one that leads outside it */
export function existsIn(root: string, rel: string): boolean {
  try {
    return fs.existsSync(resolveInWorktree(root, rel));
  } catch (error) {
    if (error instanceof PathError) return false;
    throw error;
  }
}

function parseAcceptance(raw: unknown, path: string): Acceptance {
  const h = parse.object(raw, path);
  const kind = parse.oneOf(h["kind"], `${path}.kind`, ACCEPTANCE_KINDS);
  if (kind === "gate") {
    parse.knownKeys(h, ["kind", "gate"], path);
    return { kind, gate: parse.str(h["gate"], `${path}.gate`) };
  }
  if (kind === "assert") {
    parse.knownKeys(h, ["kind", "text"], path);
    return { kind, text: parse.str(h["text"], `${path}.text`) };
  }
  parse.knownKeys(h, ["kind", "path", "write", "describe"], path);
  return { kind, path: parse.str(h["path"], `${path}.path`), write: parse.bool(parse.field(h, "write", false), `${path}.write`),
    describe: parse.str(h["describe"], `${path}.describe`) };
}
