// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Mistakes that a failing test proved and nobody fixed: the build says so when it ends, and can go on to repair them.

import * as fs from "node:fs";
import { codeOf } from "../errors.ts";
import { isDir, isFile, join, readJson, writeJson } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { type Plan, type Task, writable } from "../plan/plan.ts";
import type { RunStore } from "../state/run-store.ts";
import { OPEN_EXAMPLES } from "../task/examples.ts";

export interface Defect {
  file: string;
  line: number;
  problem: string;
  /** the test that fails while the mistake is there */
  test: { path: string; content: string };
  /** the task whose review found it, or null for the review of the whole build */
  task: string | null;
  /** a repair was tried and did not work */
  tried: boolean;
}
export interface FollowUp { task: Task; test: { path: string; content: string } }

const FOLLOW_UP = /R\d+$/;
export const isFollowUp = (id: string): boolean => FOLLOW_UP.test(id);

const pathOf = (store: RunStore): string => join(store.dir, "defects.json");

function toDefect(v: unknown): Defect[] {
  if (!isObject(v) || !isObject(v["test"])) return [];
  const { path, content } = v["test"];
  if (typeof v["problem"] !== "string" || typeof v["file"] !== "string" || typeof path !== "string" || typeof content !== "string") return [];
  return [{ file: v["file"], line: Number(v["line"]) || 0, problem: v["problem"], test: { path, content }, task: typeof v["task"] === "string" ? v["task"] : null, tried: v["tried"] === true }];
}

export function readDefects(store: RunStore): Defect[] {
  const saved = isFile(pathOf(store)) ? readJson(pathOf(store)) : [];
  return Array.isArray(saved) ? saved.flatMap(toDefect) : [];
}

export const writeDefects = (store: RunStore, list: readonly Defect[]): void => writeJson(pathOf(store), list);

/** Add to the list; what stands there already in the same words or at the same place is not added twice. */
export function addDefects(store: RunStore, more: readonly Defect[]): void {
  const all = readDefects(store);
  for (const d of more) if (!all.some((a) => a.file === d.file && (a.problem === d.problem || (a.line > 0 && a.line === d.line)))) all.push(d);
  writeDefects(store, all);
}

/** What run.json, the app and the report show. */
export const shownDefects = (store: RunStore): { file: string; line: number; problem: string; tried: boolean }[] => readDefects(store).map(({ file, line, problem, tried }) => ({ file, line, problem, tried }));

/** A task that fixes one proven mistake of another task, and must make its test pass. */
export function followUp(task: Task, { problem, file, test }: Pick<Defect, "problem" | "file" | "test">, id: string): FollowUp {
  return {
    test,
    task: {
      id, title: `Fix: ${problem.slice(0, 80)}`, type: "fix", dependsOn: [task.id],
      intent: `A review of ${task.id} found this defect, and the test ${test.path} confirms it: ${problem} Make that test pass without weakening it.`,
      files: { create: [], modify: [file], read: [], delete: [] },
      acceptance: [{ kind: "test", path: test.path, write: true, describe: "fails while the defect is present" }, ...task.acceptance.filter((a) => a.kind === "gate")],
    },
  };
}

/** Put repairs into the plan of a finished build, each with its failing test. @returns the plan to go on with */
export function planRepairs(store: RunStore, plan: Plan, defects: readonly Defect[]): Plan {
  const tasks = [...plan.tasks];
  for (const d of defects) {
    const owner = tasks.find((t) => t.id === d.task) ?? tasks.findLast((t) => !isFollowUp(t.id) && writable(t).includes(d.file)) ?? tasks.findLast((t) => !isFollowUp(t.id));
    if (owner === undefined) continue;
    const base = owner.id.replace(FOLLOW_UP, "");
    // A repair that was tried has left its folder behind, so its number is not used again.
    let n = 1;
    while (tasks.some((t) => t.id === `${base}R${n}`) || store.readTaskState(`${base}R${n}`) !== null) n += 1;
    const { task, test } = followUp(owner, d, `${base}R${n}`);
    store.writeTaskFile(task.id, "confirm-test.json", { ...test, repairs: d });
    tasks.push(task);
  }
  return { ...plan, tasks };
}

/** @returns the mistake a task was asked to repair, or null for every other task */
export function repairedBy(store: RunStore, id: string): Defect | null {
  const file = join(store.taskDir(id), "confirm-test.json");
  const saved = isFile(file) ? readJson(file) : null;
  return isObject(saved) ? (toDefect(saved["repairs"])[0] ?? null) : null;
}

/** Open request-check points that the review doubted and could not check (never defects: I8). */
export interface UncheckedItem { file: string; line: number; problem: string; why: string }
export interface UncheckedSummary { count: number; why: string; items: UncheckedItem[] }

export const MAX_UNCHECKED_ITEMS = 5;
const REQUEST_GAP_PREFIX = /^The request asks for this and the change does not do it:\s*/i;

function plainUncheckedReason(detail: string, reason: string): string {
  if (detail.includes("confirm.no_gate")) return "the project has no test command";
  if (detail.includes("confirm.fallback_limit")) return "only 3 built-in checks run per review";
  if (detail.includes("confirm.no_test")) return "no check test could be written";
  if (detail.includes("confirm.test_skipped")) return "the test command could not run";
  if (detail.includes("confirm.test_timeout")) return "the test command timed out";
  if (detail.includes("confirm.test_load_error")) return "the check test could not load";
  if (detail.includes("confirm.test_non_assertion")) return "the built-in check did not fail with an assertion";
  if (reason === "confirm.test_not_writable") return "a check test could not be written";
  return "the review could not check it";
}

function plainUncheckedProblem(problem: string): string {
  const clean = problem.replace(REQUEST_GAP_PREFIX, "").replace(/\s+/g, " ").trim();
  return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
}

/** Read open request.gap questions from a final_review.json record. */
export function shownUnchecked(finalReview: unknown): UncheckedSummary {
  const questions = isObject(finalReview) && Array.isArray(finalReview["questions"]) ? finalReview["questions"].filter(isObject) : [];
  // Where a test was written and passed, the point was checked and nothing was found.
  const open = questions.filter((q) => q["claimReason"] === "request.gap" && q["reason"] !== "confirm.test_passes");
  if (open.length === 0) return { count: 0, why: "", items: [] };
  const items = open.map((q) => ({
    file: typeof q["file"] === "string" ? q["file"] : "",
    line: Number(q["line"]) || 1,
    problem: plainUncheckedProblem(typeof q["problem"] === "string" ? q["problem"] : ""),
    why: plainUncheckedReason(typeof q["detail"] === "string" ? q["detail"] : "", typeof q["reason"] === "string" ? q["reason"] : ""),
  }));
  const why = [...new Set(items.map((i) => i.why))].join(", ");
  return { count: items.length, why, items: items.slice(0, MAX_UNCHECKED_ITEMS) };
}

/** @returns results worked out from the request that the finished code does not give; the example or the code may be wrong */
function openExamples(store: RunStore): UncheckedItem[] {
  const tasks = join(store.dir, "tasks");
  if (!isDir(tasks)) return [];
  return fs.readdirSync(tasks).sort().flatMap((id) => {
    const file = join(tasks, id, OPEN_EXAMPLES);
    const saved = isFile(file) ? readJson(file) : [];
    return (Array.isArray(saved) ? saved.filter(isObject) : []).map((e) => ({ file: String(e["file"] ?? ""), line: 1, problem: plainUncheckedProblem(String(e["problem"] ?? "")), why: "a tried example gave another result" }));
  });
}

/** Load what stayed open: results that did not match, and the request.gap points of the run's final_review.json. */
export function uncheckedOf(store: RunStore): UncheckedSummary {
  const review = reviewUnchecked(store);
  const examples = openExamples(store);
  if (examples.length === 0) return review;
  return { count: review.count + examples.length, why: [...new Set([...examples.map((e) => e.why), ...(review.why === "" ? [] : [review.why])])].join(", "),
    items: [...examples, ...review.items].slice(0, MAX_UNCHECKED_ITEMS) };
}

function reviewUnchecked(store: RunStore): UncheckedSummary {
  if (!isFile(store.finalReviewPath)) return { count: 0, why: "", items: [] };
  try {
    return shownUnchecked(readJson(store.finalReviewPath));
  } catch (error) {
    if (error instanceof SyntaxError || codeOf(error) === "ENOENT") return { count: 0, why: "", items: [] };
    throw error;
  }
}
