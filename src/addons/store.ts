// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ConfigError, ParseError, messageOf } from "../errors.ts";
import { isDir, isFile, join, readJson, readTextOrNull, sharingSafe, walk, writeAtomic, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { ADDON_ID, type AddonSetting, MANIFEST, type Manifest, TOOLS_FILE, asksFor, asksMore, originOf, parseManifest } from "./manifest.ts";

// Where add-ons live: next to config.json, never inside the program, so an update of VB Harness does not touch them.
//   addons/<id>/          the add-on's own files
//   addons/.before-<id>   the version before its last update; addons/.removed-<id> what was removed last
//   addons-data/<id>.json what the add-on stored
//   addons.json           what the user decided: on or off, what it may do, its settings, its model

/** The files of an add-on on their way in, by path. */
export type Files = ReadonlyMap<string, Uint8Array>;
export interface Source { repo: string; ref: string | null; path: string; commit: string }
export interface AddonModel { profile: string; model: string }
export interface Decisions {
  on: boolean;
  /** what the user agreed to (asksFor), or null when they were not asked yet */
  agreed: string | null;
  /** where it was added from; null when it was made here */
  source: Source | null;
  /** "owner/name" once the user published it */
  published: string | null;
  /** the values of its settings; for a key, the name of an environment variable (never a key) */
  settings: Record<string, string>;
  model: AddonModel | null;
  /** the models outside this computer that may see what its tools answer, by the user's yes */
  shownTo: string[];
}
export interface Addon { id: string; dir: string; manifest: Manifest; decisions: Decisions }

/** Capitals only: a key that was pasted by mistake does not look like this, and is not written down. */
const KEY_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const MAX_VALUE = 2000;
export const MAX_DATA = 5 * 1024 * 1024;
const NOTHING: Decisions = { on: true, agreed: null, source: null, published: null, settings: {}, model: null, shownTo: [] };

export class AddonStore {
  readonly #home: string;

  /** @param home the folder of config.json */
  constructor(home: string) { this.#home = home; }

  get folder(): string { return join(this.#home, "addons"); }

  /** Every add-on, the broken ones with what is wrong with them. */
  list(): (Addon | { id: string; dir: string; problem: string })[] {
    if (!isDir(this.folder)) return [];
    const all = this.#decisions();
    return fs.readdirSync(this.folder).filter((id) => ADDON_ID.test(id) && isDir(join(this.folder, id))).sort().map((id) => {
      try {
        return this.#read(id, all);
      } catch (error) {
        return { id, dir: join(this.folder, id), problem: messageOf(error) };
      }
    });
  }

  has(id: string): boolean { return ADDON_ID.test(id) && isDir(join(this.folder, id)); }

  /** @throws ConfigError when there is none, ParseError when its addon.json is not valid */
  get(id: string): Addon {
    if (!this.has(id)) throw new ConfigError(`no add-on ${JSON.stringify(id)}`);
    return this.#read(id, this.#decisions());
  }

  /** @throws ParseError unless it is on and the user agreed to what it asks for now */
  ready(id: string): Addon {
    const addon = this.get(id);
    if (!addon.decisions.on) throw new ParseError("this add-on is switched off");
    if (!isAgreed(addon)) throw new ParseError("this add-on needs your OK first");
    return addon;
  }

  #read(id: string, all: Map<string, Decisions>): Addon {
    const dir = join(this.folder, id);
    const text = readTextOrNull(join(dir, MANIFEST));
    if (text === null) throw new ParseError(`it has no ${MANIFEST}`);
    const manifest = parseManifest(text);
    if (manifest.id !== id) throw new ParseError(`its folder is named "${id}", but its "id" is "${manifest.id}": both must be the same`);
    if (!isFile(join(dir, manifest.page))) throw new ParseError(`its page ${manifest.page} is missing`);
    if (manifest.tools.length > 0 && !isFile(join(dir, TOOLS_FILE))) throw new ParseError(`it names tools, but its ${TOOLS_FILE} is missing`);
    return { id, dir, manifest, decisions: all.get(id) ?? NOTHING };
  }

  /** Put an add-on in its place; the version before is kept aside. @returns the add-on, which may still need the user's OK */
  put(files: Files, source: Source | null): Addon {
    const manifest = manifestOf(files);
    const { id } = manifest;
    const target = join(this.folder, id);
    const fresh = join(this.folder, `.new-${id}`);
    fs.rmSync(fresh, { recursive: true, force: true });
    for (const [path, bytes] of files) writeAtomic(join(fresh, path), bytes);
    if (isDir(target)) this.#aside(target, join(this.folder, `.before-${id}`));
    sharingSafe(() => fs.renameSync(fresh, target));
    this.decide(id, { source });
    return this.get(id);
  }

  /** Take an add-on out. Its files and what it stored are kept aside until the next one of that name is removed. */
  remove(id: string): void {
    if (!this.has(id)) throw new ConfigError(`no add-on ${JSON.stringify(id)}`);
    const aside = join(this.folder, `.removed-${id}`);
    this.#aside(join(this.folder, id), aside);
    if (isFile(this.#dataFile(id))) sharingSafe(() => fs.renameSync(this.#dataFile(id), join(aside, ".stored.json")));
    const all = this.#decisions();
    all.delete(id);
    this.#write(all);
  }

  #aside(from: string, to: string): void {
    fs.rmSync(to, { recursive: true, force: true });
    sharingSafe(() => fs.renameSync(from, to));
  }

  /** Write down what the user decided. */
  decide(id: string, change: Partial<Decisions>): void {
    const all = this.#decisions();
    all.set(id, { ...(all.get(id) ?? NOTHING), ...change });
    this.#write(all);
  }

  /** The user's OK to what the add-on asks for, with the settings they filled in. The model can be chosen later. */
  agree(id: string, data: Json, model: AddonModel | null): void {
    const { manifest, decisions } = this.get(id);
    this.decide(id, { on: true, agreed: asksFor(manifest), settings: settingsFrom(manifest, data, decisions.settings), model: manifest.allow.model ? model : null });
  }

  #write(all: Map<string, Decisions>): void { writeJson(join(this.#home, "addons.json"), { addons: Object.fromEntries(all) }); }

  #decisions(): Map<string, Decisions> {
    const file = join(this.#home, "addons.json");
    if (!isFile(file)) return new Map();
    let data: unknown;
    try {
      data = readJson(file);
    } catch (error) {
      throw new ParseError(`addons.json cannot be read: ${messageOf(error)}`);
    }
    const addons = isObject(data) && isObject(data["addons"]) ? data["addons"] : {};
    return new Map(Object.entries(addons).flatMap(([id, d]) => (isObject(d) && ADDON_ID.test(id) ? [[id, decisionsFrom(d)] as const] : [])));
  }

  // --- what an add-on stored ---

  #dataFile(id: string): string { return join(this.#home, "addons-data", `${id}.json`); }

  stored(id: string): Map<string, unknown> {
    const file = this.#dataFile(id);
    if (!isFile(file)) return new Map();
    const data = readJson(file);
    return new Map(isObject(data) ? Object.entries(data) : []);
  }

  store(id: string, data: ReadonlyMap<string, unknown>): void {
    const text = JSON.stringify(Object.fromEntries(data));
    if (Buffer.byteLength(text) > MAX_DATA) throw new ParseError("an add-on can store 5 MB: remove something first");
    writeAtomic(this.#dataFile(id), text);
  }

  /** The add-on's own files, without hidden ones. */
  filesOf(id: string): string[] { return walk(this.get(id).dir, (f) => /(?:^|\/)(?:\.|node_modules$)/.test(f)).filter((f) => !/(?:^|\/)\./.test(f)); }
}

export function isAgreed({ manifest, decisions }: Addon): boolean { return !asksMore(decisions.agreed, manifest); }

/** @throws ParseError when the files are not an add-on */
export function manifestOf(files: Files): Manifest {
  const bytes = files.get(MANIFEST);
  if (bytes === undefined) throw new ParseError(`this is not an add-on: it has no ${MANIFEST}`);
  const manifest = parseManifest(Buffer.from(bytes).toString("utf8"));
  if (!files.has(manifest.page)) throw new ParseError(`its page ${manifest.page} is missing`);
  if (manifest.tools.length > 0 && !files.has(TOOLS_FILE)) throw new ParseError(`it names tools, but its ${TOOLS_FILE} is missing`);
  return manifest;
}

/** @param was the values so far, kept where data has none. @throws ParseError */
export function settingsFrom({ settings }: Manifest, data: Json, was: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(settings.flatMap((s) => {
    const raw = data[s.name];
    const value = raw === undefined ? Object.hasOwn(was, s.name) ? was[s.name] ?? "" : "" : String(raw).trim();
    return value === "" ? [] : [[s.name, checked(s, value)]];
  }));
}

function checked(s: AddonSetting, value: string): string {
  if (value.length > MAX_VALUE) throw new ParseError(`${s.label}: that is too long`);
  if (s.kind === "address") originOf(value, s.label);
  // The value is not repeated: it may be the key itself.
  if (s.kind === "key" && !KEY_NAME.test(value)) throw new ParseError(`${s.label}: write the name of the environment variable that holds the key, such as MY_DASHBOARD_KEY. Never the key itself`);
  return value;
}

function decisionsFrom(d: Json): Decisions {
  const [source, model, settings] = [d["source"], d["model"], d["settings"]];
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    on: d["on"] !== false, agreed: typeof d["agreed"] === "string" ? d["agreed"] : null, published: text(d["published"]) || null,
    source: isObject(source) && text(source["repo"]) !== "" ? { repo: text(source["repo"]), ref: text(source["ref"]) || null, path: text(source["path"]), commit: text(source["commit"]) } : null,
    settings: Object.fromEntries(Object.entries(isObject(settings) ? settings : {}).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : []))),
    model: isObject(model) && text(model["profile"]) !== "" ? { profile: text(model["profile"]), model: text(model["model"]) } : null,
    shownTo: Array.isArray(d["shownTo"]) ? d["shownTo"].filter((k): k is string => typeof k === "string") : [],
  };
}
