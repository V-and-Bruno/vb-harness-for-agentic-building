// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { type Env, envLookup } from "../exec.ts";
import { absolute, basename, dirname, isDir, isFile, join, realpath } from "../fsx.ts";
import { isSecretName } from "./attachments.ts";

// Finds the files of this computer that the user's own words name ("the report in ~/Downloads called spring-prices"), so
// the page can offer to attach them. It only looks: a file is opened when the user clicks its name, and never because a
// model asked. A file with keys or passwords, or in a hidden folder, is not offered at all.

const PLACES: Record<string, readonly string[]> = {
  downloads: ["Downloads"], desktop: ["Desktop", "OneDrive/Desktop"], documents: ["Documents", "OneDrive/Documents"], pictures: ["Pictures", "OneDrive/Pictures"],
};
const READABLE = /\.(?:pdf|docx|pptx|xlsx|csv|txt|md|html?|json|xml|log|svg|png|jpe?g|webp|gif)$/i;
const [MAX_FOUND, MAX_KEPT, MAX_LISTED, MAX_WORDS] = [3, 60, 5000, 4000];
const MAX_BYTES = 30 * 1024 * 1024;
const MIN_NAME = 4;

/** A file the user may attach. id stands for its path, which the page never sends back. */
export interface NamedFile { id: string; name: string; folder: string; size: number }

export class NamedFiles {
  readonly #home: string | null;
  readonly #found = new Map<string, string>();

  constructor(env: Env) {
    const home = envLookup(env, "USERPROFILE") ?? envLookup(env, "HOME");
    this.#home = home === undefined || home === "" ? null : absolute(home);
  }

  /** @param text what the user wrote. @returns the files it names, the likeliest first */
  find(text: string): NamedFile[] {
    const words = text.slice(0, MAX_WORDS);
    const paths = pathsIn(words).flatMap((p) => this.#absolute(p));
    const folders = paths.filter(isDir);
    const hits = paths.filter((p) => isFile(p) && this.#mayOffer(p));
    const names = namesIn(words);
    const said = Object.keys(PLACES).filter((p) => new RegExp(`\\b${p}\\b`, "i").test(words));
    // A name with its ending ("prices.xlsx") is looked for in the usual places, also when none was said.
    const places = said.length > 0 || paths.length > 0 ? said : names.some((n) => READABLE.test(n)) ? Object.keys(PLACES) : [];
    if (this.#home !== null) for (const place of places) folders.push(...(PLACES[place] ?? []).map((p) => join(this.#home!, p)).filter(isDir));
    for (const dir of new Set(folders)) hits.push(...this.#named(dir, names));
    return [...new Set(hits)].slice(0, MAX_FOUND).map((path) => this.#entry(path));
  }

  /** Read a file that was found, after the user chose it. @throws ParseError */
  open(id: string): { name: string; bytes: Uint8Array } {
    const path = this.#found.get(id);
    if (path === undefined || !isFile(path) || !this.#mayOffer(path)) throw new ParseError("this file is not there any more");
    if (fs.statSync(path).size > MAX_BYTES) throw new ParseError(`${basename(path)} is larger than 30 MB`);
    return { name: basename(path), bytes: fs.readFileSync(path) };
  }

  #named(dir: string, names: readonly string[]): string[] {
    const wanted = names.map(letters).filter((n) => n.length >= MIN_NAME);
    if (wanted.length === 0) return [];
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).slice(0, MAX_LISTED);
    } catch {
      return []; // a folder that may not be listed
    }
    const like = entries.filter((e) => READABLE.test(e) && wanted.some((w) => letters(e).includes(w))).map((e) => join(dir, e)).filter((p) => isFile(p) && this.#mayOffer(p));
    return like.map((p) => ({ p, at: fs.statSync(p).mtimeMs })).sort((a, b) => b.at - a.at).map(({ p }) => p);
  }

  // The path as it is said and as it really is: a link may lead somewhere else.
  #mayOffer(path: string): boolean {
    return READABLE.test(path) && [path, realpath(path)].every((p) => !isSecretName(basename(p)) && !p.split("/").some((part) => part.startsWith(".")));
  }

  #entry(path: string): NamedFile {
    const id = [...this.#found].find(([, p]) => p === path)?.[0] ?? randomBytes(8).toString("hex");
    this.#found.set(id, path);
    if (this.#found.size > MAX_KEPT) this.#found.delete([...this.#found.keys()][0]!);
    return { id, name: basename(path), folder: basename(dirname(path)), size: fs.statSync(path).size };
  }

  // Never a network path: looking at one would send the user's sign-in to that computer.
  #absolute(path: string): string[] {
    if (/^[\\/]{2}/.test(path)) return [];
    if (!/^~(?:[\\/]|$)/.test(path)) return [absolute(path)];
    return this.#home === null ? [] : [join(this.#home, path.slice(2))];
  }
}

const letters = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const QUOTED = /["“`]([^"”`\n]{3,200})["”`]|(?<![\p{L}\p{N}])'([^'\n]{3,200})'/gu;
const PATH_START = /^(?:~[\\/]|[A-Za-z]:[\\/]|\/(?:home|Users|mnt|media|Volumes|tmp)\/)/;
const isPath = (s: string): boolean => PATH_START.test(s);

function pathsIn(text: string): string[] {
  const quoted = [...text.matchAll(QUOTED)].map((m) => (m[1] ?? m[2] ?? "").trim()).filter(isPath);
  const plain = [...text.replace(QUOTED, " ").matchAll(/(?<![\w:/\\.])(?:~|[A-Za-z]:|\/(?=(?:home|Users|mnt|media|Volumes|tmp)\/))[^\s"'<>|*?]*/g)].map((m) => m[0].replace(/[.,;:!)\]]+$/, "")).filter((p) => isPath(p) || p === "~");
  return [...quoted, ...plain].slice(0, 10);
}

/** Words that look like a file's name: with a dash, a dot, an underscore or a number in them, in quotes, or after "called". */
function namesIn(text: string): string[] {
  const quoted = [...text.matchAll(QUOTED)].map((m) => (m[1] ?? m[2] ?? "").trim()).filter((q) => !isPath(q));
  const rest = text.replace(QUOTED, " ").replace(/\bhttps?:\/\/\S+/g, " ");
  const words = rest.split(/\s+/).filter((w) => !isPath(w)).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
  const told = words.filter((_, i) => /^(?:called|named)$/i.test(words[i - 1] ?? ""));
  return [...new Set([...quoted, ...told, ...words.filter((w) => /[\p{L}\p{N}][-_.][\p{L}\p{N}]/u.test(w) || (/\p{L}/u.test(w) && /\d/.test(w)))])].slice(0, 20);
}
