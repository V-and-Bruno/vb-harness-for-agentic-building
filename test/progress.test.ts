// SPDX-License-Identifier: Apache-2.0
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

test("tokens reused from memory add up over builds and chats, and only when a server counted them", () => withDir((home) => {
  const dir = join(home, "runs", "r20261020-100000-abcd");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "run.json"), { status: "done" });
  const turn = (tokens: object): string => `${JSON.stringify({ seq: 1, at: ago(0), stage: "task.implement", kind: "accepted", task: "T1", tokens })}\n`;
  fs.writeFileSync(join(dir, "events.jsonl"), turn({ in: 100, out: 5 }));
  assert.equal(new ProgressBook(home).read(3, NOW).reused, 0);
  fs.appendFileSync(join(dir, "events.jsonl"), turn({ in: 100, out: 5, cached: 80 }));
  assert.equal(new ProgressBook(home).read(3, NOW, { reused: 20 }).reused, 100);
  fs.rmSync(dir, { recursive: true });
  assert.equal(new ProgressBook(home).read(3, NOW).reused, 100, "a deleted run or chat takes nothing away");
}));

test("chats, helpers, ticked tasks and distinct models earn milestones and points", () => {
  const p = count([], 3, NOW, { chats: 2, helpers: 1, tasks: 3, models: 2 });
  assert.equal(p.points, 2 * POINTS.chat + 1 * POINTS.helper + 3 * POINTS.task);
  for (const id of ["chats-1", "helpers-1", "tasks-1", "models-2"]) {
    const m = p.milestones.find((x) => x.id === id);
    assert.ok(m && m.now >= m.goal, id);
  }
});

test("there are milestones for years: each has its own name, a badge and steps that grow", () => {
  const all = count([], 3, NOW).milestones;
  assert.ok(all.length >= 300, String(all.length));
  assert.equal(new Set(all.map((m) => m.name)).size, all.length);
  assert.equal(new Set(all.map((m) => m.id)).size, all.length);
  assert.deepEqual(all.filter((m) => m.now >= m.goal), [], "nothing is reached before anything is done");
  const badges = fs.readFileSync(new URL("../src/ui/public/js/badges.js", import.meta.url), "utf8");
  for (const kind of new Set(all.map((m) => m.id.split("-")[0] ?? ""))) {
    const goals = all.filter((m) => m.id.startsWith(`${kind}-`)).map((m) => m.goal);
    assert.deepEqual(goals, [...new Set(goals)].sort((a, b) => a - b), kind);
    assert.ok(/^on[a-z]+day$/.test(kind) || new RegExp(`\\b${kind}: ["\`]`).test(badges), `${kind} has no badge`);
  }
});

test("milestones count days, weeks, months, perfect days and returns", () => {
  // NOW is a Tuesday. 0 and 1 days ago are one week, 2 days ago (Sunday) the week before, 30 days ago another month.
  const p = count([run([[30, true], [30, true], [30, false]], { complete: true }), run([[2, true], [1, true], [0, true], [0, true], [0, true]], { complete: true })], 3, NOW, { projects: 2, messages: 12, longestChat: 6 });
  const now = (id: string): number | undefined => p.milestones.find((m) => m.id === id)?.now;
  assert.deepEqual(["days-1000", "months-120", "day-150", "week-500", "perfect-100", "clean-1000", "size-20", "first-25000", "back-10", "ontuesday-500", "onsunday-500", "allweek-1", "projects-3", "messages-50", "talk-10"].map(now),
    [4, 2, 3, 4, 1, 1, 5, 7, 1, 3, 4, 0, 2, 12, 6]);
  assert.equal(now("all-300") ?? now("all-290"), p.milestones.filter((m) => !m.id.startsWith("all-") && m.now >= m.goal).length);
});

test("days off never end a streak, and a good day goes on with one after a longer break", () => {
  const read = (days: [number, number][], rest: number[] = [], goal = 2): { now: number; mend: unknown; rest: boolean } => {
    const p = count([run(days.flatMap(([d, n]) => Array.from({ length: n }, (): [number, boolean] => [d, true])))], goal, NOW, {}, rest);
    return { now: p.streak, mend: p.mend, rest: p.restToday };
  };
  // NOW is a Tuesday: 1 day ago is Monday, 2 Sunday, 3 Saturday.
  assert.equal(read([[0, 1], [4, 1], [5, 1]]).now, 1, "three missed days end it");
  assert.equal(read([[0, 1], [4, 1], [5, 1]], [0, 6]).now, 3, "a free weekend leaves one missed day");
  assert.equal(read([[1, 1]], [2]).rest, true);
  assert.deepEqual(read([[4, 1], [5, 1]]), { now: 0, mend: { days: 2, need: 2 }, rest: false });
  assert.deepEqual(read([[0, 1], [4, 1], [5, 1]]).mend, { days: 2, need: 1 }, "one piece more today");
  assert.deepEqual(read([[0, 2], [4, 1], [5, 1]]), { now: 3, mend: null, rest: false });
  assert.deepEqual(read([[6, 1], [7, 1]]), { now: 0, mend: null, rest: false }, "five missed days are too long");
  assert.equal(read([[0, 2], [6, 1], [7, 1]]).now, 1);
  assert.equal(read([[0, 2], [4, 2], [8, 1]]).now, 1, "one repair in two weeks");
  assert.equal(read([[4, 2], [8, 1]]).mend, null, "none is offered either");
});

test("a week, and the best day, are counted as they were", () => {
  const p = count([run([[1, true], [0, true], [0, false], [0, true]], { complete: true }), run([[2, true], [2, true], [7, false]], { complete: true })], 3, NOW);
  assert.deepEqual(p.thisWeek, { from: "2026-10-19", pieces: 4, first: 3, builds: 1, days: 2, best: { day: "2026-10-20", pieces: 3 } });
  assert.deepEqual(p.lastWeek, { from: "2026-10-12", pieces: 3, first: 2, builds: 1, days: 2, best: { day: "2026-10-18", pieces: 2 } });
  assert.equal(p.record, "ever");
  assert.equal(count([run([[0, true], [1, true], [2, true]])], 3, NOW).record, null, "a tie is no record");
  assert.equal(count([run([[0, true], [0, true], [1, true], [2, true], [40, true], [40, true]])], 3, NOW).record, "month");
  assert.equal(count([run([[0, true]])], 3, NOW).record, null, "nothing to compare with");
});

test("a finished build keeps its name in the collection after its run is gone", () => withDir((home) => {
  const dir = join(home, "runs", "r20261020-100000-abcd");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "run.json"), { status: "done", repo: "/somewhere/private/bakery" });
  writeJson(join(dir, "plan.json"), { tasks: [{ id: "T1" }] });
  fs.writeFileSync(join(dir, "request.md"), "\n# A page for the bakery\nwith prices\n");
  fs.writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ seq: 1, at: ago(0), stage: "task.commit", subject: "task", kind: "done", task: "T1" })}\n`);
  new ProgressBook(home).read(3, NOW);
  fs.rmSync(dir, { recursive: true });
  const book = new ProgressBook(home);
  book.read(3, NOW);
  assert.deepEqual(book.collection(), [{ id: "r20261020-100000-abcd", title: "A page for the bakery", project: "bakery", at: ago(0), pieces: [true], caught: 0 }]);
  assert.ok(!fs.readFileSync(join(home, "progress.json"), "utf8").includes("private"), "only the folder's name is kept");
}));

test("a new goal or new days off count from the day they are chosen", () => withDir((home) => {
  const on = (day: number): Date => new Date(2026, 9, day, 12);
  // Monday 5 to Friday 9 and Monday 12 to Friday 16 October, one piece a day, weekends off.
  const days = [5, 6, 7, 8, 9, 12, 13, 14, 15, 16].map((d): [number, boolean] => [20 - d, true]);
  writeJson(join(home, "progress.json"), { runs: { "r20261005-100000-abcd": run(days) } });
  const best = (p: ReturnType<ProgressBook["read"]>): boolean => p.milestones.some((m) => m.id.startsWith("streak-") && m.now >= 10);
  const before = new ProgressBook(home).read(1, on(17), {}, [6, 0]);
  assert.deepEqual([before.streak, best(before)], [10, true]);
  const after = new ProgressBook(home).read(5, on(17), {}, [3]);
  assert.deepEqual([after.streak, best(after), after.points], [10, true, before.points], "the days before keep their own goal and days off");
  assert.equal(new ProgressBook(home).read(5, on(19), {}, [3]).streak, 0, "from today on the new days off count: Saturday and Sunday were missed");
  assert.equal(count([run(days)], 5, on(17), {}, [3]).streak, 5, "without that memory half of the streak would be gone");
  assert.deepEqual(JSON.parse(fs.readFileSync(join(home, "progress.json"), "utf8")).rules, [{ from: "", goal: 1, rest: [6, 0] }, { from: "2026-10-17", goal: 5, rest: [3] }]);
}));

test("deleting a chat or project never takes away reached activity milestones", () => withDir((home) => {
  const first = new ProgressBook(home).read(3, NOW, { chats: 5, messages: 25, longestChat: 12, projects: 2 });
  const reached = (p: ReturnType<ProgressBook["read"]>, id: string): boolean => {
    const m = p.milestones.find((x) => x.id === id);
    return m !== undefined && m.now >= m.goal;
  };
  assert.equal(reached(first, "chats-5"), true);
  assert.equal(reached(first, "messages-10"), true);
  assert.equal(reached(first, "talk-10"), true);
  assert.equal(reached(first, "projects-2"), true);

  // Even after chats and projects are deleted and ProgressBook reloads from disk, high-water marks hold
  const afterDelete = new ProgressBook(home).read(3, NOW, { chats: 1, messages: 2, longestChat: 2, projects: 1 });
  assert.equal(reached(afterDelete, "chats-5"), true, "chats milestone stays reached");
  assert.equal(reached(afterDelete, "messages-10"), true, "messages milestone stays reached");
  assert.equal(reached(afterDelete, "talk-10"), true, "long-chat milestone stays reached");
  assert.equal(reached(afterDelete, "projects-2"), true, "projects milestone stays reached");
  assert.equal(afterDelete.points, first.points, "points are never lost when chats are removed");
}));
