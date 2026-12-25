// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { isDir, join, readJson, writeJson } from "./fsx.ts";
import { type Json, isObject } from "./parse.ts";
import { readEvents } from "./state/events.ts";
import { RunStore } from "./state/run-store.ts";

// The user's progress: points, levels, a daily goal, a streak and milestones. Every number is counted from the event logs
// of real builds, where a part is done only when the project's own checks passed. Nothing is random, nothing expires, and
// demos do not count.

export const POINTS = { part: 100, firstTry: 50, build: 200, goal: 100, chat: 20, helper: 15, task: 25 } as const;
/** Points from one level to the next grow by this much each level. */
const LEVEL_STEP = 300;
const DAYS_SHOWN = 14;
const RUN_ID = /^r\d{8}-\d{6}-[0-9a-f]{4}$/;

/** What one build added. */
export interface RunFacts {
  /** when each part passed, and whether it did so without a fix */
  parts: { at: string; first: boolean }[];
  /** every part of the plan passed, and so did the final checks */
  complete: boolean;
  /** answers of the model that the checks refused */
  caught: number;
}

export interface Activity { chats?: number; helpers?: number; tasks?: number; models?: number }
export interface Milestone { id: string; name: string; text: string; now: number; goal: number }
export interface Progress {
  points: number;
  level: number;
  /** points since this level began, and how many it takes */
  into: number;
  need: number;
  today: number;
  goal: number;
  streak: number;
  /** a part passed today, so the streak is safe */
  streakToday: boolean;
  /** parts in a row that passed at the first try, now and at best */
  row: number;
  bestRow: number;
  parts: number;
  builds: number;
  caught: number;
  days: { day: string; parts: number }[];
  milestones: Milestone[];
}

/** @returns the local calendar day, e.g. "2026-10-16" */
export function dayOf(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}
const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** @returns what a build's log says it achieved */
export function factsOf(store: RunStore): RunFacts {
  const [parts, fixed, done]: [RunFacts["parts"], Set<string>, Set<string>] = [[], new Set(), new Set()];
  let caught = 0;
  for (const e of readEvents(store.eventsPath)) {
    if (e.kind === "rejected" && e.stage !== "intake") caught += 1;
    if (!e.task) continue;
    if (e.stage === "task.fix") fixed.add(e.task);
    if (e.subject === "task" && e.kind === "done" && !done.has(e.task)) {
      done.add(e.task);
      parts.push({ at: e.at, first: !fixed.has(e.task) });
    }
  }
  return { parts, complete: parts.length > 0 && store.readRun()["status"] === "done" && done.size === plannedParts(store), caught };
}

function plannedParts(store: RunStore): number {
  try {
    const plan = readJson(store.planPath);
    return isObject(plan) && Array.isArray(plan["tasks"]) ? plan["tasks"].length : 0;
  } catch {
    return 0;
  }
}

/** @param runs oldest first */
export function count(runs: readonly RunFacts[], goal: number, now: Date = new Date(), activity: Activity = {}): Progress {
  const parts = runs.flatMap((r) => r.parts).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const perDay = new Map<string, number>();
  let [row, bestRow] = [0, 0];
  for (const p of parts) {
    const day = dayOf(new Date(p.at));
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
    row = p.first ? row + 1 : 0;
    bestRow = Math.max(bestRow, row);
  }
  const builds = runs.filter((r) => r.complete).length;
  const caught = runs.reduce((n, r) => n + r.caught, 0);
  const goalDays = [...perDay.values()].filter((n) => n >= goal).length;
  const [chats, helpers, tasks, models] = [activity.chats ?? 0, activity.helpers ?? 0, activity.tasks ?? 0, activity.models ?? 0];
  // Distinct models unlock explorer milestones without inflating per-reply points.
  const points = parts.length * POINTS.part + parts.filter((p) => p.first).length * POINTS.firstTry + builds * POINTS.build + goalDays * POINTS.goal
    + chats * POINTS.chat + helpers * POINTS.helper + tasks * POINTS.task;
  let [level, into] = [1, points];
  while (into >= level * LEVEL_STEP) {
    into -= level * LEVEL_STEP;
    level += 1;
  }
  const today = dayOf(now);
  const streaks = streaksOf([...perDay.keys()].map(dayNumber).sort((a, b) => a - b), dayNumber(today));
  const days = Array.from({ length: DAYS_SHOWN }, (_, i) => {
    const day = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS_SHOWN - 1 - i)));
    return { day, parts: perDay.get(day) ?? 0 };
  });
  return { points, level, into, need: level * LEVEL_STEP, today: perDay.get(today) ?? 0, goal, streak: streaks.now, streakToday: perDay.has(today), row, bestRow, parts: parts.length, builds, caught, days,
    milestones: milestones({ parts: parts.length, builds, bestRow, caught, streak: streaks.best, goalDays, chats, helpers, tasks, models }) };
}

// Days with a checked part. One day off does not end a streak: rest is part of the work.
function streaksOf(days: readonly number[], today: number): { now: number; best: number } {
  let [run, best] = [0, 0];
  days.forEach((d, i) => {
    run = i > 0 && d - (days[i - 1] ?? 0) <= 2 ? run + 1 : 1;
    best = Math.max(best, run);
  });
  const last = days.at(-1);
  return { now: last !== undefined && today - last <= 2 ? run : 0, best };
}

function milestones(n: { parts: number; builds: number; bestRow: number; caught: number; streak: number; goalDays: number; chats: number; helpers: number; tasks: number; models: number }): Milestone[] {
  const one = (id: string, now: number, steps: readonly (readonly [goal: number, name: string])[], text: (goal: number) => string): Milestone[] =>
    steps.map(([goal, name]) => ({ id: `${id}-${goal}`, name, text: text(goal), now: Math.min(now, goal), goal }));
  return [
    ...one("parts", n.parts, [[1, "It works"], [10, "Warmed up"], [50, "Fifty up"], [100, "Hundred up"], [500, "Machine"]], (g) => (g === 1 ? "Your first piece passed its checks" : `${g} pieces passed their checks`)),
    ...one("builds", n.builds, [[1, "Whole thing"], [10, "Ten for ten"], [50, "Shipyard"]], (g) => (g === 1 ? "A build with every piece passed" : `${g} builds with every piece passed`)),
    ...one("row", n.bestRow, [[5, "On a roll"], [10, "Clean ten"], [25, "Untouchable"]], (g) => `${g} pieces in a row passed at the first try`),
    ...one("caught", n.caught, [[10, "Good eye"], [100, "Eagle eye"], [1000, "Iron gate"]], (g) => `${g} wrong answers caught before you saw them`),
    ...one("streak", n.streak, [[3, "Three days"], [7, "Full week"], [30, "Full month"]], (g) => `Checked work on ${g} days in a row`),
    ...one("goal", n.goalDays, [[1, "Goal!"], [10, "Ten goals"], [50, "Always hits"]], (g) => (g === 1 ? "Reach your daily goal" : `Reach your daily goal on ${g} days`)),
    ...one("chats", n.chats, [[1, "First words"], [10, "Regular"], [50, "Deep bench"]], (g) => (g === 1 ? "Have your first real chat" : `Have ${g} real chats`)),
    ...one("helpers", n.helpers, [[1, "Second opinion"], [10, "Teamwork"], [50, "Orchestrator"]], (g) => (g === 1 ? "Let a model ask another model for help" : `${g} answers across multiple models`)),
    ...one("tasks", n.tasks, [[1, "Crossed off"], [10, "Getting it done"], [50, "Clear desk"]], (g) => (g === 1 ? "Tick off your first Taskmaster task" : `Tick off ${g} Taskmaster tasks`)),
    ...one("models", n.models, [[2, "Polyglot"], [4, "Explorer"]], (g) => `Chat with ${g} different models`),
  ];
}

/** Counts progress over the runs folder. What a build achieved is remembered in progress.json, so it outlives its run folder. */
export class ProgressBook {
  readonly #runs: string;
  readonly #file: string;
  readonly #seen = new Map<string, string>();
  #known: Record<string, RunFacts>;

  constructor(home: string) {
    this.#runs = join(home, "runs");
    this.#file = join(home, "progress.json");
    this.#known = readBook(this.#file);
  }

  read(goal: number, now: Date = new Date(), activity: Activity = {}): Progress {
    let changed = false;
    for (const id of isDir(this.#runs) ? fs.readdirSync(this.#runs) : []) {
      if (!RUN_ID.test(id)) continue;
      const store = new RunStore(this.#runs, id);
      const sig = [store.eventsPath, join(store.dir, "run.json")].map((f) => fs.statSync(f, { throwIfNoEntry: false })).map((s) => `${s?.size} ${s?.mtimeMs}`).join(" ");
      if (this.#seen.get(id) === sig) continue;
      this.#seen.set(id, sig);
      const facts = factsOf(store);
      if (JSON.stringify(facts) === JSON.stringify(this.#known[id])) continue;
      this.#known[id] = facts;
      changed = true;
    }
    if (changed) writeJson(this.#file, { runs: this.#known });
    return count(Object.keys(this.#known).sort().flatMap((id) => this.#known[id] ?? []), goal, now, activity);
  }
}

function readBook(file: string): Record<string, RunFacts> {
  try {
    const raw = readJson(file);
    const runs = isObject(raw) && isObject(raw["runs"]) ? raw["runs"] : {};
    return Object.fromEntries(Object.entries(runs).filter(([id, r]) => RUN_ID.test(id) && isFacts(r))) as Record<string, RunFacts>;
  } catch {
    return {}; // none yet, or damaged: counted again from the runs
  }
}

function isFacts(value: unknown): value is RunFacts {
  return isObject(value) && typeof value["complete"] === "boolean" && Number.isInteger(value["caught"]) && Array.isArray(value["parts"]) &&
    value["parts"].every((p: unknown) => isObject(p) && typeof (p as Json)["at"] === "string" && !Number.isNaN(Date.parse(String((p as Json)["at"]))) && typeof (p as Json)["first"] === "boolean");
}
