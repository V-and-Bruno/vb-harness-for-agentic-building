// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, ParseError } from "./errors.ts";
import { isDir, isFile, join, readJson, sharingSafe, writeAtomic, writeJson } from "./fsx.ts";
import * as parse from "./parse.ts";
import { type Json, isObject } from "./parse.ts";

export const ACTIONS = ["add", "change", "remove"] as const;
export type Action = (typeof ACTIONS)[number];

/** What a session asks for: `text` goes in (add, change), `old` is what it replaces or takes out. */
export interface Ask { action: Action; text: string; old: string; under: string; from: string; why: string }
export interface Waiting extends Ask {
  id: string;
  at: string;
  /** the whole lines this would take out and put in, as the page is now; null when it does not fit the page any more */
  effect: { before: string; after: string } | null;
  /** changes whenever the request or its effect does: an approval names what the user was shown */
  seen: string;
}
/** A change a trusted model made: whole lines, from line `line` of the page on. */
export interface Change { id: string; at: string; from: string; why: string; line: number; before: string[]; after: string[] }
export interface Answer { id: string; answer: "approved" | "declined"; at: string }

const MAX = { page: 400_000, text: 20_000, line: 200, from: 60, why: 500, waiting: 50, answers: 100, changes: 30 };
const ID = /^[0-9a-f]{12}$/;
const HEADING = /^(#{1,3})\s+(.*)$/;

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/**
 * The side of other sessions (`harness taskmaster`): they read the page and leave requests, each a file of its own. This
 * class has no way to change the page; only Notepad does, and only the app's page, where the user is, uses that.
 */
export class NotepadDesk {
  protected readonly dir: string;

  constructor(home: string) { this.dir = join(home, "taskmaster"); }

  /** @returns the page as Markdown: a ticket is a line "- [ ] text", "- [x] text" when done */
  text(): string {
    const file = join(this.dir, "notes.md");
    return isFile(file) ? sharingSafe(() => fs.readFileSync(file, "utf8")).replaceAll("\r\n", "\n") : "";
  }

  /** @returns requests that wait for the user, oldest first. A file that is not a valid request is left out. */
  waiting(): Waiting[] {
    const folder = join(this.dir, "requests");
    if (!isDir(folder)) return [];
    const page = this.text();
    return fs.readdirSync(folder).flatMap((name): Waiting[] => {
      const id = name.replace(/\.json$/, "");
      if (!ID.test(id)) return [];
      try {
        const raw = parse.object(readJson(join(folder, name)), "request");
        const ask = parseAsk(raw);
        const done = apply(page, ask);
        const effect = done === null ? null : { before: done.before, after: done.after };
        return [{ ...ask, id, at: parse.str(raw["at"], "at").slice(0, 40), effect, seen: hash([ask, effect]) }];
      } catch {
        return [];
      }
    }).sort((a, b) => (a.at < b.at ? -1 : 1));
  }

  /** @returns what became of a request */
  outcome(id: string): "waiting" | Answer["answer"] | "unknown" {
    return this.waiting().some((w) => w.id === id) ? "waiting" : (this.answers().find((a) => a.id === id)?.answer ?? "unknown");
  }

  /**
   * Leave a request for the user. Besides the kinds of requests the page knows, "done" ticks off the task that has the words in `old`.
   * @returns its id. @throws ParseError when it does not fit the page, or is too much
   */
  ask(data: Json): string {
    const ask = parseAsk(data["action"] === "done" ? { ...data, ...tick(this.text(), String(data["old"] || data["text"] || "")) } : data);
    if (apply(this.text(), ask) === null) throw new ParseError(ask.action === "add" ? `there is no heading ${JSON.stringify(ask.under)}` : "the old text must be on the page exactly once: copy it as it is, with more around it if it is there twice");
    // The same thing asked twice waits once.
    const same = this.waiting().find((w) => (["action", "text", "old", "under", "from"] as const).every((k) => w[k] === ask[k]));
    if (same !== undefined) return same.id;
    if (this.waiting().length >= MAX.waiting) throw new ParseError(`${MAX.waiting} requests already wait for the user`);
    const id = randomBytes(6).toString("hex");
    writeJson(join(this.dir, "requests", `${id}.json`), { ...ask, at: new Date().toISOString() });
    return id;
  }

  protected answers(): Answer[] {
    const file = join(this.dir, "answers.json");
    return isFile(file) ? parse.array(readJson(file), "answers").filter(isObject) as unknown as Answer[] : [];
  }
}

/**
 * The user's side: what the app's page does, for itself or by approving a request, and what the app does for a model the
 * user trusts.
 */
export class Notepad extends NotepadDesk {
  /** names the page as it is: a save says which one it started from, so two windows never overwrite each other */
  version(): string { return hash(this.text()); }

  /** @returns the new version. @throws ConfigError when the page changed since `version` */
  save(text: unknown, version: unknown): string {
    if (typeof text !== "string") throw new ParseError("text: expected text");
    if (text.length > MAX.page) throw new ParseError(`the page is full: at most ${MAX.page.toLocaleString("en")} characters`);
    if (version !== this.version()) throw new ConfigError("Taskmaster was changed in another window");
    writeAtomic(join(this.dir, "notes.md"), text.replaceAll("\r\n", "\n"));
    return this.version();
  }

  /**
   * The user's answer to one request.
   * @param seen the request's `seen` as it was on the user's screen
   * @throws ConfigError when it is gone; ParseError when it is not what the user was shown any more
   */
  answer(id: string, approve: boolean, seen: string): void {
    const ask = this.waiting().find((w) => w.id === id);
    if (ask === undefined) throw new ConfigError("no request is waiting there any more");
    if (approve) {
      const done = apply(this.text(), ask);
      if (done === null || ask.seen !== seen) throw new ParseError("this changed since you saw it: look again, then approve");
      this.save(done.text, this.version());
    }
    this.#close(id, approve);
  }

  /** Carry out a request of a model the user trusts, and keep what it was, so the user can undo it. @throws ConfigError, ParseError */
  accept(id: string): void {
    const ask = this.waiting().find((w) => w.id === id);
    if (ask === undefined) throw new ConfigError("no request is waiting there any more");
    const page = this.text();
    const done = apply(page, ask);
    if (done === null) throw new ParseError("it does not fit the page any more");
    this.save(done.text, this.version());
    writeJson(join(this.dir, "changes.json"), [...this.changes(), { id, at: new Date().toISOString(), from: ask.from, why: ask.why, ...linesOf(page, done.text) }].slice(-MAX.changes));
    this.#close(id, true);
  }

  /** @returns what trusted models changed, oldest first, until the user puts it away */
  changes(): Change[] {
    const file = join(this.dir, "changes.json");
    try {
      return isFile(file) ? parse.array(readJson(file), "changes").filter(isObject) as unknown as Change[] : [];
    } catch {
      return [];
    }
  }

  /** Take one change back. Everything written since stays. @throws ConfigError, ParseError when its lines were changed again */
  undo(id: string): void {
    const all = this.changes();
    const change = all.find((c) => c.id === id);
    if (change === undefined) throw new ConfigError("no such change any more");
    const page = this.text();
    const lines = page === "" ? [] : page.split("\n");
    const { line, before, after } = change;
    const isAt = (at: number): boolean => after.every((text, i) => lines[at + i] === text);
    const spots = after.length === 0 ? [Math.min(line, lines.length)] : isAt(line) ? [line] : lines.map((_, i) => i).filter(isAt);
    if (spots.length !== 1) throw new ParseError("this part of the page was changed again since, so it cannot be undone by itself");
    lines.splice(spots[0]!, after.length, ...before);
    this.save(lines.join("\n"), this.version());
    writeJson(join(this.dir, "changes.json"), all.filter((c) => c !== change));
  }

  /** The user has seen these. */
  putAway(ids: readonly unknown[]): void {
    writeJson(join(this.dir, "changes.json"), this.changes().filter((c) => !ids.includes(c.id)));
  }

  #close(id: string, approve: boolean): void {
    writeJson(join(this.dir, "answers.json"), [...this.answers(), { id, answer: approve ? "approved" : "declined", at: new Date().toISOString() }].slice(-MAX.answers));
    fs.rmSync(join(this.dir, "requests", `${id}.json`), { force: true });
  }
}

/** @returns the lines that differ between two pages, and where they begin */
function linesOf(old: string, now: string): Pick<Change, "line" | "before" | "after"> {
  const [a, b] = [old, now].map((t) => (t === "" ? [] : t.split("\n"))) as [string[], string[]];
  let line = 0;
  while (line < a.length && line < b.length && a[line] === b[line]) line += 1;
  let same = 0;
  while (same < a.length - line && same < b.length - line && a[a.length - 1 - same] === b[b.length - 1 - same]) same += 1;
  return { line, before: a.slice(line, a.length - same), after: b.slice(line, b.length - same) };
}

/** @returns the one list ("# Heading") that got another name between two pages, null when that is not what happened */
export function renamedList(old: string, now: string): { from: string; to: string } | null {
  const [a, b] = [old, now].map((t) => t.split("\n").flatMap((l) => /^#\s+(.*?)\s*$/.exec(l)?.[1] || [])) as [string[], string[]];
  const at = a.flatMap((name, i) => (name === b[i] ? [] : [i]));
  const [from, to] = [a[at[0]!], b[at[0]!]];
  return a.length === b.length && at.length === 1 && from !== undefined && to !== undefined && !b.includes(from) && !a.includes(to) ? { from, to } : null;
}

const OPEN_TASK = /^(\s*[-*] )\[ \](?= )/;
const MARKER = /^\s*[-*] (?:\[[ x]\] ?)?/i;

/** @returns the change that ticks off the one open task with these words */
function tick(page: string, words: string): Json {
  const plain = words.trim().replace(MARKER, "").trim().toLowerCase();
  const open = page.split("\n").filter((line) => OPEN_TASK.test(line));
  const same = open.filter((line) => line.replace(MARKER, "").trim().toLowerCase() === plain);
  const found = same.length > 0 ? same : open.filter((line) => plain !== "" && line.toLowerCase().includes(plain));
  if (found.length !== 1) throw new ParseError(`${found.length === 0 ? "no open task has" : "more than one open task has"} those words: copy the words of one open task from the page`);
  return { action: "change", old: found[0]!, text: found[0]!.replace(OPEN_TASK, "$1[x]") };
}

/** @returns the page with a request carried out, and the lines it touched; null when it does not fit */
function apply(page: string, ask: Ask): { text: string; before: string; after: string } | null {
  if (ask.action === "add") {
    const lines = page === "" ? [] : page.split("\n");
    let at = lines.length;
    if (ask.under !== "") {
      const heads = lines.flatMap((line, i) => {
        const m = HEADING.exec(line);
        return m === null ? [] : [{ i, level: m[1]!.length, name: m[2]!.trim() }];
      });
      const mine = heads.filter((h) => h.name.toLowerCase() === ask.under.toLowerCase());
      if (mine.length !== 1) return null;
      at = heads.find((h) => h.i > mine[0]!.i && h.level <= mine[0]!.level)?.i ?? lines.length;
    }
    while (at > 0 && lines[at - 1]!.trim() === "") at -= 1;
    return { text: [...lines.slice(0, at), ...ask.text.split("\n"), ...lines.slice(at)].join("\n"), before: "", after: ask.text };
  }
  const at = page.indexOf(ask.old);
  if (at === -1 || page.indexOf(ask.old, at + 1) !== -1) return null;
  const from = page.lastIndexOf("\n", at - 1) + 1;
  const next = page.indexOf("\n", at + ask.old.length);
  const to = next === -1 ? page.length : next;
  const before = page.slice(from, to);
  const after = `${page.slice(from, at)}${ask.text}${page.slice(at + ask.old.length, to)}`;
  // A task or bullet without words is not left behind.
  if (after.replace(MARKER, "").trim() !== "") return { text: page.slice(0, from) + after + page.slice(to), before, after };
  return { text: next === -1 ? page.slice(0, Math.max(0, from - 1)) : page.slice(0, from) + page.slice(to + 1), before, after: "" };
}

// Invisible characters go, so what the user reads before approving is all there is. One-line text loses its line breaks.
function clean(value: unknown, at: string, max: number, lines = false): string {
  if (typeof value !== "string") throw new ParseError(`${at}: expected text`);
  const text = value.replace(/\r\n?/g, "\n").replace(lines ? /[^\P{C}\n\t\u200d]/gu : /\p{C}+/gu, lines ? "" : " ");
  if (text.length > max) throw new ParseError(`${at}: at most ${max} characters`);
  return lines ? text.replace(/^\n+|\s+$/g, "") : text.trim();
}

function parseAsk(data: Json): Ask {
  const action = ACTIONS.find((a) => a === data["action"]);
  if (action === undefined) throw new ParseError(`action: use ${ACTIONS.join(", ")}`);
  const field = (name: string, max: number, lines = false): string => clean(data[name] ?? "", name, max, lines);
  const text = action === "remove" ? "" : field("text", MAX.text, true);
  const old = action === "add" ? "" : field("old", MAX.text, true);
  if (action !== "remove" && text === "") throw new ParseError("say what to write");
  if (action !== "add" && old === "") throw new ParseError("say which text on the page");
  // One plain line is a ticket.
  const ticket = action === "add" && !text.includes("\n") && !/^\s*(?:[-*] |#{1,3} |\d+\. )/.test(text);
  return { action, text: ticket ? `- [ ] ${text}` : text, old, under: action === "add" ? field("under", MAX.line).replace(/^#+\s+/, "") : "", from: field("from", MAX.from) || "Another session", why: field("why", MAX.why) };
}
