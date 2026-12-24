// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { basename, dirname, isFile, join, readTextOrNull, realpath, writeAtomic, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { clip } from "../text.ts";
import { contentSkipReason, skipReason } from "./filters.ts";
import { isProtected } from "./paths.ts";
import { PARSER_FILE, type SourceFacts, langOf, parseSource } from "./source-parse.ts";

/** One file of the context map (DESIGN.md 5.2). */
export interface FileEntry {
  path: string;
  bytes: number;
  lang: string;
  hash: string;
  /** resolved repository paths */
  imports: readonly string[];
  exports: readonly string[];
  declarations: readonly string[];
  props: string | null;
  staticPaths: boolean;
  collections: readonly string[];
  /** the URL path of a page, or null */
  route: string | null;
}

export interface MapOptions {
  /** holds map/<sha256>.json; null disables the cache */
  cacheDir?: string | null;
  /** protectedPaths patterns */
  protectedPaths?: readonly string[];
}

interface Scanned { bytes: number; hash: string; facts: SourceFacts }
interface Stamp { mtimeMs: number; size: number; skip: string | null; scanned: Scanned | null }

const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".astro", ".md", ".mdx", ".json", ".css", ".scss",
  ".svelte", ".vue", ".rb", ".py", ".html"];
const DEFAULT_ALIASES: readonly (readonly [string, string])[] = [["~/", "src/"], ["@/", "src/"]];
const MAX_BYTES = 1_000_000;
const PAGES_DIRS = ["src/pages/", "pages/"];
const NEXT_APP_PAGE = /^(?:src\/)?app\/(?:(.+)\/)?page\.(?:tsx?|jsx?|mdx)$/;
const SVELTE_PAGE = /^src\/routes\/(?:(.+)\/)?\+page\.svelte$/;
const ROUTE_EXTS = [".astro", ".md", ".mdx", ".ts", ".tsx", ".js", ".jsx", ".html"];
const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
/** Changes with parseSource, so an older cache is not reused. */
const PARSER_VERSION = sha(fs.readFileSync(PARSER_FILE)).slice(0, 12);

/**
 * The context map: every source file's imports, exports and surface, the import graph and its reverse. Incremental:
 * parse results are cached in <cacheDir>/map/ by content hash, so a rescan parses only changed files. Protected and
 * filtered files are never in the map.
 */
export class RepoMap {
  readonly root: string;
  entries = new Map<string, FileEntry>();
  /** path -> why the file is left out */
  skipped = new Map<string, string>();
  readonly #cacheDir: string | null;
  readonly #protected: readonly string[];
  #stamps = new Map<string, Stamp>();
  #reverse = new Map<string, string[]>();
  #aliases: (readonly [string, string])[] = [];
  #baseUrl: string | null = null;
  readonly #failedSummaries = new Set<string>();

  constructor(root: string, options: MapOptions = {}) {
    this.root = realpath(root);
    this.#cacheDir = options.cacheDir ? join(options.cacheDir, "map") : null;
    this.#protected = options.protectedPaths ?? [];
    this.scan();
  }

  /** Read the tree again; files with the same time and size are not read, and unchanged content is not parsed. */
  scan(): this {
    this.skipped = new Map();
    this.#loadAliases();
    const scanned = new Map<string, Scanned>();
    const stamps = new Map<string, Stamp>();
    for (const rel of this.#files()) {
      const stat = fs.statSync(join(this.root, rel), { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (stat.size > MAX_BYTES) {
        this.skipped.set(rel, "too large");
        continue;
      }
      let stamp = this.#stamps.get(rel);
      if (stamp?.mtimeMs !== stat.mtimeMs || stamp.size !== stat.size) {
        const data = fs.readFileSync(join(this.root, rel));
        const content = data.toString("utf8");
        const skip = contentSkipReason(rel, content);
        const hash = sha(data);
        stamp = { mtimeMs: stat.mtimeMs, size: stat.size, skip, scanned: skip ? null : { bytes: data.length, hash, facts: this.#facts(rel, content, hash) } };
      }
      stamps.set(rel, stamp);
      if (stamp.scanned) scanned.set(rel, stamp.scanned);
      else this.skipped.set(rel, stamp.skip ?? "");
    }
    this.#stamps = stamps;
    this.entries = new Map([...scanned].map(([rel, { bytes, hash, facts }]) => {
      const imports = facts.imports.flatMap((spec) => this.#resolve(rel, spec, scanned) ?? []);
      return [rel, { path: rel, bytes, hash, lang: langOf(rel), imports: [...new Set(imports)], exports: facts.exports, declarations: facts.declarations,
        props: facts.props, staticPaths: facts.staticPaths, collections: facts.collections, route: routeOf(rel) }];
    }));
    this.#reverse = new Map();
    for (const e of [...this.entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      for (const i of e.imports) this.#reverse.set(i, [...(this.#reverse.get(i) ?? []), e.path]);
    }
    return this;
  }

  get(file: string): FileEntry | undefined { return this.entries.get(file); }

  /** @returns repository paths in the map, sorted */
  get paths(): string[] { return [...this.entries.keys()].sort(); }

  /** @returns files that import path */
  importers(file: string): readonly string[] { return this.#reverse.get(file) ?? []; }

  /** @returns files within depth steps in the import graph, either direction, nearest first, without file itself */
  related(file: string, depth = 1): string[] {
    const seen = new Set([file]);
    let frontier = [file];
    for (let d = 0; d < depth; d += 1) {
      frontier = [...new Set(frontier.flatMap((p) => [...(this.entries.get(p)?.imports ?? []), ...this.importers(p)]))].filter((p) => !seen.has(p)).sort();
      frontier.forEach((p) => seen.add(p));
    }
    return [...seen].slice(1);
  }

  /** @returns the surface of a file (what it exports and how) for prompts that use it without its body, or null */
  signature(file: string): string | null {
    const e = this.entries.get(file);
    if (e === undefined) return null;
    return [
      `${e.path} (${e.lang}, ${e.bytes} bytes)`,
      ...(e.route ? [`route: ${e.route}`] : []),
      ...(e.staticPaths ? ["getStaticPaths: yes"] : []),
      ...(e.imports.length > 0 ? [`imports: ${e.imports.join(", ")}`] : []),
      ...(e.exports.length > 0 ? [`exports: ${e.exports.join(", ")}`] : []),
      ...(e.collections.length > 0 ? [`content collections: ${e.collections.join(", ")}`] : []),
      ...(e.props ? [e.props] : []),
      ...e.declarations,
    ].join("\n");
  }

  /** @returns files that export a symbol, sorted */
  findSymbol(name: string): string[] {
    return [...this.entries.values()].filter((e) => e.exports.includes(name)).map((e) => e.path).sort();
  }

  /** @returns content collection name -> the file that defines it */
  collections(): Record<string, string> {
    const pairs = [...this.entries.values()].flatMap((e) => e.collections.map((c) => [c, e.path] as const));
    return Object.fromEntries(pairs.sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /**
   * A one-sentence summary of a file, made on first use and cached by content hash (DESIGN.md 5.2).
   * @param make returns the summary, or null when none could be made; without it only the cache is read
   */
  async summary(file: string, make?: (path: string, content: string) => Promise<string | null>): Promise<string | null> {
    const e = this.entries.get(file);
    if (e === undefined) return null;
    const cache = this.#cacheDir === null ? null : join(this.#cacheDir, `summary-${e.hash}.txt`);
    const known = cache === null ? null : readTextOrNull(cache);
    if (known !== null) return known;
    if (make === undefined || this.#failedSummaries.has(e.hash)) return null;
    const made = await make(file, fs.readFileSync(join(this.root, file), "utf8"));
    const text = clip((made ?? "").split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.endsWith(":")) ?? "", 300);
    if (text === "") {
      this.#failedSummaries.add(e.hash);
      return null;
    }
    if (cache !== null) writeAtomic(cache, text);
    return text;
  }

  *#files(dir = ""): Generator<string> {
    for (const entry of fs.readdirSync(join(this.root, dir), { withFileTypes: true })) {
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (skipReason(`${rel}/`) === null) yield* this.#files(rel);
      } else if (!isProtected(rel, this.#protected) && (entry.isFile() || isFile(join(this.root, rel)))) {
        yield rel;
      }
    }
  }

  #facts(rel: string, content: string, hash: string): SourceFacts {
    if (this.#cacheDir === null) return parseSource(rel, content);
    const file = join(this.#cacheDir, `${sha(`${PARSER_VERSION}\0${langOf(rel)}\0${hash}`)}.json`);
    try {
      const cached: unknown = JSON.parse(readTextOrNull(file) ?? "null");
      if (isObject(cached) && Array.isArray(cached["imports"]) && Array.isArray(cached["exports"])) return cached as unknown as SourceFacts;
    } catch {
      // a damaged cache entry is parsed again
    }
    const facts = parseSource(rel, content);
    writeJson(file, facts);
    return facts;
  }

  // compilerOptions.paths and baseUrl from tsconfig.json, over the usual "~/" and "@/" for src/.
  #loadAliases(): void {
    const aliases = new Map(DEFAULT_ALIASES);
    this.#baseUrl = null;
    const options = compilerOptions(readTextOrNull(join(this.root, "tsconfig.json")));
    const clean = (p: string): string => p.replace(/^\.\//, "");
    const base = typeof options["baseUrl"] === "string" ? clean(options["baseUrl"]).replace(/\/$/, "") : "";
    const prefix = base === "" || base === "." ? "" : `${base}/`;
    if (isObject(options["paths"])) {
      for (const [pattern, targets] of Object.entries(options["paths"])) {
        const first: unknown = Array.isArray(targets) ? targets[0] : undefined;
        const key = pattern.replace(/\*$/, "");
        if (typeof first === "string" && key !== "") aliases.set(key, prefix + clean(first).replace(/\*$/, ""));
      }
    }
    if (prefix !== "") this.#baseUrl = prefix;
    this.#aliases = [...aliases].sort(([a], [b]) => b.length - a.length);
  }

  // A relative or aliased specifier to a mapped path; packages and unknown files give null.
  #resolve(from: string, spec: string, known: ReadonlyMap<string, unknown>): string | null {
    const alias = this.#aliases.find(([a]) => spec.startsWith(a));
    let base: string;
    if (alias !== undefined) base = alias[1] + spec.slice(alias[0].length);
    else if (spec.startsWith(".")) base = `${dirname(from)}/${spec}`;
    else if (this.#baseUrl !== null) base = this.#baseUrl + spec;
    else return null;
    const target = path.posix.normalize(`/${base.split("?")[0]}`).replace(/^\/|\/$/g, "");
    const candidates = [target, ...RESOLVE_EXTS.map((x) => target + x), ...RESOLVE_EXTS.map((x) => `${target}/index${x}`)];
    const js = /^(.*)\.([mc]?)js(x?)$/.exec(target); // "./a.js" in TypeScript source names a.ts
    if (js) candidates.push(`${js[1]}.${js[2]}ts${js[3]}`, `${js[1]}.tsx`);
    return candidates.find((c) => c !== from && known.has(c)) ?? null;
  }
}

function compilerOptions(text: string | null): Json {
  if (text === null) return {};
  const cleaned = text.replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, string?: string) => string ?? "").replace(/,(\s*[}\]])/g, "$1");
  try {
    const value: unknown = JSON.parse(cleaned);
    return isObject(value) && isObject(value["compilerOptions"]) ? value["compilerOptions"] : {};
  } catch {
    return {};
  }
}

function routeOf(rel: string): string | null {
  const prefix = PAGES_DIRS.find((p) => rel.startsWith(p));
  const ext = path.posix.extname(rel);
  if (prefix !== undefined && ROUTE_EXTS.includes(ext)) {
    if (basename(rel).startsWith("_")) return null;
    return `/${rel.slice(prefix.length, -ext.length).replace(/(?:^|\/)index$/, "")}`;
  }
  const m = NEXT_APP_PAGE.exec(rel) ?? SVELTE_PAGE.exec(rel);
  if (m === null) return null;
  return `/${(m[1] ?? "").split("/").filter((s) => !(s.startsWith("(") && s.endsWith(")"))).join("/")}`;
}
