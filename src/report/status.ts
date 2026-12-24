// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { codeOf } from "../errors.ts";
import { readJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { isAlive } from "../state/lock.ts";
import { reasonText } from "../state/reasons.ts";
import type { RunStore } from "../state/run-store.ts";
import { duration, rejectionCounts } from "./render.ts";
import { type PlannedTask, type RunFiles, blockedTask, lastGates, loadRun, stringsOf } from "./sources.ts";

const MARK = { done: "✓", active: "●", pending: "○", blocked: "✕", skipped: "↷" } as const;
/** Statuses after which a run no longer changes by itself. */
const SETTLED = ["done", "failed", "stopped", "plan_rejected", "waiting", "planned", "dry_run"];
const STEPS = [["gather", "task.gather"], ["implement", "task.implement"], ["apply", "task.apply"], ["gates", "task.gates"], ["fix", "task.fix"]] as const;
const REVIEW_STEPS = [["discover", "review.discover"], ["verify", "review.verify"], ["judge", "review.judge"], ["support", "review.support"],
  ["challenge", "review.challenge"], ["confirm-test", "review.confirm_test"]] as const;
const TITLE_WIDTH = 28;
const REASON_ROWS = 8;

/** The progress view of DESIGN.md 11.5 as plain text, for `harness status`, built from the run's files alone. */
export function renderStatus(store: RunStore): string {
  const data = loadRun(store);
  const { totals: t } = data.summary;
  return [
    `Run ${data.runId} · ${data.status || "unknown"} · ${duration(t.elapsedMs)} · ${kilo(tokensOf(data))} tok`,
    stageStrip(data), "",
    ...(data.tasks.length === 0 ? ["(no plan yet)"] : data.tasks.flatMap((task) => taskLines(data, task))), "",
    `Outputs  ${t.produced} produced · ${t.accepted} accepted · ${t.rejected} rejected (${Math.round(t.rejectionRate * 100)}%)`,
    ...rejectionCounts(data).slice(0, REASON_ROWS).map(([reason, n, stages]) => `  ${String(n).padStart(3)}  ${reasonText(reason).padEnd(34)} ${stages.join(", ")}`),
    ...stringsOf(data.run["questions"]).map((q) => `Question: ${plain(q)} (answer with: harness answer ${data.runId})`),
  ].join("\n");
}

/** @returns the same view as data, for --json */
export function statusJson(store: RunStore): Json {
  const data = loadRun(store);
  return { run: data.runId, status: data.status, tasks: Object.fromEntries(data.states), summary: data.summary, tokens: tokensOf(data) };
}

/** @returns whether the run has stopped changing: it ended, waits for the user, or its process is gone */
export function isSettled(store: RunStore): boolean {
  if (SETTLED.includes(String(store.readRun()["status"]))) return true;
  try {
    const holder = readJson(store.lockPath);
    return isObject(holder) && typeof holder["pid"] === "number" && !isAlive(holder["pid"]);
  } catch (error) {
    if (error instanceof SyntaxError || codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

function plain(text: string, max = 300): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const kilo = (n: number): string => (n < 1000 ? String(n) : `${Math.round(n / 100) / 10}K`);
const tokensOf = (data: RunFiles): number => data.calls.reduce((n, c) => n + c.tokensIn + c.tokensOut, 0);

function stageStrip(data: RunFiles): string {
  const total = data.tasks.length;
  const finished = [...data.states.values()].filter((s) => ["done", "blocked", "skipped"].includes(s.state)).length;
  const plan = ["planning", "waiting"].includes(data.status) ? MARK.active : total === 0 ? MARK.pending : MARK.done;
  const tasks = total === 0 || (finished === 0 && data.status !== "running") ? MARK.pending : finished === total ? MARK.done : MARK.active;
  const stage = (name: string): string => {
    const kinds = data.events.filter((e) => e.stage === name && e.task === undefined).map((e) => e.kind);
    return kinds.includes("stage_finished") ? MARK.done : kinds.includes("stage_started") ? MARK.active : MARK.pending;
  };
  return `Plan ${plan} ── Tasks ${finished}/${total} ${tasks} ── Integration ${stage("integration")} ── Final review ${stage("final_review")} ── Report ${stage("report")}`;
}

function taskLines(data: RunFiles, { id, title, dependsOn }: PlannedTask): string[] {
  const s = data.states.get(id);
  const head = `${id.padEnd(5)} ${plain(title, TITLE_WIDTH - 1).padEnd(TITLE_WIDTH)} `;
  switch (s?.state) {
    case "done": {
      const checks = lastGates(data.dir, id);
      const commit = s.commit === null ? "no changes" : `committed ${s.commit.slice(0, 7)}`;
      return [`${head}${MARK.done} ${commit.padEnd(18)} gates ${checks.filter((g) => g.status === "passed").length}/${checks.length}   fix ${s.fixRounds}`];
    }
    case "blocked": return [`${head}${MARK.blocked} blocked: ${reasonText(s.reason ?? "")} (tasks/${id}/blocked.${blockedTask(data.dir, id).patch ? "patch" : "json"})`];
    case "skipped": return [`${head}${MARK.skipped} skipped: ${plain(s.reason ?? "", 60)}`];
    case undefined: case "pending": {
      const waiting = dependsOn.filter((d) => data.states.get(d)?.state !== "done");
      return [`${head}${MARK.pending}${waiting.length === 0 ? "" : ` waiting on ${waiting.join(", ")}`}`];
    }
    default: {
      const { stage = null, attempts = 1 } = data.summary.tasks[id] ?? {};
      const seen = new Set(data.events.filter((e) => e.task === id).map((e) => e.stage));
      const marks = (steps: readonly (readonly [string, RunFiles["events"][number]["stage"]])[]): string =>
        steps.map(([name, step]) => `${name} ${step === stage ? MARK.active : seen.has(step) ? MARK.done : MARK.pending}`).join(" ");
      return [`${head}${MARK.active} ${(stage ?? "").replace(".", " › ")}   (attempt ${Math.max(attempts, 1)})`, `      ${marks(STEPS)} review: ${marks(REVIEW_STEPS)}`];
    }
  }
}
