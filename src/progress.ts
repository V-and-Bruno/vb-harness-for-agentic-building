// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { isDir, join, readJson, writeJson } from "./fsx.ts";
import { type Milestone, milestones } from "./milestones.ts";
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

export interface Activity { chats?: number; helpers?: number; tasks?: number; models?: number; projects?: number; messages?: number; longestChat?: number }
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
  const [chats, helpers, tasks, models, projects] = [activity.chats ?? 0, activity.helpers ?? 0, activity.tasks ?? 0, activity.models ?? 0, activity.projects ?? 0];
  // Distinct models unlock explorer milestones without inflating per-reply points.
  const points = parts.length * POINTS.part + parts.filter((p) => p.first).length * POINTS.firstTry + builds * POINTS.build + goalDays * POINTS.goal
    + chats * POINTS.chat + helpers * POINTS.helper + tasks * POINTS.task;
  let [level, into] = [1, points];
  while (into >= level * LEVEL_STEP) {
    into -= level * LEVEL_STEP;
    level += 1;
  }
  const today = dayOf(now);
  const worked = [...perDay.keys()].map(dayNumber).sort((a, b) => a - b);
  const streaks = streaksOf(worked, dayNumber(today));
  const whole = runs.filter((r) => r.complete);
  const fixedDays = new Set(parts.filter((p) => !p.first).map((p) => dayOf(new Date(p.at))));
  const [weekdays, perWeek]: [number[], Map<number, number>] = [[0, 0, 0, 0, 0, 0, 0], new Map()];
  for (const [day, n] of perDay) {
    const d = dayNumber(day); // day 0 was a Thursday
    weekdays[(d + 4) % 7] = (weekdays[(d + 4) % 7] ?? 0) + n;
    const week = Math.floor((d + 3) / 7);
    perWeek.set(week, (perWeek.get(week) ?? 0) + n);
  }
  const days = Array.from({ length: DAYS_SHOWN }, (_, i) => {
    const day = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS_SHOWN - 1 - i)));
    return { day, parts: perDay.get(day) ?? 0 };
  });
  return { points, level, into, need: level * LEVEL_STEP, today: perDay.get(today) ?? 0, goal, streak: streaks.now, streakToday: perDay.has(today), row, bestRow, parts: parts.length, builds, caught, days,
    milestones: milestones({
      chats, messages: activity.messages ?? 0, longestChat: activity.longestChat ?? 0, projects, parts: parts.length, firstTries: parts.filter((p) => p.first).length, bestRow, builds,
      clean: whole.filter((r) => r.parts.every((p) => p.first)).length, biggest: most(whole.map((r) => r.parts.length)), caught, goalDays, streak: streaks.best, days: worked.length,
      months: new Set([...perDay.keys()].map((d) => d.slice(0, 7))).size, bestDay: most(perDay.values()), bestWeek: most(perWeek.values()), perfectDays: [...perDay].filter(([d, n]) => n >= 3 && !fixedDays.has(d)).length, weekdays,
      returns: worked.filter((d, i) => i > 0 && d - (worked[i - 1] ?? d) > 7).length, tasks, models, helpers, level, points,
    }) };
}

const most = (numbers: Iterable<number>): number => [...numbers].reduce((a, b) => Math.max(a, b), 0);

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
