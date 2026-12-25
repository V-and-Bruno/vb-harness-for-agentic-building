// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, writeJson } from "../src/fsx.ts";
import { POINTS, ProgressBook, type RunFacts, count, dayOf } from "../src/progress.ts";
import { parallelTest as test, withDir } from "./support/helpers.ts";

const NOW = new Date(2026, 9, 20, 12);
const ago = (days: number): string => new Date(2026, 9, 20 - days, 10).toISOString();
const run = (parts: [days: number, first: boolean][], over: Partial<RunFacts> = {}): RunFacts => ({ parts: parts.map(([d, first]) => ({ at: ago(d), first })), complete: false, caught: 0, ...over });

test("points come from parts, first tries, whole builds and daily goals", () => {
  const p = count([run([[0, true], [0, false], [0, true]], { complete: true, caught: 4 })], 3, NOW);
  assert.equal(p.points, 3 * POINTS.part + 2 * POINTS.firstTry + POINTS.build + POINTS.goal);
  assert.deepEqual([p.level, p.into, p.need, p.today, p.builds, p.caught, p.row, p.bestRow], [2, 400, 600, 3, 1, 4, 1, 1]);
  assert.deepEqual([p.days.length, p.days.at(-1)], [14, { day: dayOf(NOW), parts: 3 }]);
  assert.ok(p.milestones.some((m) => m.id === "parts-1" && m.now === 1));
  const none = count([], 3, NOW);
  assert.deepEqual([none.points, none.level, none.streak, none.streakToday], [0, 1, 0, false]);
});

test("one day off keeps a streak, two end it", () => {
  const streak = (...days: number[]): number => count([run(days.map((d) => [d, true]))], 3, NOW).streak;
  assert.deepEqual([streak(0, 1, 2), streak(0, 2, 3), streak(0, 3), streak(1, 2), streak(2), streak(3, 4)], [3, 3, 1, 2, 1, 0]);
});

test("the runs folder is counted, and what was reached outlives a run", () => withDir((home) => {
  const dir = join(home, "runs", "r20261020-100000-abcd");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "run.json"), { status: "done" });
  writeJson(join(dir, "plan.json"), { tasks: [{ id: "T1" }, { id: "T2" }] });
  let seq = 0;
  const event = (e: object): string => `${JSON.stringify({ seq: (seq += 1), at: ago(0), stage: "task.commit", subject: "task", kind: "done", ...e })}\n`;
  const log = join(dir, "events.jsonl");
  fs.writeFileSync(log, event({ task: "T1" }) + event({ task: "T1" }) + event({ task: "T2", stage: "task.fix", subject: "edit", kind: "started" }) + event({ task: "T2", stage: "task.gates", subject: "edit", kind: "rejected" }));
  const book = new ProgressBook(home);
  const first = book.read(3, NOW);
  assert.deepEqual([first.parts, first.builds, first.caught, first.row], [1, 0, 1, 1]);
  fs.appendFileSync(log, event({ task: "T2" }));
  const second = book.read(3, NOW);
  assert.deepEqual([second.parts, second.builds, second.row], [2, 1, 0]);
  fs.rmSync(dir, { recursive: true });
  assert.equal(new ProgressBook(home).read(3, NOW).points, second.points);
  fs.writeFileSync(join(home, "progress.json"), "{broken");
  assert.equal(new ProgressBook(home).read(3, NOW).points, 0);
}));

test("chats, helpers, ticked tasks and distinct models earn milestones and points", () => {
  const p = count([], 3, NOW, { chats: 2, helpers: 1, tasks: 3, models: 2 });
  assert.equal(p.points, 2 * POINTS.chat + 1 * POINTS.helper + 3 * POINTS.task);
  for (const id of ["chats-1", "helpers-1", "tasks-1", "models-2"]) {
    const m = p.milestones.find((x) => x.id === id);
    assert.ok(m && m.now >= m.goal, id);
  }
});
