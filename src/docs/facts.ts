// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { TextIndex } from "../evidence/text-index.ts";
import { join, walk } from "../fsx.ts";
import { fence } from "../untrusted.ts";

// What the writer is told: the project's own files, chosen by the harness, so that a model that cannot look things up writes from facts too.

const TEXT = /\.(?:[cm]?[jt]sx?|json|md|mdx|astro|vue|svelte|css|scss|html|ya?ml|toml|py|rb|php|go|rs|java|kt|cs|sh|ps1|sql|txt)$|(?:^|\/)(?:Dockerfile|Makefile|Gemfile|LICENSE)$/i;
const DULL = /(?:^|\/)(?:node_modules|dist|build|\.git|\.astro|vendor|coverage)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|[^/]*\.min\.\w+)$/;
const FIRST = [/^readme/i, /^package\.json$/, /^(?:pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|composer\.json)$/, /(?:^|\/)(?:index|main|app|server|cli)\.\w+$/i, /(?:^|\/)pages\//, /config/i];
const [MAX_FILE, MAX_FILES] = [200_000, 3000];
export const PICTURES = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i;

export class Facts {
  /** every file of the project a reader could name */
  readonly files: readonly string[];
  readonly pictures: readonly string[];
  readonly #dir: string | null;
  readonly #talk: string;
  readonly #texts = new Map<string, string>();
  #index: TextIndex<{ path: string; text: string }> | null = null;

  /** @param dir a copy of the project without secrets, or null when there is none. @param talk what was said in the chat */
  constructor(dir: string | null, talk: string) {
    [this.#dir, this.#talk] = [dir, talk];
    const all = dir === null ? [] : walk(dir, (folder) => DULL.test(`${folder}/`)).filter((f) => !DULL.test(f)).slice(0, MAX_FILES);
    this.files = all;
    this.pictures = all.filter((f) => PICTURES.test(f)).slice(0, 40);
  }

  read(file: string): string {
    let text = this.#texts.get(file);
    if (text === undefined) {
      const path = join(this.#dir ?? "", file);
      text = this.#dir !== null && this.files.includes(file) && TEXT.test(file) && fs.statSync(path).size <= MAX_FILE ? fs.readFileSync(path, "utf8") : "";
      this.#texts.set(file, text);
    }
    return text;
  }

  bytes(file: string): Uint8Array { return fs.readFileSync(join(this.#dir ?? "", file)); }

  /** What the project is, in as many characters as there is room for. */
  overview(room: number): string {
    const out: string[] = [];
    let left = room;
    const add = (title: string, text: string, most: number): void => {
      const piece = text.trim().slice(0, Math.max(0, Math.min(most, left)));
      if (piece.length < 20) return;
      out.push(`${title}\n${fence(piece)}`);
      left -= piece.length + title.length;
    };
    const important = FIRST.flatMap((re) => this.files.filter((f) => re.test(f) && TEXT.test(f)));
    if (this.files.length > 0) add("All files:", this.files.slice(0, 400).join("\n"), Math.floor(room / 4));
    for (const f of [...new Set(important)].slice(0, 12)) add(`${f}:`, this.read(f), Math.floor(room / 4));
    if (this.#talk !== "") add("What was said in the chat:", this.#talk, Math.floor(room / 4));
    return out.join("\n\n");
  }

  /** @returns the real files for the names a model gave, or the ones that fit the words best */
  filesFor(names: readonly string[], words: string): string[] {
    const found = names.flatMap((n) => {
      const name = n.replace(/^(?:\.?\/)+/, "").replaceAll("`", "").trim().toLowerCase();
      return name === "" ? [] : this.files.filter((f) => f.toLowerCase() === name || f.toLowerCase().endsWith(`/${name}`)).slice(0, 1);
    }).filter((f) => TEXT.test(f));
    if (found.length > 0) return [...new Set(found)].slice(0, 8);
    this.#index ??= new TextIndex(this.files.filter((f) => TEXT.test(f)).slice(0, 600).map((path) => ({ path, text: `${path.replace(/[/._-]+/g, " ")}\n${this.read(path).slice(0, 20_000)}` })));
    return this.#index.search(words, 4).map((hit) => hit.doc.path);
  }

  /** The files one page is about. */
  about(files: readonly string[], room: number): string {
    if (files.length === 0) return this.overview(room);
    const each = Math.floor(room / files.length);
    return files.map((f) => {
      const text = this.read(f);
      return `${f}${text.length > each ? " (its beginning)" : ""}:\n${fence(text.slice(0, each))}`;
    }).join("\n\n");
  }
}
