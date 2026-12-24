// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { ConfigError, ParseError } from "../src/errors.ts";
import { join } from "../src/fsx.ts";
import type { Json } from "../src/parse.ts";
import { type Reminder, Reminders, dueSlot, nextSlot, slotOf } from "../src/reminders.ts";
import { parallelTest as test, withDir } from "./support/helpers.ts";

process.env["TZ"] = "America/New_York"; // a place that changes its clocks

const MODEL = { profile: "default", model: "m" };
const WEEKDAYS = [1, 2, 3, 4, 5];
const DAILY = { title: "Daily goal", days: WEEKDAYS, time: "09:00", text: "Write my goal.", model: MODEL };
/** 2026-12-07 is a Monday. */
const at = (day: number, time = "00:00", month = 12): Date => new Date(`2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${time}:00`);
const withStore = (body: (store: Reminders, home: string) => void) => () => withDir(async (home) => body(new Reminders(home), home));
const reminder = (over: Partial<Reminder> = {}): Reminder => ({ ...DAILY, id: "0".repeat(12), online: false, paused: false, chat: null, after: "2026-12-07T08:00", unread: false, last: null, ...over });

test("it is due from its minute on, on its days, in the computer's own time", () => {
  assert.equal(dueSlot(reminder(), at(7, "08:59")), null);
  assert.deepEqual(dueSlot(reminder(), at(7, "09:00")), { slot: "2026-12-07T09:00", missed: false });
  assert.deepEqual(dueSlot(reminder(), at(7, "09:04")), { slot: "2026-12-07T09:00", missed: false });
  assert.deepEqual(dueSlot(reminder(), at(7, "11:30")), { slot: "2026-12-07T09:00", missed: true });
  assert.equal(dueSlot(reminder({ after: "2026-12-07T09:00" }), at(7, "09:01")), null, "it came already");
  assert.equal(dueSlot(reminder({ after: "2026-12-11T09:00" }), at(12, "09:00")), null, "Saturday");
  assert.equal(dueSlot(reminder({ paused: true }), at(7, "09:00")), null);
});

test("many missed times are one reminder: the latest", () => {
  assert.deepEqual(dueSlot(reminder(), at(24, "12:00")), { slot: "2026-12-24T09:00", missed: true });
  assert.deepEqual(dueSlot(reminder({ days: [5], time: "16:00" }), at(17, "10:00")), { slot: "2026-12-11T16:00", missed: true }, "last Friday's");
  assert.deepEqual(dueSlot(reminder({ days: [1] }), at(14, "08:00")), { slot: "2026-12-07T09:00", missed: true }, "a week ago, just before the next one");
});

test("the next time", () => {
  const friday = { days: [5], time: "16:00" };
  assert.equal(nextSlot(reminder(), at(7, "08:00")), "2026-12-07T09:00");
  assert.equal(nextSlot(reminder(), at(7, "09:00")), "2026-12-08T09:00");
  assert.equal(nextSlot(reminder(), at(11, "10:00")), "2026-12-14T09:00", "over the weekend");
  assert.equal(nextSlot(reminder(friday), at(11, "16:00")), "2026-12-18T16:00", "a week on");
  assert.equal(nextSlot(reminder({ days: [4], after: "2026-12-07T08:00" }), at(31, "10:00")), "2027-01-07T09:00", "over the new year");
  assert.equal(nextSlot(reminder({ paused: true }), at(7)), null);
});

test("when the clocks change it still comes once, at its time", () => {
  // Spring: 02:00 to 03:00 is skipped on 8 March 2026. Autumn: 01:00 to 02:00 comes twice on 1 November 2026.
  const night = reminder({ days: [0], time: "02:30", after: "2026-03-07T00:00" });
  assert.equal(dueSlot(night, at(8, "01:59", 3)), null);
  assert.deepEqual(dueSlot(night, at(8, "03:30", 3)), { slot: "2026-03-08T02:30", missed: false });
  const morning = reminder({ days: [0], after: "2026-03-07T00:00" });
  assert.equal(dueSlot(morning, at(8, "08:59", 3)), null);
  assert.equal(dueSlot(morning, at(8, "09:00", 3))?.slot, "2026-03-08T09:00");
  const twice = reminder({ days: [0], time: "01:30", after: "2026-10-31T00:00" });
  const first = new Date("2026-11-01T05:30:00Z");
  assert.equal(dueSlot(twice, first)?.slot, "2026-11-01T01:30");
  assert.equal(dueSlot({ ...twice, after: "2026-11-01T01:30" }, new Date(first.getTime() + 3_600_000)), null, "not again in the second 01:30");
});

test("it is saved, changed, paused and deleted, and each counts from now on", withStore((store) => {
  const r = store.save(null, { ...DAILY, days: [5, 1, 1, 3] }, at(7, "10:00"));
  assert.deepEqual([r.days, r.after, r.paused, r.chat], [[1, 3, 5], "2026-12-07T10:00", false, null]);
  assert.equal(dueSlot(r, at(7, "10:01")), null, "today's time was over when it was added");
  const text = store.save(r.id, { ...DAILY, days: [1, 3, 5], text: "Other words." }, at(9, "09:01"));
  assert.equal(dueSlot(text, at(9, "09:01"))?.slot, "2026-12-09T09:00", "other words move nothing");
  const moved = store.save(r.id, { ...DAILY, time: "08:00" }, at(9, "09:02"));
  assert.equal(dueSlot(moved, at(9, "09:02")), null, "a new time counts from now on");
  store.pause(r.id, true, at(9, "09:03"));
  assert.equal(dueSlot(store.get(r.id), at(14, "12:00")), null);
  const back = store.pause(r.id, false, at(14, "12:00"));
  assert.deepEqual([dueSlot(back, at(14, "12:01")), nextSlot(back, at(14, "12:01"))], [null, "2026-12-15T08:00"], "what was skipped on purpose is not missed");
  store.delete(r.id);
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.get(r.id), ConfigError);
}));

test("wrong input is refused with a clear reason", withStore((store, home) => {
  const refused = (over: Json, why: RegExp): void => assert.throws(() => store.save(null, { ...DAILY, ...over }, at(7)), (e) => e instanceof ParseError && why.test(e.message), JSON.stringify(over));
  refused({ title: " " }, /title/);
  refused({ title: "x".repeat(81) }, /title/);
  refused({ text: "" }, /what to write/);
  for (const days of [[], [7], ["1"], null]) refused({ days }, /day/);
  for (const time of ["9:00", "24:00", "09:60", "", null]) refused({ time }, /09:00/);
  refused({ model: null }, /model/);
  assert.deepEqual(store.list(), []);
  const r = store.save(null, DAILY, at(7));
  fs.writeFileSync(join(home, "taskmaster/reminders", "f".repeat(12) + ".json"), "{ broken");
  assert.deepEqual(store.list().map((x) => x.id), [r.id], "a broken file hides nothing else");
  assert.throws(() => store.get("../../config"), ConfigError);
}));

test("a time is taken once, whoever asks, also after a restart", withStore((store, home) => {
  const { id } = store.save(null, DAILY, at(7));
  const slot = slotOf(at(7, "09:00"));
  assert.deepEqual([store.claim("due", id, slot), store.claim("due", id, slot), new Reminders(home).claim("due", id, slot)], [true, false, false]);
  assert.equal(store.claim("told", id, slot), true, "its notification is separate");
  assert.equal(store.isStale(id, slot), false);
  assert.equal(store.claim("due", id, slotOf(at(8, "09:00"))), true);
  assert.equal(fs.readdirSync(join(home, "taskmaster/reminders/due")).length, 1, "only the last one is kept");
}));
