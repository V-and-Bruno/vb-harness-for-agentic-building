// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, ParseError, codeOf } from "./errors.ts";
import { isDir, join, readJson, writeJson } from "./fsx.ts";
import * as parse from "./parse.ts";
import type { Json } from "./parse.ts";

/** A time a reminder comes at, in the computer's own time: "2026-12-25T09:00". As text, a later one is greater. */
export type Slot = string;

export interface Reminder {
  id: string;
  title: string;
  /** 0 is Sunday */
  days: readonly number[];
  /** "09:00" */
  time: string;
  /** what the model is told to write */
  text: string;
  model: { profile: string; model: string; thinking?: "off" | "low" | "medium" | "high" | "max" };
  /** the user was told that this model does not run on this computer, and chose it */
  online: boolean;
  paused: boolean;
  /** the one chat it writes in */
  chat: string | null;
  /** only slots later than this one come: the last one that did, or when the schedule was set */
  after: Slot;
  /** came, and the user has not opened its chat since */
  unread: boolean;
  /** the last slot that came, and whether it came late */
  last: { slot: Slot; missed: boolean } | null;
}

const ID = /^[0-9a-f]{12}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SLOT = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/;
const MAX = { title: 80, text: 4000, reminders: 50 };
/** A reminder this late was missed: the app was closed, or the computer slept. */
const LATE_MS = 5 * 60_000;
const STALE_CLAIM_MS = 60_000;

const two = (n: number): string => String(n).padStart(2, "0");
export const slotOf = (d: Date): Slot => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;

// The slot `offset` days from now, or null when the reminder does not come on that weekday. Date fills in a time that a
// clock change skips, so such a day still has its reminder.
function slotOn(r: Pick<Reminder, "days" | "time">, now: Date, offset: number): { slot: Slot; at: Date } | null {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  if (!r.days.includes(day.getDay())) return null;
  const [h = 0, m = 0] = r.time.split(":").map(Number);
  return { slot: `${slotOf(day).slice(0, 11)}${r.time}`, at: new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m) };
}

/** @returns the slot that is due: only the latest, however many went by */
export function dueSlot(r: Reminder, now: Date): { slot: Slot; missed: boolean } | null {
  if (r.paused) return null;
  for (let back = 0; back >= -7; back -= 1) {
    const s = slotOn(r, now, back);
    if (s !== null && s.at <= now) return s.slot > r.after ? { slot: s.slot, missed: now.getTime() - s.at.getTime() > LATE_MS } : null;
  }
  return null;
}

/** @returns when it comes next; null while it is paused */
export function nextSlot(r: Reminder, now: Date): Slot | null {
  if (r.paused) return null;
  for (let on = 0; on <= 8; on += 1) {
    const s = slotOn(r, now, on);
    if (s !== null && s.at > now && s.slot > r.after) return s.slot;
  }
  return null;
}

/**
 * The user's reminders, each a file of its own in taskmaster/reminders/. Only the app's page adds or changes one: neither
 * a model nor `harness taskmaster` can.
 */
export class Reminders {
  readonly #dir: string;

  constructor(home: string) { this.#dir = join(home, "taskmaster", "reminders"); }

  /** @returns by title. A file that is not a valid reminder is left out. */
  list(): Reminder[] {
    if (!isDir(this.#dir)) return [];
    return fs.readdirSync(this.#dir).flatMap((name) => this.#read(name.replace(/\.json$/, "")) ?? []).sort((a, b) => a.title.localeCompare(b.title));
  }

  /** @throws ConfigError */
  get(id: string): Reminder {
    const found = this.#read(id);
    if (found === null) throw new ConfigError("no such reminder: it was deleted");
    return found;
  }

  /** Add a reminder, or change the one `id` names. A new time counts from now on. @throws ParseError */
  save(id: string | null, data: Json, now: Date): Reminder {
    const before = id === null ? null : this.get(id);
    if (before === null && this.list().length >= MAX.reminders) throw new ParseError(`at most ${MAX.reminders} reminders`);
    const words = (key: string, max: number, what: string): string => {
      const text = typeof data[key] === "string" ? data[key].trim() : "";
      if (text === "" || text.length > max) throw new ParseError(`${what}: 1 to ${max} characters`);
      return text;
    };
    const wanted = { title: words("title", MAX.title, "the title").replace(/\s+/g, " "), text: words("text", MAX.text, "what to write"), days: daysOf(data["days"]), time: timeOf(data["time"]), model: modelOf(data["model"]), online: data["online"] === true };
    const isMoved = before === null || before.time !== wanted.time || before.days.join() !== wanted.days.join();
    const r: Reminder = { id: before?.id ?? randomBytes(6).toString("hex"), paused: false, chat: null, unread: false, last: null, ...before, ...wanted, after: isMoved ? later(before?.after, slotOf(now)) : before.after };
    this.#write(r);
    return r;
  }

  /** Change what the app itself keeps about it. */
  update(id: string, change: Partial<Pick<Reminder, "chat" | "after" | "unread" | "last" | "model" | "online">>): Reminder {
    const r = { ...this.get(id), ...change };
    this.#write(r);
    return r;
  }

  /** While it is paused nothing comes, and nothing counts as missed afterwards. */
  pause(id: string, paused: boolean, now: Date): Reminder {
    const r = this.get(id);
    const next = { ...r, paused, after: later(r.after, slotOf(now)) };
    this.#write(next);
    return next;
  }

  delete(id: string): void {
    fs.rmSync(join(this.#dir, `${this.get(id).id}.json`));
    for (const kind of ["due", "told"] as const) this.#forget(kind, id);
  }

  /**
   * Take a slot, so it comes once even when two harnesses run in this folder, and after a restart.
   * @param kind "due": write its message; "told": show its notification
   * @returns false when it was taken before
   */
  claim(kind: "due" | "told", id: string, slot: Slot): boolean {
    const folder = join(this.#dir, kind);
    const mine = `${id}-${slot.replace(":", "")}`;
    fs.mkdirSync(folder, { recursive: true });
    try {
      fs.closeSync(fs.openSync(join(folder, mine), "wx"));
    } catch (error) {
      if (codeOf(error) === "EEXIST") return false;
      throw error;
    }
    this.#forget(kind, id, mine);
    return true;
  }

  /** @returns whether a slot was taken a while ago: who took it is not coming back to it */
  isStale(id: string, slot: Slot): boolean {
    const stat = fs.statSync(join(this.#dir, "due", `${id}-${slot.replace(":", "")}`), { throwIfNoEntry: false });
    return stat !== undefined && Date.now() - stat.mtimeMs > STALE_CLAIM_MS;
  }

  #forget(kind: string, id: string, but = ""): void {
    const folder = join(this.#dir, kind);
    for (const f of isDir(folder) ? fs.readdirSync(folder) : []) if (f.startsWith(`${id}-`) && f !== but) fs.rmSync(join(folder, f), { force: true });
  }

  #write(r: Reminder): void { writeJson(join(this.#dir, `${r.id}.json`), r); }

  #read(id: string): Reminder | null {
    if (!ID.test(id)) return null;
    try {
      const raw = parse.object(readJson(join(this.#dir, `${id}.json`)), "reminder");
      const last = raw["last"] == null ? null : parse.object(raw["last"], "last");
      return {
        id, title: parse.str(raw["title"], "title"), text: parse.str(raw["text"], "text"), days: daysOf(raw["days"]), time: timeOf(raw["time"]), model: modelOf(raw["model"]),
        online: raw["online"] === true, paused: raw["paused"] === true, chat: raw["chat"] == null ? null : parse.str(raw["chat"], "chat"), after: slotIn(raw["after"]), unread: raw["unread"] === true,
        last: last === null ? null : { slot: slotIn(last["slot"]), missed: last["missed"] === true },
      };
    } catch {
      return null;
    }
  }
}

const later = (a: Slot | undefined, b: Slot): Slot => (a !== undefined && a > b ? a : b);

function daysOf(value: unknown): number[] {
  const days = Array.isArray(value) ? [...new Set(value)].filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
  if (days.length === 0) throw new ParseError("choose at least one day");
  return days;
}

function timeOf(value: unknown): string {
  if (typeof value !== "string" || !TIME.test(value)) throw new ParseError("give a time such as 09:00");
  return value;
}

function slotIn(value: unknown): Slot {
  if (typeof value !== "string" || !SLOT.test(value)) throw new ParseError("not a time");
  return value;
}

function modelOf(value: unknown): Reminder["model"] {
  const m = parse.object(value, "model");
  const t = m["thinking"];
  const thinking = t === "off" || t === "low" || t === "medium" || t === "high" || t === "max" ? t : undefined;
  return { profile: parse.str(m["profile"], "model.profile"), model: parse.str(m["model"], "model.model"), ...(thinking === undefined ? {} : { thinking }) };
}
