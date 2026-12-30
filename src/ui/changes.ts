// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { dirname, join } from "../fsx.ts";
import { notInSources } from "./folder-bench.ts";
import { type OpenFolders, withoutKeys } from "./folders.ts";

// What Agent would like to change, as a list. Nothing here writes: each wish is checked and noted, the user sees the list, and only
// carrier.ts carries it out (I16). A file is on the list once.

/** Careful: a yes for each file. Balanced: one yes, and one more for each file that is taken away or changed inside. Quick: the page says yes at once. */
export const CARES = ["careful", "balanced", "quick"] as const;
export type Care = (typeof CARES)[number];
export type StepKind = "make" | "change" | "move" | "bin";
/** What a file was when the list was made. */
export interface Print { size: number; time: number; hash: string | null }
export interface Step {
  n: number; kind: StepKind;
  /** the paths as the user reads them, and their real places */
  from: string | null; fromReal: string | null; to: string | null; toReal: string | null;
  print: Print | null;
  /** the hash of the new text */
  next: string | null;
  /** numbers and quotes in the new text that are in nothing the model was shown */
  unfound: string[];
  state: "todo" | "doing" | "done" | "failed" | "undone" | "left";
  why: string | null;
  /** folders that were made for it */
  dirs: string[];
}
export interface Wish { step: Step; text: string | null }

export const MOST: Record<Care, number> = { careful: 50, balanced: 200, quick: 200 };
const [MAX_TEXT, MAX_CHANGED, HASHED, MAX_BINNED] = [400_000, 2 * 1024 * 1024, 32 * 1024 * 1024, 2 * 1024 ** 3];
/** Plain text that no program runs. */
const WRITES = /\.(?:txt|md|csv|tsv|json|xml|ya?ml|ics|srt|vtt|tex)$/i;
const TABLE = /\.(?:csv|tsv)$/i;
/** A cell that makes a table program fetch or start something. */
const LIVE_CELL = /(?:^|[,;\t"\n])\s*[=+@-][^,;\t\n]*(?:\||!|webservice|hyperlink|import\w+|image|call|register|exec|rtd|dde|filterxml)/i;

export const hashOf = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/** @returns what a file is now. Very large ones are told apart by size and time alone. */
export async function printOf(real: string): Promise<Print> {
  const stat = await fs.promises.stat(real);
  if (stat.size > HASHED) return { size: stat.size, time: Math.floor(stat.mtimeMs / 1000), hash: null };
  return { size: stat.size, time: Math.floor(stat.mtimeMs / 1000), hash: hashOf(await fs.promises.readFile(real)) };
}
/** The same file: by what is in it, or by size and time when it is very large. */
export const isSame = (a: Print, b: Print): boolean => a.size === b.size && (a.hash === null || b.hash === null ? Math.abs(a.time - b.time) <= 2 : a.hash === b.hash);

/** A code project has better ways to change it, and is never changed here (I11). */
export function inProject(real: string): boolean {
  for (let at = real; ; at = dirname(at)) {
    if (fs.existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

const key = (path: string): string => path.normalize().toLowerCase();
const ending = (path: string): string => /\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? "";

export class Draft {
  readonly #folders: OpenFolders;
  readonly #care: Care;
  readonly #wishes = new Map<string, Wish>();
  #n = 0;

  constructor(folders: OpenFolders, care: Care) {
    [this.#folders, this.#care] = [folders, care];
  }

  get wishes(): Wish[] { return [...this.#wishes.values()]; }

  /** A new text file. @param sources all the model was shown. @throws ParseError */
  make(path: string, text: string, sources: string): string {
    const at = this.#free(path, null);
    this.#mayWrite(at.path);
    const body = text.replaceAll("\r\n", "\n").replace(/^\n/, "").replace(/\s*$/, "\n");
    this.#textIsGood(at.path, body, body);
    return this.#note({ kind: "make", from: null, fromReal: null, to: at.path, toReal: at.real, print: null, next: hashOf(body), unfound: notInSources(cells(at.path, body), sources) }, body);
  }

  /** Another text in one place of a file. More changes to the same file add up. @throws ParseError */
  async change(path: string, find: string, replace: string, sources: string): Promise<string> {
    if (find === "") throw new ParseError("say which text to replace, copied exactly from the file");
    if (`${find}${replace}`.includes("[hidden]")) throw new ParseError("[hidden] stands for a password or key: leave those lines alone");
    const made = this.wishes.find((w) => w.step.kind === "make" && key(w.step.to!) === key(path.replaceAll("\\", "/")));
    if (made !== undefined) {
      const body = swap(made.text!, find, replace);
      return this.make(made.step.to!, body, sources);
    }
    const at = this.#folders.look(path);
    if (at.isFolder) throw new ParseError(`${at.path} is a folder`);
    this.#mayTouch(at.path, at.real);
    this.#mayWrite(at.path);
    const before = this.#wishes.get(key(at.path));
    if (before !== undefined && before.step.kind !== "change") throw new ParseError(`${at.path} is on the list already, to be moved: do one now, and the other after it`);
    if (at.size > MAX_CHANGED) throw new ParseError(`${at.path} is too large to change here`);
    const bytes = fs.readFileSync(at.real);
    const old = bytes.toString("utf8");
    if (!Buffer.from(old, "utf8").equals(bytes) || old.includes("\0")) throw new ParseError(`${at.path} is not plain text in UTF-8, so changing it could damage it`);
    const print = await printOf(at.real);
    if (before !== undefined && !isSame(before.step.print!, print)) throw new ParseError(`${at.path} was changed by somebody else meanwhile: read it again`);
    const lines = old.includes("\r\n") ? (s: string) => s.replace(/\r?\n/g, "\r\n") : (s: string) => s.replaceAll("\r\n", "\n");
    const body = swap(before?.text ?? old, lines(find), lines(replace));
    if (body === old) throw new ParseError("that changes nothing");
    this.#textIsGood(at.path, body, replace);
    return this.#note({ kind: "change", from: at.path, fromReal: at.real, to: null, toReal: null, print, next: hashOf(body), unfound: notInSources(replace, `${sources}\n${old}`) }, body);
  }

  /** Other names or places. @returns what is on the list now, and what could not be */
  move(pairs: readonly { from: string; to: string }[]): Promise<string> {
    return this.#each(pairs, async ({ from, to }) => {
      const at = this.#file(from);
      const target = this.#free(to, at.real);
      if (target.real === at.real) throw new ParseError(`${at.path} has that name already`);
      if (ending(at.path) !== ending(target.path)) throw new ParseError(`${at.path} must keep its ending ${ending(at.path) || "(none)"}`);
      this.#mayTouch(target.path, target.real);
      return this.#note({ kind: "move", from: at.path, fromReal: at.real, to: target.path, toReal: target.real, print: await printOf(at.real), next: null, unfound: [] }, null);
    });
  }

  bin(paths: readonly string[]): Promise<string> {
    return this.#each(paths, async (path) => {
      const at = this.#file(path);
      const print = await printOf(at.real);
      if (this.wishes.reduce((n, w) => n + (w.step.kind === "bin" ? w.step.print!.size : 0), print.size) > MAX_BINNED) throw new ParseError("that is more than 2 GB to keep for undo: take fewer files");
      return this.#note({ kind: "bin", from: at.path, fromReal: at.real, to: null, toReal: null, print, next: null, unfound: [] }, null);
    });
  }

  /** Take files off the list again. */
  leave(paths: readonly string[]): string {
    const gone = paths.filter((p) => {
      const found = [...this.#wishes].find(([, w]) => [w.step.from, w.step.to].some((x) => x !== null && key(x) === key(p.trim().replaceAll("\\", "/"))));
      return found !== undefined && this.#wishes.delete(found[0]);
    });
    if (gone.length === 0) throw new ParseError("none of these is on the list");
    return `Off the list: ${gone.join(", ")}. ${this.#count()}`;
  }

  #count(): string { return `${describe(this.wishes.map((w) => w.step)) || "The list is empty"}. Nothing has happened yet: the user sees the list after your answer and decides.`; }

  async #each<T>(all: readonly T[], one: (item: T) => Promise<string>): Promise<string> {
    if (all.length === 0) throw new ParseError("name at least one file");
    const faults: string[] = [];
    for (const item of all) {
      try {
        await one(item);
      } catch (error) {
        if (!(error instanceof ParseError)) throw error;
        faults.push(error.message);
      }
    }
    if (faults.length === all.length) throw new ParseError(faults.slice(0, 8).join("; "));
    return [`On the list. ${this.#count()}`, ...(faults.length === 0 ? [] : [`Not on it: ${faults.slice(0, 8).join("; ")}${faults.length > 8 ? `; and ${faults.length - 8} more` : ""}`])].join("\n");
  }

  #file(path: string): { path: string; real: string } {
    const at = this.#folders.look(path);
    if (at.isFolder) throw new ParseError(`${at.path} is a folder: name the files in it`);
    this.#mayTouch(at.path, at.real);
    return at;
  }

  /** A name that nothing has. @param own the file that gets it: only its capitals may change */
  #free(path: string, own: string | null): { path: string; real: string } {
    const at = this.#folders.spot(path);
    if (at.taken !== null && at.taken !== own) throw new ParseError(`there is a ${JSON.stringify(at.path)} already`);
    const other = this.wishes.find((w) => w.step.to !== null && key(w.step.to) === key(at.path) && (own === null ? w.step.kind !== "make" : w.step.fromReal !== own));
    if (other !== undefined) throw new ParseError(`two files would be called ${at.path}`);
    this.#mayTouch(at.path, at.real);
    return at;
  }

  #mayTouch(path: string, real: string): void {
    if (inProject(real)) throw new ParseError(`${path} is in a code project: tell the user to use Build for it, which checks code`);
  }

  #mayWrite(path: string): void {
    if (!WRITES.test(path)) throw new ParseError(`only plain text can be written here (${"txt, md, csv, tsv, json, xml, yaml, ics, srt, vtt, tex"}), not ${ending(path) || "a file without an ending"}. For a table use .csv`);
  }

  // The checks that need no other file: it opens, starts nothing, and holds no secret.
  #textIsGood(path: string, body: string, added: string): void {
    if (body.trim() === "") throw new ParseError("the file would be empty");
    if (body.length > MAX_TEXT && added.length > MAX_TEXT) throw new ParseError("that is too much text for one file");
    if (added.includes("\0")) throw new ParseError("that is not plain text");
    if (withoutKeys(added) !== added) throw new ParseError("that looks like a password or key, which is never written");
    if (TABLE.test(path) && LIVE_CELL.test(added)) throw new ParseError("a cell would fetch or start something when the table is opened: write plain values");
    if (/\.json$/i.test(path)) {
      try {
        JSON.parse(body);
      } catch {
        throw new ParseError("the file would not be valid JSON");
      }
    }
  }

  #note(o: Omit<Step, "n" | "state" | "why" | "dirs">, text: string | null): string {
    const id = key((o.from ?? o.to)!);
    if (!this.#wishes.has(id) && this.#wishes.size >= MOST[this.#care]) throw new ParseError(`the list is full with ${MOST[this.#care]} files: do these first`);
    if (o.kind === "move" && this.#wishes.get(id)?.step.kind === "change") throw new ParseError(`${o.from} is on the list already, to be changed: do one now, and the other after it`);
    this.#wishes.set(id, { step: { n: this.#wishes.get(id)?.step.n ?? (this.#n += 1), ...o, state: "todo", why: null, dirs: [] }, text });
    return `On the list. ${this.#count()}`;
  }
}

/** The cells of a table one below the other, so that two numbers next to each other are not read as one. */
const cells = (path: string, text: string): string => (TABLE.test(path) ? text.replaceAll(text.includes(";") ? ";" : /\.tsv$/i.test(path) ? "\t" : ",", "\n") : text);

function swap(text: string, find: string, replace: string): string {
  const at = text.indexOf(find);
  if (at < 0) throw new ParseError("that text is not in the file: copy it exactly, with its spaces and line ends");
  if (text.indexOf(find, at + 1) >= 0) throw new ParseError("that text is there more than once: take more of what is around it");
  return text.slice(0, at) + replace + text.slice(at + find.length);
}

/** "Rename 14, make 1, move 3 to the bin" */
export function describe(steps: readonly Step[]): string {
  const isRename = (s: Step): boolean => s.kind === "move" && dirname(s.from!) === dirname(s.to!);
  const n = (test: (s: Step) => boolean): number => steps.filter(test).length;
  const words = [[n((s) => s.kind === "make"), "make %"], [n((s) => s.kind === "change"), "change %"], [n(isRename), "rename %"], [n((s) => s.kind === "move" && !isRename(s)), "move %"], [n((s) => s.kind === "bin"), "put % in the bin"]] as const;
  const text = words.filter(([count]) => count > 0).map(([count, w], i) => w.replace("%", i > 0 ? String(count) : `${count} file${count === 1 ? "" : "s"}`)).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
