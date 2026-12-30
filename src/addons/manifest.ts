// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { placeOfHost } from "../model/place.ts";
import { type Json, isObject } from "../parse.ts";

// addon.json: what an add-on is, what it asks for, and which version of the interface it was written for. This file and
// bridge.ts are the whole promise to add-ons (docs/add-ons.md). What version 1 means never changes: new abilities are
// added next to it, and an add-on that names a field this program does not know still works, without that field.

/** The versions of the interface this program speaks. An old one is never taken out. */
export const APIS: readonly number[] = [1];
export const MANIFEST = "addon.json";
/** The one file that holds the tools; it may import other files of the add-on. */
export const TOOLS_FILE = "tools.js";

export type SettingKind = "text" | "address" | "key";
export interface AddonSetting {
  name: string;
  label: string;
  kind: SettingKind;
  help: string;
  /** what the box shows before the user writes in it */
  example: string;
  /** for a key: the "address" setting, or the address in "allow", it is sent to; nowhere else */
  to: string;
  header: string;
  prefix: string;
}

export type InputKind = "text" | "choice" | "date" | "number" | "yesno";
export interface ToolInput {
  name: string;
  kind: InputKind;
  about: string;
  optional: boolean;
  /** for a choice */
  of: string[];
  /** for a number; null when the add-on names no limit */
  min: number | null;
  max: number | null;
}
/** Something a chat's model can ask the add-on. It only reads: bridge.ts holds it to that. */
export interface AddonTool {
  name: string;
  about: string;
  inputs: ToolInput[];
  /** the "address" settings and the addresses of "allow" it may read from; none for a tool that only calculates */
  addresses: string[];
  /** paths of those addresses that are read with POST, which the user is shown */
  readsByPost: { to: string; path: string }[];
}

export interface Manifest {
  api: number;
  id: string;
  name: string;
  version: string;
  about: string;
  author: string;
  page: string;
  icon: string;
  settings: AddonSetting[];
  allow: { model: boolean; addresses: string[] };
  tools: AddonTool[];
}

export const ADDON_ID = /^[a-z][a-z0-9-]{1,39}$/;
const SETTING_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const MAX_SETTINGS = 12;
const MAX_ADDRESSES = 12;
const MAX_TOOLS = 8;
const MAX_INPUTS = 8;
const TOOL_NAME = /^[a-z][a-z0-9_]{1,29}$/;
const INPUT_NAME = /^[a-z][A-Za-z0-9_]{0,29}$/;
const KINDS: readonly InputKind[] = ["text", "choice", "date", "number", "yesno"];

/** @throws ParseError that says what to write instead */
export function parseManifest(text: string): Manifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new ParseError(`${MANIFEST} is not valid JSON: ${error instanceof Error ? error.message : "unreadable"}`);
  }
  if (!isObject(data)) throw new ParseError(`${MANIFEST} must hold one object: { … }`);
  const api = data["api"];
  if (typeof api !== "number" || !Number.isInteger(api) || api < 1) throw new ParseError(`${MANIFEST}: "api" must be ${APIS.at(-1)}`);
  if (!APIS.includes(api)) throw new ParseError(`this add-on needs a newer VB Harness (interface ${api}; this one has ${APIS.join(", ")})`);
  const id = words(data, "id", 40);
  if (!ADDON_ID.test(id)) throw new ParseError(`${MANIFEST}: "id" must be small letters, digits and dashes, such as "weekly-report"`);
  const version = words(data, "version", 20);
  if (!VERSION.test(version)) throw new ParseError(`${MANIFEST}: "version" must be three numbers, such as "1.0.0"`);
  const page = words(data, "page", 100, "index.html");
  if (!/^[\w-][\w./-]*\.html$/.test(page) || page.includes("..")) throw new ParseError(`${MANIFEST}: "page" must be an .html file of the add-on, such as "index.html"`);
  const allow = data["allow"] === undefined ? {} : data["allow"];
  if (!isObject(allow)) throw new ParseError(`${MANIFEST}: "allow" must be an object, such as { "model": true }`);
  const addresses = list(allow["addresses"], `"allow.addresses"`, MAX_ADDRESSES).map((a) => originOf(a, `${MANIFEST}: "allow.addresses"`));
  const settings = list(data["settings"], `"settings"`, MAX_SETTINGS).map((s, i) => parseSetting(s, `${MANIFEST}: "settings" number ${i + 1}`));
  const names = new Set(settings.map((s) => s.name));
  if (names.size !== settings.length) throw new ParseError(`${MANIFEST}: two settings have the same name`);
  for (const s of settings) {
    if (s.kind !== "key" || addresses.includes(s.to) || settings.some((o) => o.kind === "address" && o.name === s.to)) continue;
    throw new ParseError(`${MANIFEST}: the key "${s.name}" must say in "to" where it is sent: the name of an "address" setting, or an address of "allow.addresses"`);
  }
  const places = new Set([...addresses, ...settings.filter((s) => s.kind === "address").map((s) => s.name)]);
  const tools = list(data["tools"], `"tools"`, MAX_TOOLS).map((t, i) => parseTool(t, places, `${MANIFEST}: "tools" number ${i + 1}`));
  if (new Set(tools.map((t) => t.name)).size !== tools.length) throw new ParseError(`${MANIFEST}: two tools have the same name`);
  return { api, id, version, page, settings, tools, name: words(data, "name", 40), about: words(data, "about", 200, ""), author: words(data, "author", 80, ""),
    icon: words(data, "icon", 20, ""), allow: { model: allow["model"] === true, addresses: [...new Set(addresses)] } };
}

function parseSetting(data: unknown, where: string): AddonSetting {
  if (!isObject(data)) throw new ParseError(`${where} must be an object`);
  const text = (key: string, max: number, fallback?: string): string => words(data, key, max, fallback, where);
  const name = text("name", 40);
  if (!SETTING_NAME.test(name)) throw new ParseError(`${where}: "name" must be letters and digits, such as "dashboard"`);
  const kind = (["text", "address", "key"] as const).find((k) => k === data["kind"]);
  if (kind === undefined) throw new ParseError(`${where}: "kind" must be "text", "address" or "key"`);
  const header = text("header", 64, "Authorization");
  if (!HEADER.test(header) || UNSENT.has(header.toLowerCase())) throw new ParseError(`${where}: "header" cannot be ${JSON.stringify(header)}`);
  const to = text("to", 300, "");
  return { name, kind, label: text("label", 80), help: text("help", 300, ""), example: text("example", 200, ""), header,
    to: kind === "key" && /^https?:/i.test(to) ? originOf(to, where) : to,
    prefix: typeof data["prefix"] === "string" ? data["prefix"].replace(/[^\x20-\x7e]/g, "").slice(0, 40) : header.toLowerCase() === "authorization" ? "Bearer " : "" };
}

function parseTool(data: unknown, places: ReadonlySet<string>, where: string): AddonTool {
  if (!isObject(data)) throw new ParseError(`${where} must be an object`);
  const name = words(data, "name", 30, undefined, where);
  if (!TOOL_NAME.test(name)) throw new ParseError(`${where}: "name" must be small letters, digits and _, such as "week_report"`);
  const place = (raw: unknown): string => {
    const text = typeof raw === "string" ? raw.trim() : "";
    const to = /^https?:/i.test(text) ? originOf(text, where) : text;
    if (!places.has(to)) throw new ParseError(`${where}: ${JSON.stringify(text.slice(0, 80))} must be the name of an "address" setting, or an address of "allow.addresses"`);
    return to;
  };
  const addresses = [...new Set(list(data["addresses"], `${where}: "addresses"`, MAX_ADDRESSES).map(place))];
  const readsByPost = list(data["readsByPost"], `${where}: "readsByPost"`, MAX_ADDRESSES).map((r) => {
    const [to, path] = isObject(r) ? [place(r["to"]), r["path"]] : ["", null];
    if (typeof path !== "string" || !/^\/[^\s?#\\]{0,199}$/.test(path) || new URL(path, "http://x").pathname !== path) throw new ParseError(`${where}: "readsByPost" needs { "to": an address, "path": "/such/as/this" }`);
    if (!addresses.includes(to)) throw new ParseError(`${where}: "readsByPost" names ${to}, which is not in the tool's "addresses"`);
    return { to, path };
  });
  const inputs = data["inputs"] === undefined ? {} : data["inputs"];
  if (!isObject(inputs) || Object.keys(inputs).length > MAX_INPUTS) throw new ParseError(`${where}: "inputs" must be an object with at most ${MAX_INPUTS} entries`);
  return { name, about: words(data, "about", 300, undefined, where), addresses, readsByPost, inputs: Object.entries(inputs).map(([n, i]) => parseInput(n, i, `${where}: input ${JSON.stringify(n.slice(0, 40))}`)) };
}

function parseInput(name: string, data: unknown, where: string): ToolInput {
  if (!INPUT_NAME.test(name)) throw new ParseError(`${where}: its name must be letters, digits and _`);
  if (!isObject(data)) throw new ParseError(`${where} must be an object, such as { "kind": "date" }`);
  const kind = KINDS.find((k) => k === data["kind"]);
  if (kind === undefined) throw new ParseError(`${where}: "kind" must be ${KINDS.map((k) => `"${k}"`).join(", ")}`);
  const of = list(kind === "choice" ? data["of"] : undefined, `${where}: "of"`, 50).map((v) => (typeof v === "string" ? v.trim() : ""));
  if (kind === "choice" && (of.length === 0 || of.some((v) => v === "" || v.length > 80))) throw new ParseError(`${where}: a choice needs "of": a list of words`);
  const limit = (key: string): number | null => (kind === "number" && typeof data[key] === "number" && Number.isFinite(data[key]) ? data[key] : null);
  return { name, kind, of, about: words(data, "about", 200, "", where), optional: data["optional"] === true, min: limit("min"), max: limit("max") };
}

/** Headers an add-on may not set: they are the connection's own. */
export const UNSENT: ReadonlySet<string> = new Set(["host", "connection", "content-length", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "expect", "proxy-authorization", "proxy-connection"]);

/**
 * @returns "https://api.example.com": where an address leads, without its path
 * @throws ParseError for anything but http(s), and for http to a computer that is not the user's own
 */
export function originOf(raw: unknown, where = "the address"): string {
  let url: URL;
  try {
    url = new URL(typeof raw === "string" ? raw.trim() : "");
  } catch {
    throw new ParseError(`${where}: write a whole address, such as https://api.example.com`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ParseError(`${where}: only https addresses can be used`);
  if (url.username !== "" || url.password !== "") throw new ParseError(`${where}: an address must not hold a name or a password`);
  if (url.protocol === "http:" && placeOfHost(url.hostname) === "online") throw new ParseError(`${where}: ${url.hostname} must be an https address: on the way, http can be read by others`);
  return url.origin;
}

/** What the user agrees to, in a fixed order. An add-on without tools is written as it was before there were any, so an old yes stays good. */
export function asksFor(m: Manifest): string {
  return JSON.stringify([m.allow.model, [...m.allow.addresses].sort(),
    m.settings.filter((s) => s.kind !== "text").map((s) => [s.name, s.kind, s.to, s.header.toLowerCase()]).sort(),
    ...(m.tools.length === 0 ? [] : [m.tools.map((t) => [t.name, [...t.addresses].sort(), t.readsByPost.map((r) => `${r.to} ${r.path}`).sort()]).sort()])]);
}

/** Whether an add-on asks for something that is not in what the user agreed to: only then are they asked again. */
export function asksMore(agreed: string | null, m: Manifest): boolean {
  if (agreed === null) return true;
  let had: unknown;
  try {
    had = JSON.parse(agreed);
  } catch {
    return true;
  }
  if (!Array.isArray(had)) return true;
  const [model, addresses, settings, tools] = had.map((part) => (Array.isArray(part) ? part : part === true));
  const has = (all: unknown, one: unknown): boolean => Array.isArray(all) && all.some((x) => JSON.stringify(x) === JSON.stringify(one));
  const now = JSON.parse(asksFor(m)) as [boolean, string[], string[][], [string, string[], string[]][]?];
  return (now[0] && model !== true) || now[1].some((a) => !has(addresses, a)) || now[2].some((s) => !has(settings, s)) || (now[3] ?? []).some(([name, to, posts]) => {
    const before: unknown = Array.isArray(tools) ? tools.find((t: unknown) => Array.isArray(t) && t[0] === name) : undefined;
    return !Array.isArray(before) || to.some((a) => !has(before[1], a)) || posts.some((p) => !has(before[2], p));
  });
}

function words(data: Json, key: string, max: number, fallback?: string, where = MANIFEST): string {
  const value = data[key];
  if (value === undefined && fallback !== undefined) return fallback;
  const clean = typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
  if (clean === "" && fallback === undefined) throw new ParseError(`${where}: "${key}" is missing`);
  if (typeof value !== "string") throw new ParseError(`${where}: "${key}" must be text`);
  if (clean.length > max) throw new ParseError(`${where}: "${key}" is too long (at most ${max} characters)`);
  return clean;
}

function list(value: unknown, what: string, max: number): unknown[] {
  if (value === undefined) return [];
  const at = what.startsWith(MANIFEST) ? what : `${MANIFEST}: ${what}`;
  if (!Array.isArray(value)) throw new ParseError(`${at} must be a list: [ … ]`);
  if (value.length > max) throw new ParseError(`${at} has more than ${max} entries`);
  return value;
}
