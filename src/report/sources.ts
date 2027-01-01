// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { codeOf } from "../errors.ts";
import { isDir, isFile, join, readJson } from "../fsx.ts";
import { type GateResult } from "../gates/runner.ts";
import { type Json, isObject } from "../parse.ts";
import type { ReviewRecord } from "../review/reviewer.ts";
import { type RunEvent, type Summary, fold, readEvents } from "../state/events.ts";
import { type UncheckedSummary, uncheckedOf } from "../review/defects.ts";
import type { RunStore } from "../state/run-store.ts";

export interface PlannedTask { id: string; title: string; dependsOn: string[] }
export interface TaskStatus { state: string; reason: string | null; commit: string | null; fixRounds: number }
export interface ModelCall { role: string; profile: string; model: string | null; tokensIn: number; tokensOut: number; cached: number; thinking: number | null; ms: number }
export interface IntegrationResult { gate: string; verdict: string; status: string; reason: string | null }
export interface BlockedTask { reason: string | null; gates: Partial<GateResult>[]; patch: boolean }

/** Everything the report and the progress view read, loaded once from the run's own files. */
export interface RunFiles {
  runId: string;
  dir: string;
  run: Json;
  status: string;
  tasks: PlannedTask[];
  /** questions of the planner that did not stop the run */
  planQuestions: string[];
  states: Map<string, TaskStatus>;
  reviews: Map<string, ReviewRecord>;
  final: ReviewRecord | null;
  /** what the build could not confirm */
  unchecked: UncheckedSummary;
  events: RunEvent[];
  summary: Summary;
  calls: ModelCall[];
  baseline: Map<string, Partial<GateResult>>;
  integration: IntegrationResult[];
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "number" ? value : 0);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);

/** @returns strings of a list in run.json, such as baselineFailing or questions */
export function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
}

export function loadRun(store: RunStore): RunFiles {
  const run = store.readRun();
  const plan = object(store.planPath) ?? {};
  const tasks = objects(plan["tasks"]).map((t) => ({ id: text(t["id"]), title: text(t["title"]), dependsOn: stringsOf(t["dependsOn"]) }));
  const events = readEvents(store.eventsPath);
  const review = (path: string): ReviewRecord | null => object(path) as ReviewRecord | null; // written by Reviewer
  return {
    runId: store.runId, dir: store.dir, run, status: text(run["status"]), tasks, events, summary: fold(events),
    planQuestions: objects(plan["questions"]).filter((q) => q["blocking"] !== true).map((q) => text(q["text"])),
    states: new Map(tasks.map(({ id }) => {
      const s = store.readTaskState(id) ?? {};
      return [id, { state: text(s["state"]) || "pending", reason: text(s["reason"]) || null, commit: text(s["commit"]) || null, fixRounds: number(s["fixRounds"]) }];
    })),
    reviews: new Map(tasks.flatMap(({ id }) => {
      const found = review(join(store.taskDir(id), "review.json"));
      return found === null ? [] : [[id, found] as const];
    })),
    final: review(store.finalReviewPath), unchecked: uncheckedOf(store),
    calls: files(store.recordsDir, /\.json$/).flatMap((f) => toCall(object(f))),
    baseline: new Map(Object.entries(object(store.baselinePath) ?? {}).filter((e): e is [string, Partial<GateResult>] => isObject(e[1]))),
    integration: objects(json(join(store.dir, "integration.json"))) as unknown as IntegrationResult[], // written by Run
  };
}

/** @returns the task's last gate results */
export function lastGates(dir: string, id: string): Partial<GateResult>[] {
  const round = (f: string): number => Number(/gates-(\d+)\.json$/.exec(f)?.[1]);
  const last = files(join(dir, "tasks", id), /^gates-\d+\.json$/).sort((a, b) => round(a) - round(b)).at(-1);
  return last === undefined ? [] : (objects(json(last)) as Partial<GateResult>[]);
}

/** @returns what a blocked task left behind */
export function blockedTask(dir: string, id: string): BlockedTask {
  const at = join(dir, "tasks", id);
  const info = object(join(at, "blocked.json")) ?? {};
  return { reason: text(info["reason"]) || null, gates: objects(info["gates"]) as Partial<GateResult>[], patch: isFile(join(at, "blocked.patch")) };
}

/** @returns each task's review with its id, then the review of the whole run */
export function allReviews(data: RunFiles): [string, ReviewRecord][] {
  return [...data.reviews, ...(data.final === null ? [] : [["the whole run", data.final] as [string, ReviewRecord]])];
}

function toCall(r: Json | null): ModelCall[] {
  if (r === null) return [];
  const usage = isObject(r["usage"]) ? r["usage"] : {};
  return [{ role: text(r["role"]), profile: text(r["profile"]), model: text(r["model"]) || null, tokensIn: number(usage["in"]), tokensOut: number(usage["out"]), cached: number(usage["cached"]),
    thinking: typeof usage["thinking"] === "number" ? usage["thinking"] : null, ms: number(r["ms"]) }];
}

function files(dir: string, name: RegExp): string[] {
  return isDir(dir) ? fs.readdirSync(dir).filter((f) => name.test(f)).sort().map((f) => join(dir, f)) : [];
}

// A file that is missing or half-written counts as not there: the report says what it can.
function json(path: string): unknown {
  try {
    return readJson(path);
  } catch (error) {
    if (error instanceof SyntaxError || codeOf(error) === "ENOENT") return null;
    throw error;
  }
}

function object(path: string): Json | null {
  const value = json(path);
  return isObject(value) ? value : null;
}
