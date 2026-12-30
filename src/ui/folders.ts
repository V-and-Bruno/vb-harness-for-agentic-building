// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { type Env, envLookup } from "../exec.ts";
import { absolute, basename, dirname, isDir, join, realpath } from "../fsx.ts";
import { redact } from "../log.ts";
import { isSecretName } from "./attachments.ts";
import { textOfFile } from "./document.ts";

// The folders the user opened for Agent, for reading only (I16). Everything a model names is looked up here, step by step from
// the opened folder: it must be in the listing, it may not be hidden or a secret, and its real place must be inside.
// Nothing in this file writes. Outside of the opened folders a model can only ask where something is (locate), and ask the user to
// open that place.

export const MAX_FOLDERS = 5;
const [MAX_LISTED, MAX_FOUND, MAX_WALKED, WALK_MS] = [200, 40, 20_000, 4000];
const MAX_LOCATED = 30;
const [MAX_SEARCHED, PIECE] = [512 * 1024, 4096];
const NEVER = /^(?:\.|~\$|\$)|^(?:node_modules|System Volume Information|desktop\.ini|thumbs\.db)$|\.(?:kdbx?|pst|ost|wallet|ppk|jks|ovpn)$|^(?:wallet\.dat|passwords?\b.*|logins?\.(?:json|csv))$/i;
const SEARCHABLE = /\.(?:txt|md|csv|tsv|json|xml|html?|log|ya?ml|ini|rtf|tex|srt|vtt|eml|ics|vcf)$/i;
const SYSTEM = /^(?:[A-Za-z]:\/(?:windows|program files(?: \(x86\))?|programdata|recovery|perflogs)|\/(?:etc|usr|bin|sbin|lib(?:32|64)?|boot|dev|proc|sys|run|root|opt|System|Library|Applications|cores)|\/private\/etc)(?:\/|$)/i;
/** Lines such as "password: …", in the languages of a western keyboard. */
const PASSWORD = /\b((?:pass(?:word|wort|code|phrase)?|passwort|kennwort|contraseñ?a|mot de passe|senha|pin(?: code)?|api[ _-]?key|secret|cvv)\s*[:=]\s*)\S[^\r\n]*/gi;
const PRIVATE_KEY = /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}[^]*?(?:-{5}END [A-Z ]*PRIVATE KEY-{5}|$)/g;

/** @returns text without what looks like a password or a key */
export const withoutKeys = (text: string): string => redact(text.replace(PRIVATE_KEY, "[hidden]")).replace(PASSWORD, "$1[hidden]");

const same = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const isIn = (path: string, folder: string): boolean => same(path, folder) || same(path.slice(0, folder.length + 1), `${folder}/`);
const isHidden = (name: string): boolean => NEVER.test(name) || isSecretName(name);

export interface FolderPlace { env: Env; /** the harness's own folder, which is never read */ own: string }

/** @returns the real path of a folder that Agent may read. @throws ParseError that says why not */
export function openable(path: string, { env, own }: FolderPlace): string {
  const said = path.trim();
  if (/^[\\/]{2}/.test(said)) throw new ParseError("a folder on another computer cannot be opened here");
  if (said === "" || !isDir(absolute(said))) throw new ParseError("there is no such folder");
  const real = realpath(absolute(said)).replace(/(?<=[^:/])\/$/, "");
  if (real.startsWith("//")) throw new ParseError("a folder on another computer cannot be opened here");
  const homes = homesOf(env);
  if (dirname(real) === real || /^[A-Za-z]:\/?$/.test(real)) throw new ParseError("a whole drive is too much: choose a folder in it");
  if (homes.some((h) => isIn(h, real))) throw new ParseError("this holds everything you have: choose a folder in it, such as Documents");
  if (SYSTEM.test(real)) throw new ParseError("this folder belongs to the system or to programs");
  if (homes.some((h) => isIn(real, `${h}/AppData`) || isIn(real, `${h}/Library`))) throw new ParseError("this folder belongs to programs, which keep passwords there");
  if (isIn(real, realpath(own))) throw new ParseError("this folder belongs to VB Harness");
  const home = homes.find((h) => isIn(real, h));
  if ((home === undefined ? real : real.slice(home.length)).split("/").some((part) => part !== "" && isHidden(part))) throw new ParseError("this is a hidden folder, or one with keys");
  return real;
}

const homesOf = (env: Env): string[] => [envLookup(env, "USERPROFILE"), envLookup(env, "HOME")].flatMap((h) => (h !== undefined && h !== "" && isDir(absolute(h)) ? [realpath(absolute(h))] : []));

/**
 * Where something is among the user's own files, by the words of its name. Only names are looked at: nothing is opened, and what is
 * hidden, a secret or a program's own is not there.
 * @returns places such as "~/Documents/Invoices/march.pdf"
 */
export function locate(words: string, { env, own }: FolderPlace): string {
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  if (wanted.length === 0) throw new ParseError("say which words the name has");
  const [home] = homesOf(env);
  if (home === undefined) throw new ParseError("the user's own folder was not found");
  const until = performance.now() + WALK_MS;
  const found: string[] = [];
  const queue = [""];
  let [walked, isWhole] = [0, true];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(join(home, at), { withFileTypes: true });
    } catch { /* may not be opened, or is gone */ }
    for (const e of entries) {
      const path = at === "" ? e.name : `${at}/${e.name}`;
      if (e.isSymbolicLink() || isHidden(e.name) || (!e.isDirectory() && !e.isFile()) || /[\p{Cc}]/u.test(e.name)) continue;
      if (e.isDirectory() && ((at === "" && /^(?:AppData|Library)$/i.test(e.name)) || isIn(join(home, path), realpath(own)))) continue;
      walked += 1;
      if (wanted.every((w) => path.toLowerCase().includes(w)) && wanted.some((w) => e.name.toLowerCase().includes(w))) found.push(`~/${path}${e.isDirectory() ? "/" : ""}`);
      if (e.isDirectory()) queue.push(path);
    }
    if (found.length >= MAX_LOCATED || walked > 5 * MAX_WALKED || performance.now() > until) {
      isWhole = queue.length === 0;
      break;
    }
  }
  return [found.slice(0, MAX_LOCATED).join("\n") || "Nothing with that name was found.", !isWhole && "(Not every place was looked at: use more words.)"].filter(Boolean).join("\n");
}

/** @returns the folder that must be opened to see a place that locate gave: itself, or the one a file is in. @throws ParseError */
export function folderToOpen(path: string, place: FolderPlace): string {
  const [home] = homesOf(place.env);
  const said = path.trim().replaceAll("\\", "/").replace(/\/$/, "");
  const full = said.startsWith("~/") && home !== undefined ? join(home, said.slice(2)) : said;
  if (!/^(?:[A-Za-z]:)?\//.test(full)) throw new ParseError("write the whole place, as locate_files gave it");
  if (!fs.existsSync(full)) throw new ParseError("there is nothing at that place");
  return openable(isDir(full) ? full : dirname(full), place);
}

/** A name that every system takes, and that no program treats in a way of its own. */
const FINE_NAME = /^(?!(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$))[^<>:"|?*\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]{1,180}(?<![. ])$/iu;

export interface Entry { name: string; path: string; real: string; isFolder: boolean; size: number; changed: Date }

export class OpenFolders {
  readonly #roots: { label: string; real: string }[] = [];
  readonly #own: string;
  readonly #texts = new Map<string, string>();

  /** @param paths what openable gave. A folder that is gone or not allowed any more is left out. */
  constructor(paths: readonly string[], place: FolderPlace) {
    this.#own = realpath(place.own);
    for (const path of paths.slice(0, MAX_FOLDERS)) {
      let real: string;
      try {
        real = openable(path, place);
      } catch (error) {
        if (error instanceof ParseError) continue;
        throw error;
      }
      this.open(real);
    }
  }

  /** @param real what openable gave, after the user's yes. @returns the name it has from now on */
  open(real: string): string {
    const known = this.#roots.find((r) => same(r.real, real));
    if (known !== undefined) return known.label;
    const name = basename(real);
    let label = name;
    for (let n = 2; this.#roots.some((r) => same(r.label, label)); n += 1) label = `${name} ${n}`;
    this.#roots.push({ label, real });
    return label;
  }

  /** @returns whether a place is in one of them already */
  holds(real: string): boolean { return this.#roots.some((r) => isIn(real, r.real)); }

  get isFull(): boolean { return this.#roots.length >= MAX_FOLDERS; }

  get places(): string[] { return this.#roots.map((r) => r.real); }

  get labels(): string[] { return this.#roots.map((r) => r.label); }

  /** @returns what is in a folder, one line each. @throws ParseError */
  list(path: string): string {
    if (path.replace(/[\\/.\s]/g, "") === "") return this.#roots.length === 1 ? this.list(this.#roots[0]!.label) : this.labels.map((l) => `${l}/`).join("\n");
    const at = this.#find(path);
    if (!at.isFolder) throw new ParseError(`${at.path} is a file: read it`);
    const all = this.#entries(at).sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const lines = all.slice(0, MAX_LISTED).map((e) => line(e));
    if (all.length > MAX_LISTED) lines.push(`(${all.length - MAX_LISTED} more: find them by a word of their name)`);
    return `${at.path}/ holds ${all.filter((e) => e.isFolder).length} folders and ${all.filter((e) => !e.isFolder).length} files:\n${lines.join("\n") || "(nothing)"}`;
  }

  /** @returns the real place of an open folder, or of one in it; the first one when none is named. @throws ParseError */
  place(path: string): string {
    const at = path.trim() === "" ? this.#root(this.#roots[0]!) : this.#find(path);
    if (!at.isFolder) throw new ParseError(`${at.path} is a file: name a folder`);
    return at.real;
  }

  /** @returns a folder and the names of the files that may be seen in it, for a command that looks at them. @throws ParseError */
  files(path: string): { path: string; cwd: string; files: string[] } {
    const at = path.trim() === "" && this.#roots.length === 1 ? this.#root(this.#roots[0]!) : this.#find(path);
    if (!at.isFolder) throw new ParseError(`${at.path} is a file: name a folder`);
    const files: string[] = [];
    const until = performance.now() + WALK_MS;
    const queue = [at];
    for (let now = queue.shift(); now !== undefined && files.length < MAX_WALKED && performance.now() < until; now = queue.shift()) {
      for (const e of this.#entries(now)) {
        if (e.isFolder) queue.push(e);
        else if (!/[\r\n]/.test(e.path)) files.push(e.path.slice(at.path.length + 1));
      }
    }
    return { path: at.path, cwd: at.real, files };
  }

  /** @returns a file or folder that may be seen. @throws ParseError */
  look(path: string): Entry { return this.#find(path); }

  /** @returns where a file with this name would be, and the real place of what is there now, if anything. @throws ParseError */
  spot(path: string): { path: string; real: string; taken: string | null } {
    const { root, rest } = this.#split(path);
    let at = root;
    if (rest.length === 0) throw new ParseError("give the file a name");
    for (const [i, part] of rest.entries()) {
      const next = at.isFolder ? this.#named(at, part) : undefined;
      if (next !== undefined) {
        at = next;
        if (i === rest.length - 1) return { path: `${at.path.slice(0, at.path.lastIndexOf("/"))}/${part}`, real: join(dirname(at.real), part), taken: at.real };
        continue;
      }
      if (!at.isFolder) throw new ParseError(`${at.path} is a file, not a folder`);
      for (const name of rest.slice(i)) if (!FINE_NAME.test(name) || isHidden(name)) throw new ParseError(`${JSON.stringify(name.slice(0, 100))} cannot be used as a name`);
      if (fs.lstatSync(join(at.real, part), { throwIfNoEntry: false }) !== undefined) throw new ParseError(`something that may not be seen is called ${JSON.stringify(part)} already`);
      const more = rest.slice(i).join("/");
      return { path: `${at.path}/${more}`, real: join(at.real, more), taken: null };
    }
    throw new ParseError("give the file a name");
  }

  /** @returns files with these words in their name, and lines of plain text files that hold them */
  find(words: string): string {
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    if (wanted.length === 0) throw new ParseError("say which words to find");
    const [names, lines]: [string[], string[]] = [[], []];
    const until = performance.now() + WALK_MS;
    let walked = 0;
    let isWhole = true;
    const queue = this.#roots.map((r) => this.#root(r));
    for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
      for (const e of this.#entries(at)) {
        walked += 1;
        if (e.isFolder) queue.push(e);
        if (wanted.every((w) => e.path.toLowerCase().includes(w)) && wanted.some((w) => e.name.toLowerCase().includes(w))) names.push(line(e, true));
        else if (!e.isFolder && SEARCHABLE.test(e.name) && e.size <= MAX_SEARCHED && lines.length < MAX_FOUND) lines.push(...inside(e, words.trim().toLowerCase()));
      }
      if (walked > MAX_WALKED || performance.now() > until) {
        isWhole = queue.length === 0;
        break;
      }
    }
    const found = [...names.slice(0, MAX_FOUND), ...lines].slice(0, MAX_FOUND);
    return [found.length === 0 ? "Nothing was found." : found.join("\n"), names.length > MAX_FOUND && `(${names.length - MAX_FOUND} more names: use more words)`,
      !isWhole && "(There are too many files to look at all of them: name a folder instead.)", "(Words inside PDF and Office files are not searched: read those.)"].filter(Boolean).join("\n");
  }

  /**
   * @param part which part of a long file, from 1
   * @param room the characters of one part
   * @throws ParseError
   */
  async read(path: string, part: number, room: number): Promise<{ path: string; text: string; shown: string }> {
    const at = this.#find(path);
    if (at.isFolder) throw new ParseError(`${at.path} is a folder: list it`);
    let text = this.#texts.get(at.real);
    if (text === undefined) {
      text = withoutKeys(await textOfFile(at.real, at.name));
      this.#texts.set(at.real, text);
    }
    const parts = Math.max(1, Math.ceil(text.length / room));
    if (part > parts) throw new ParseError(`${at.path} has only ${parts} ${parts === 1 ? "part" : "parts"}`);
    const piece = text.slice((part - 1) * room, part * room);
    return { path: at.path, text: piece, shown: `${at.path}${parts > 1 ? ` (part ${part} of ${parts})` : ""}:\n${piece}` };
  }

  #root({ label, real }: { label: string; real: string }): Entry {
    return { name: label, path: label, real, isFolder: true, size: 0, changed: new Date(0) };
  }

  // Every step must be in the listing of the folder before it: so "..", other spellings of a name (short names, streams, dots at
  // its end) and hidden files are simply not there.
  #find(path: string): Entry {
    const { root, rest } = this.#split(path);
    let at = root;
    for (const part of rest) {
      const next = at.isFolder ? this.#named(at, part) : undefined;
      if (next === undefined) throw new ParseError(`there is no ${JSON.stringify(part.slice(0, 100))} in ${at.path}, or it may not be read`);
      at = next;
    }
    return at;
  }

  #named(at: Entry, part: string): Entry | undefined {
    const wanted = part.normalize().toLowerCase();
    const all = this.#entries(at, (name) => name.normalize().toLowerCase() === wanted);
    return all.find((e) => e.name === part) ?? all[0];
  }

  #split(path: string): { root: Entry; rest: string[] } {
    const parts = path.trim().replaceAll("\\", "/").split("/").filter((p) => p !== "" && p !== ".");
    const wanted = parts[0] ?? "";
    // A model may write other capitals, as with the names further down. The folder is still one the user opened.
    const first = this.#roots.find((r) => r.label === wanted) ?? this.#roots.find((r) => r.label.toLowerCase() === wanted.toLowerCase());
    const root = first ?? (this.#roots.length === 1 ? this.#roots[0] : undefined);
    if (root === undefined) throw new ParseError(`begin with one of the open folders: ${this.labels.join(", ")}`);
    return { root: this.#root(root), rest: first === undefined ? parts : parts.slice(1) };
  }

  /** @param only the names to look at, when not all are needed */
  #entries(at: Entry, only: (name: string) => boolean = () => true): Entry[] {
    const root = this.#roots.find((r) => r.label === at.path.split("/")[0])!;
    let names: string[];
    try {
      names = fs.readdirSync(at.real);
    } catch {
      return []; // may not be opened, or is gone
    }
    return names.flatMap((name): Entry[] => {
      if (!only(name) || isHidden(name)) return [];
      try {
        const real = realpath(join(at.real, name));
        const stat = fs.statSync(real);
        // A link is as good as what it leads to: inside, and neither hidden nor a secret there.
        if (!isIn(real, root.real) || isIn(real, this.#own) || real.slice(root.real.length + 1).split("/").some(isHidden)) return [];
        // A link back up would never end.
        if (stat.isDirectory() && isIn(at.real, real)) return [];
        return stat.isDirectory() || stat.isFile() ? [{ name, path: `${at.path}/${name}`, real, isFolder: stat.isDirectory(), size: stat.size, changed: stat.mtime }] : [];
      } catch {
        return []; // a link to nothing, or a file of somebody else
      }
    });
  }
}

const sizeOf = (n: number): string => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const line = (e: Entry, isWhole = false): string => {
  const name = isWhole === true ? e.path : e.name;
  return e.isFolder ? `${name}/` : `${name}  (${sizeOf(e.size)}, ${e.changed.toLocaleDateString("sv-SE")})`;
};

function inside(e: Entry, words: string): string[] {
  const bytes = fs.readFileSync(e.real);
  if (bytes.subarray(0, PIECE).includes(0)) return [];
  return withoutKeys(bytes.toString("utf8")).split("\n").flatMap((l, i) => (l.toLowerCase().includes(words) ? [`${e.path}, line ${i + 1}: ${l.trim().slice(0, 200)}`] : [])).slice(0, 5);
}
