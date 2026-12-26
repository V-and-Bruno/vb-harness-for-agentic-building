// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { dirname, join, readTextOrNull, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { isoSeconds } from "../text.ts";
import { isReason } from "./reasons.ts";

export const KINDS = ["stage_started", "stage_finished", "accepted", "rejected", "retried", "split", "skipped",
  "blocked", "question", "done"] as const;
export const STAGES = ["intake", "map", "plan", "plan.check",
  "task.gather", "task.implement", "task.apply", "task.gates", "task.fix",
  "review.discover", "review.reconcile", "review.verify", "review.judge", "review.support", "review.challenge", "review.confirm_test",
  "task.commit", "integration", "final_review", "report"] as const;
const FIELDS = ["task", "subject", "reason", "detail", "attempt", "model", "profile", "tokens", "ms"] as const;

export type Kind = (typeof KINDS)[number];
export type Stage = (typeof STAGES)[number];

export interface EventFields {
  task?: string | null;
  subject?: string | null;
  /** a code from reasons.ts */
  reason?: string | null;
  detail?: string | null;
  attempt?: number | null;
  model?: string | null;
  profile?: string | null;
  tokens?: { in: number; out: number; thinking?: number; cached?: number; savedMs?: number } | null;
  ms?: number | null;
}

/** One line of events.jsonl. */
export interface RunEvent extends EventFields {
  seq: number;
  at: string;
  run: string;
  stage: Stage;
  kind: Kind;
}

export interface StageCount { started: number; accepted: number; rejected: number; ms: number }
export interface TaskState { stage: string | null; status: string; attempts: number }

/** The log folded into counters; the progress view, status, the report and the eval metrics read only this. */
export interface Summary {
  seq: number;
  stages: Record<string, StageCount>;
  reasons: Record<string, number>;
  tasks: Record<string, TaskState>;
  totals: { produced: number; accepted: number; rejected: number; tokensIn: number; tokensOut: number; rejectionRate: number; elapsedMs: number };
}

/**
 * Append-only event log runs/<runId>/events.jsonl (DESIGN.md 10.3): every stage transition and every output the
 * harness throws away.
 */
export class Events {
  readonly path: string;
  readonly #runId: string;
  readonly #clock: () => Date;
  #seq: number;

  constructor(path: string, runId: string, clock: () => Date = () => new Date()) {
    this.path = path;
    this.#runId = runId;
    this.#clock = clock;
    this.#seq = lastSeq(readEvents(path));
  }

  /**
   * Append one event. A task's final outcome uses kind done, blocked or skipped with subject "task".
   * @throws TypeError on an unknown stage, kind, field or reason code
   */
  emit(stage: Stage, kind: Kind, fields: EventFields = {}): RunEvent {
    if (!STAGES.includes(stage)) throw new TypeError(`unknown event stage ${JSON.stringify(stage)}`);
    if (!KINDS.includes(kind)) throw new TypeError(`unknown event kind ${JSON.stringify(kind)}`);
    const unknown = Object.keys(fields).filter((k) => !(FIELDS as readonly string[]).includes(k));
    if (unknown.length > 0) throw new TypeError(`unknown event fields ${unknown.join(", ")}`);
    if (fields.reason != null && !isReason(fields.reason)) throw new TypeError(`unknown reason code ${JSON.stringify(fields.reason)}`);
    this.#seq += 1;
    const given = Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null));
    const event = { seq: this.#seq, at: isoSeconds(this.#clock()), run: this.#runId, stage, kind, ...given } as RunEvent;
    fs.mkdirSync(dirname(this.path), { recursive: true });
    fs.appendFileSync(this.path, `${endsMidLine(this.path) ? "\n" : ""}${JSON.stringify(event)}\n`);
    return event;
  }
}

/**
 * @param after only events with a seq greater than this
 * @returns events in order; a torn last line (a crash mid-write) is ignored
 */
export function readEvents(path: string, after = 0): RunEvent[] {
  return (readTextOrNull(path) ?? "").split("\n").flatMap((line) => {
    if (line === "") return [];
    try {
      const event: unknown = JSON.parse(line);
      return isObject(event) && typeof event["seq"] === "number" && event["seq"] > after ? [event as unknown as RunEvent] : [];
    } catch {
      return [];
    }
  });
}

/** Fold the log at path, cached in summary.json next to it until the log's size or time changes. */
export function summarize(path: string): Summary {
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return fold([]);
  const cache = join(dirname(path), "summary.json");
  const cached = parseCache(readTextOrNull(cache));
  if (cached !== null && cached["_size"] === stat.size && cached["_mtime"] === stat.mtimeMs) {
    return Object.fromEntries(Object.entries(cached).filter(([k]) => !k.startsWith("_"))) as unknown as Summary;
  }
  const folded = fold(readEvents(path));
  writeJson(cache, { ...folded, _size: stat.size, _mtime: stat.mtimeMs });
  return folded;
}

/** @returns the counters for a list of events */
export function fold(events: readonly RunEvent[]): Summary {
  const stages: Record<string, StageCount> = {};
  const reasons: Record<string, number> = {};
  const tasks: Record<string, TaskState> = {};
  const totals = { produced: 0, accepted: 0, rejected: 0, tokensIn: 0, tokensOut: 0, rejectionRate: 0, elapsedMs: 0 };
  for (const e of events) {
    const stage = own(stages, e.stage, () => ({ started: 0, accepted: 0, rejected: 0, ms: 0 }));
    if (e.kind === "stage_started") stage.started += 1;
    stage.ms += e.ms ?? 0;
    if (e.kind === "accepted" || e.kind === "rejected") {
      stage[e.kind] += 1;
      totals[e.kind] += 1;
      totals.produced += 1;
    }
    if (e.kind === "rejected" && e.reason) reasons[e.reason] = own(reasons, e.reason, () => 0) + 1;
    totals.tokensIn += e.tokens?.in ?? 0;
    totals.tokensOut += e.tokens?.out ?? 0;
    if (e.task) track(own(tasks, e.task, () => ({ stage: null, status: "pending", attempts: 0 })), e);
  }
  if (totals.produced > 0) totals.rejectionRate = Number((totals.rejected / totals.produced).toFixed(4));
  totals.elapsedMs = elapsedMs(events);
  return { seq: lastSeq(events), stages, reasons, tasks, totals };
}

function track(task: TaskState, e: RunEvent): void {
  task.stage = e.stage;
  task.attempts = Math.max(task.attempts, e.attempt ?? 0);
  // A task's own outcome is the done/blocked/skipped event whose subject is "task".
  if ((e.kind === "done" || e.kind === "blocked" || e.kind === "skipped") && e.subject === "task") {
    task.status = e.kind;
  } else if (task.status === "pending" || (e.kind === "stage_started" && task.status === "blocked")) {
    task.status = "running";
  }
}

// The wall clock can be set back during a run; a duration is never below zero.
function elapsedMs(events: readonly RunEvent[]): number {
  const ms = Date.parse(events.at(-1)?.at ?? "") - Date.parse(events[0]?.at ?? "");
  return Number.isNaN(ms) ? 0 : Math.max(0, ms);
}

function own<T>(table: Record<string, T>, key: string, initial: () => T): T {
  if (!Object.hasOwn(table, key)) table[key] = initial();
  return table[key] as T;
}

function lastSeq(events: readonly RunEvent[]): number {
  return events.reduce((max, e) => Math.max(max, e.seq), 0);
}

function parseCache(text: string | null): Json | null {
  try {
    const value: unknown = text === null ? null : JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function endsMidLine(path: string): boolean {
  const size = fs.statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0) return false;
  const fd = fs.openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 10;
  } finally {
    fs.closeSync(fd);
  }
}
