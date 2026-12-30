// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { basename } from "node:path";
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
/** A streak survives this many missed days in a row, and up to MENDABLE when the day of the return reaches the goal. */
const FREE_MISSED = 1;
const MENDABLE = 4;
/** One such repair in this many days, so that a streak still means something. */
const MEND_EVERY = 14;
/** "Your best day" says something only once there are a few to compare with. */
const DAYS_TO_COMPARE = 2;
const MAX_TITLE = 90;
const RUN_ID = /^r\d{8}-\d{6}-[0-9a-f]{4}$/;

/** What one build added. */
export interface RunFacts {
  /** when each part passed, and whether it did so without a fix */
  parts: { at: string; first: boolean }[];
  /** every part of the plan passed, and so did the final checks */
  complete: boolean;
  /** answers of the model that the checks refused */
  caught: number;
  /** what was asked for, and the project's name; older entries have neither */
  title?: string;
  project?: string;
  /** tokens the model had in memory and did not read again; absent when none, or not reported */
  reused?: number;
  /** about how long reading those would have taken */
  savedMs?: number;
}
/** A finished build, for the user's collection. */
export interface Keepsake { id: string; title: string; project: string; at: string; /** each piece: passed at the first try */ pieces: boolean[]; caught: number }
/** The daily goal and the days off as they were from a day on (empty: from the start), so that a change never touches the days before it. */
export interface Rule { from: string; goal: number; rest: number[] }
/** What was done from a Monday to its Sunday. */
export interface Week { from: string; pieces: number; first: number; builds: number; days: number; best: { day: string; pieces: number } | null }

export interface Activity { chats?: number; helpers?: number; tasks?: number; models?: number; projects?: number; messages?: number; longestChat?: number; /** tokens reused in chats, and the time that saved */ reused?: number; savedMs?: number }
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
  /** a streak that ended a few days ago, and the pieces still needed today to go on with it */
  mend: { days: number; need: number } | null;
  /** today is a day off the user chose */
  restToday: boolean;
  /** today has more pieces than any other day, of all time or of this month */
  record: "ever" | "month" | null;
  /** tokens reused from memory in builds and chats, as the servers counted them */
  reused: number;
  /** about how long reading those would have taken, where the speed is known */
  savedMs: number;
  thisWeek: Week;
  lastWeek: Week;
}

/** @returns the local calendar day, e.g. "2026-10-16" */
export function dayOf(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}
const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** @returns what a build's log says it achieved */
export function factsOf(store: RunStore): RunFacts {
  const [parts, fixed, done]: [RunFacts["parts"], Set<string>, Set<string>] = [[], new Set(), new Set()];
  let [caught, reused, savedMs] = [0, 0, 0];
  for (const e of readEvents(store.eventsPath)) {
    if (e.kind === "rejected" && e.stage !== "intake") caught += 1;
    reused += e.tokens?.cached ?? 0;
    savedMs += e.tokens?.savedMs ?? 0;
    if (!e.task) continue;
    if (e.stage === "task.fix") fixed.add(e.task);
    if (e.subject === "task" && e.kind === "done" && !done.has(e.task)) {
      done.add(e.task);
      parts.push({ at: e.at, first: !fixed.has(e.task) });
    }
  }
  return { parts, complete: parts.length > 0 && isWhole(store.readRun()) && done.size === plannedParts(store), caught, ...aboutRun(store), ...(reused > 0 ? { reused } : {}), ...(savedMs > 0 ? { savedMs } : {}) };
}

/** finished, and no proven mistake is left in it */
const isWhole = ({ status, defects }: Json): boolean => status === "done" && !(Array.isArray(defects) && defects.length > 0);

function aboutRun(store: RunStore): { title?: string; project?: string } {
  const title = (store.readRequest() ?? "").split("\n").map((l) => l.replace(/^[\s#*-]+/, "").trim()).find((l) => l !== "") ?? "";
  const project = basename(String(store.readRun()["repo"] ?? ""));
  return { ...(title === "" ? {} : { title: title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).trim()}…` : title }), ...(project === "" ? {} : { project }) };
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
export function count(runs: readonly RunFacts[], goal: number, now: Date = new Date(), activity: Activity = {}, rest: readonly number[] = [], rules: readonly Rule[] = []): Progress {
  const ruleOf = (day: string): { goal: number; rest: readonly number[] } => rules.findLast((r) => r.from <= day) ?? { goal, rest };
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
  const goalDays = [...perDay].filter(([day, n]) => n >= ruleOf(day).goal).length;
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
  const day0 = dayNumber(today);
  const streaks = streaksOf(worked, day0, { off: (d) => ruleOf(dayName(d)).rest.includes(weekdayOf(d)), enough: (d) => (perDay.get(dayName(d)) ?? 0) >= ruleOf(dayName(d)).goal });
  const whole = runs.filter((r) => r.complete);
  const fixedDays = new Set(parts.filter((p) => !p.first).map((p) => dayOf(new Date(p.at))));
  const [weekdays, perWeek]: [number[], Map<number, number>] = [[0, 0, 0, 0, 0, 0, 0], new Map()];
  for (const [day, n] of perDay) {
    const d = dayNumber(day);
    weekdays[weekdayOf(d)] = (weekdays[weekdayOf(d)] ?? 0) + n;
    const week = weekOf(d);
    perWeek.set(week, (perWeek.get(week) ?? 0) + n);
  }
  const days = Array.from({ length: DAYS_SHOWN }, (_, i) => {
    const day = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS_SHOWN - 1 - i)));
    return { day, parts: perDay.get(day) ?? 0 };
  });
  const doneToday = perDay.get(today) ?? 0;
  const before = [...perDay].filter(([d]) => d !== today);
  const beats = (days: typeof before): boolean => doneToday > 0 && days.length >= DAYS_TO_COMPARE && days.every(([, n]) => n < doneToday);
  return { mend: streaks.mend === 0 || doneToday >= goal ? null : { days: streaks.mend, need: goal - doneToday }, restToday: rest.includes(weekdayOf(day0)),
    record: beats(before) ? "ever" : beats(before.filter(([d]) => d.slice(0, 7) === today.slice(0, 7))) ? "month" : null,
    reused: runs.reduce((n, r) => n + (r.reused ?? 0), activity.reused ?? 0), savedMs: runs.reduce((n, r) => n + (r.savedMs ?? 0), activity.savedMs ?? 0),
    thisWeek: weekFrom(weekOf(day0), runs, parts, perDay), lastWeek: weekFrom(weekOf(day0) - 1, runs, parts, perDay), points, level, into, need: level * LEVEL_STEP, today: perDay.get(today) ?? 0, goal, streak: streaks.now, streakToday: perDay.has(today), row, bestRow, parts: parts.length, builds, caught, days,
    milestones: milestones({
      chats, messages: activity.messages ?? 0, longestChat: activity.longestChat ?? 0, projects, parts: parts.length, firstTries: parts.filter((p) => p.first).length, bestRow, builds,
      clean: whole.filter((r) => r.parts.every((p) => p.first)).length, biggest: most(whole.map((r) => r.parts.length)), caught, goalDays, streak: streaks.best, days: worked.length,
      months: new Set([...perDay.keys()].map((d) => d.slice(0, 7))).size, bestDay: most(perDay.values()), bestWeek: most(perWeek.values()), perfectDays: [...perDay].filter(([d, n]) => n >= 3 && !fixedDays.has(d)).length, weekdays,
      returns: worked.filter((d, i) => i > 0 && d - (worked[i - 1] ?? d) > 7).length, tasks, models, helpers, level, points,
    }) };
}

const most = (numbers: Iterable<number>): number => [...numbers].reduce((a, b) => Math.max(a, b), 0);

// Day 0 was a Thursday. Weeks begin on Monday.
const weekdayOf = (d: number): number => (d + 4) % 7;
const weekOf = (d: number): number => Math.floor((d + 3) / 7);
const dayName = (d: number): string => new Date(d * 86_400_000).toISOString().slice(0, 10);

function weekFrom(week: number, runs: readonly RunFacts[], parts: RunFacts["parts"], perDay: ReadonlyMap<string, number>): Week {
  const isIn = (at: string): boolean => weekOf(dayNumber(dayOf(new Date(at)))) === week;
  const mine = parts.filter((p) => isIn(p.at));
  const days = [...perDay].filter(([d]) => weekOf(dayNumber(d)) === week).sort((a, b) => b[1] - a[1]);
  return { from: dayName(week * 7 - 3), pieces: mine.length, first: mine.filter((p) => p.first).length, builds: runs.filter((r) => r.complete && isIn(r.parts.at(-1)?.at ?? "")).length, days: days.length,
    best: days[0] === undefined ? null : { day: days[0][0], pieces: days[0][1] } };
}

// Days with a checked part. One missed day does not end a streak, the user's days off are never missed, and after a longer
// break a day that reaches the goal goes on with it.
function streaksOf(days: readonly number[], today: number, { off, enough }: { off: (day: number) => boolean; enough: (day: number) => boolean }): { now: number; best: number; mend: number } {
  const missed = (from: number, to: number): number => {
    let n = 0;
    for (let d = from + 1; d < to && n <= MENDABLE; d += 1) if (!off(d)) n += 1;
    return n;
  };
  let [run, best, ended, mended] = [0, 0, 0, -Infinity]; // ended: the streak today could still go on with; mended: the day of the last repair
  const mayMend = (gap: number, d: number): boolean => gap <= MENDABLE && d - mended >= MEND_EVERY;
  days.forEach((d, i) => {
    const gap = i === 0 ? Infinity : missed(days[i - 1] ?? 0, d);
    const mends = gap > FREE_MISSED && mayMend(gap, d);
    const goesOn = gap <= FREE_MISSED || (mends && enough(d));
    ended = !goesOn && d === today && mends ? run : 0;
    if (goesOn && mends) mended = d;
    run = goesOn ? run + 1 : 1;
    best = Math.max(best, run);
  });
  const gap = days.length === 0 ? Infinity : missed(days.at(-1) ?? 0, today);
  const now = gap <= FREE_MISSED ? run : 0;
  const mend = now > 0 ? ended : mayMend(gap, today) ? run : 0;
  return { now, best, mend: mend > 1 ? mend : 0 };
}

/** Counts progress over the runs folder. What a build achieved is remembered in progress.json, so it outlives its run folder. */
export class ProgressBook {
  readonly #runs: string;
  readonly #file: string;
  readonly #seen = new Map<string, string>();
  #known: Record<string, RunFacts>;
  #rules: Rule[];
  #best: Activity;

  constructor(home: string) {
    this.#runs = join(home, "runs");
    this.#file = join(home, "progress.json");
    ({ runs: this.#known, rules: this.#rules, best: this.#best } = readBook(this.#file));
  }

  read(goal: number, now: Date = new Date(), activity: Activity = {}, rest: readonly number[] = []): Progress {
    let changed = this.#keepRule(dayOf(now), goal, rest);
    const merged = this.#keepBest(activity);
    if (merged.changed) changed = true;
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
    if (changed) writeJson(this.#file, { runs: this.#known, rules: this.#rules, best: this.#best });
    return count(Object.keys(this.#known).sort().flatMap((id) => this.#known[id] ?? []), goal, now, merged.activity, rest, this.#rules);
  }

  // Activity counts only move forward, so removing a chat or project never takes away a milestone or celebrates it twice.
  #keepBest(activity: Activity): { activity: Activity; changed: boolean } {
    let changed = false;
    const out: Record<string, number> = {};
    for (const key of ACTIVITY_KEYS) {
      const prev = this.#best[key] ?? 0;
      const now = activity[key] ?? 0;
      const high = Math.max(prev, now);
      if (high > prev) {
        this.#best = { ...this.#best, [key]: high };
        changed = true;
      }
      if (high > 0) out[key] = high;
    }
    return { activity: out as Activity, changed };
  }

  // A new goal or new days off count from today. @returns whether they changed
  #keepRule(today: string, goal: number, rest: readonly number[]): boolean {
    const last = this.#rules.at(-1);
    if (last?.goal === goal && String(last.rest) === String(rest)) return false;
    this.#rules = [...this.#rules.filter((r) => r.from < today), { from: last === undefined ? "" : today, goal, rest: [...rest] }];
    return true;
  }

  /** @returns every build with nothing left out, newest first; call after read() */
  collection(): Keepsake[] {
    return Object.entries(this.#known).filter(([, r]) => r.complete).map(([id, r]) => ({ id, title: r.title ?? "A finished build", project: r.project ?? "", at: r.parts.map((p) => p.at).sort().at(-1) ?? "", pieces: r.parts.map((p) => p.first), caught: r.caught }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }
}

const ACTIVITY_KEYS = ["chats", "helpers", "tasks", "models", "projects", "messages", "longestChat", "reused", "savedMs"] as const;

function readBook(file: string): { runs: Record<string, RunFacts>; rules: Rule[]; best: Activity } {
  try {
    const raw = readJson(file);
    const runs = isObject(raw) && isObject(raw["runs"]) ? raw["runs"] : {};
    const rules = isObject(raw) && Array.isArray(raw["rules"]) ? raw["rules"].filter(isRule) : [];
    const bestRaw = isObject(raw) && isObject(raw["best"]) ? raw["best"] : {};
    const best: Record<string, number> = {};
    for (const key of ACTIVITY_KEYS) {
      const v = bestRaw[key];
      if (typeof v === "number" && Number.isInteger(v) && v > 0) best[key] = v;
    }
    return { runs: Object.fromEntries(Object.entries(runs).filter(([id, r]) => RUN_ID.test(id) && isFacts(r))) as Record<string, RunFacts>, rules, best: best as Activity };
  } catch {
    return { runs: {}, rules: [], best: {} }; // none yet, or damaged: counted again from the runs
  }
}

function isRule(value: unknown): value is Rule {
  return isObject(value) && typeof value["from"] === "string" && Number.isInteger(value["goal"]) && Array.isArray(value["rest"]) && value["rest"].every((d) => Number.isInteger(d));
}

function isFacts(value: unknown): value is RunFacts {
  return isObject(value) && [value["title"], value["project"]].every((t) => t === undefined || typeof t === "string") && [value["reused"], value["savedMs"]].every((n) => n === undefined || Number.isInteger(n)) && typeof value["complete"] === "boolean" && Number.isInteger(value["caught"]) && Array.isArray(value["parts"]) &&
    value["parts"].every((p: unknown) => isObject(p) && typeof (p as Json)["at"] === "string" && !Number.isNaN(Date.parse(String((p as Json)["at"]))) && typeof (p as Json)["first"] === "boolean");
}
