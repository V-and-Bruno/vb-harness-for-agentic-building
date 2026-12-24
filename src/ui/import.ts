// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import type { Env } from "../exec.ts";
import { basename, isDir, join } from "../fsx.ts";
import { type Json, isObject, valueAt } from "../parse.ts";
import type { Assistant, SessionRule } from "../providers/assistants.ts";
import type { ImportedChat } from "./chats.ts";

// Chats from other apps, as the harness's own. What an app's files look like is told by their shape, and its name, folder
// and line format come from assistants.json (I1). Everything is read on this computer; nothing is sent anywhere, and the
// other app's files are never changed.

type Said = ImportedChat["messages"][number];
/** Text kept of one chat; of a longer one, the newest part. */
const MAX_CHAT = 4_000_000;
const MAX_LINE = 4 * 1024 * 1024;
/** Activity records have no chats: a pause this long starts a new one. */
const PAUSE_MS = 30 * 60 * 1000;
const NEWLINE = 10;

// --- export files ---

/** One item of an exported list, or null when it holds nothing to show. */
export function chatFrom(raw: unknown): ImportedChat | null {
  if (!isObject(raw)) return null;
  const inner = isObject(raw["chat"]) ? raw["chat"] : raw;
  const said = isObject(raw["mapping"]) ? branch(raw["mapping"], raw["current_node"]) : listOf(raw["chat_messages"] ?? inner["messages"]);
  const messages = said.flatMap((m): Said[] => {
    if (!isObject(m)) return [];
    const author = isObject(m["author"]) ? m["author"]["role"] : (m["role"] ?? m["sender"]);
    const role = author === "user" || author === "human" ? "user" : author === "assistant" ? "assistant" : null;
    const hidden = isObject(m["metadata"]) && m["metadata"]["is_visually_hidden_from_user_message"] === true;
    const toTool = typeof m["recipient"] === "string" && m["recipient"] !== "all";
    if (role === null || hidden || toTool) return [];
    const text = textOf(m["content"]) || textOf(m["text"]);
    return text === "" ? [] : [{ role, content: text, at: timeOf(m["create_time"] ?? m["created_at"] ?? m["timestamp"]) }];
  });
  const key = raw["id"] ?? raw["conversation_id"] ?? raw["uuid"];
  return finish(messages, { key: typeof key === "string" ? key : null, title: raw["title"] ?? raw["name"], created: timeOf(raw["create_time"] ?? raw["created_at"]), updated: timeOf(raw["update_time"] ?? raw["updated_at"]) });
}

/** A list of single questions with their answers, put together into chats by time. */
export function chatsFromActivity(items: readonly unknown[]): ImportedChat[] {
  const records = items.flatMap((i) => {
    if (!isObject(i) || !Array.isArray(i["safeHtmlItem"]) || typeof i["title"] !== "string") return [];
    const at = timeOf(i["time"]);
    const answer = i["safeHtmlItem"].map((h) => (isObject(h) && typeof h["html"] === "string" ? plain(h["html"]) : "")).join("\n\n").trim();
    return at === null || answer === "" ? [] : [{ at, title: i["title"], answer }];
  }).sort((a, b) => a.at.localeCompare(b.at));
  // Every title starts with the same words, such as "Prompted" or "Prompt entered:", in the language of the account.
  const same = commonStart(records.map((r) => r.title));
  const lead = (/^[^:]{1,40}:\s*/.exec(same) ?? /^\S+\s+/.exec(same))?.[0] ?? "";
  const groups: (typeof records)[] = [];
  for (const r of records) {
    const last = groups.at(-1)?.at(-1);
    if (last !== undefined && Date.parse(r.at) - Date.parse(last.at) < PAUSE_MS) groups.at(-1)!.push(r);
    else groups.push([r]);
  }
  return groups.flatMap((g) => finish(g.flatMap((r): Said[] => [{ role: "user", content: r.title.startsWith(lead) ? r.title.slice(lead.length) : r.title, at: r.at }, { role: "assistant", content: r.answer, at: r.at }]),
    { key: `activity ${g[0]!.at}`, title: null, created: null, updated: null }) ?? []);
}

/** The shown branch of a chat that is stored as a tree: from its last message up to the first. */
function branch(nodes: Json, last: unknown): unknown[] {
  const end = typeof last === "string" && isObject(nodes[last]) ? last
    : Object.keys(nodes).findLast((id) => isObject(nodes[id]) && listOf(nodes[id]["children"]).length === 0); // files without a last message
  const [found, seen]: [unknown[], Set<string>] = [[], new Set()];
  for (let id: unknown = end; typeof id === "string" && !seen.has(id);) {
    seen.add(id);
    const node = Object.hasOwn(nodes, id) ? nodes[id] : null;
    if (!isObject(node)) break;
    found.push(node["message"]);
    id = node["parent"];
  }
  return found.reverse();
}

// --- sessions kept on this computer ---

/** @returns where a tool keeps its sessions; its own variable for that wins */
export function sessionDir(rule: SessionRule, env: Env): string {
  const own = rule.env === null ? undefined : env[rule.env];
  return own ? join(own, basename(rule.dir)) : join(env["USERPROFILE"] || env["HOME"] || os.homedir(), rule.dir);
}

/** @returns the session files, in a fixed order, so reading can go on where it stopped */
export function sessionFiles(rule: SessionRule, env: Env): string[] {
  const found: string[] = [];
  const look = (dir: string, depth: number): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && depth > 1) look(join(dir, e.name), depth - 1);
      else if (e.isFile() && e.name.endsWith(".jsonl") && depth === 1) found.push(join(dir, e.name));
    }
  };
  const top = sessionDir(rule, env);
  if (isDir(top)) look(top, rule.depth);
  return found.sort();
}

/** One session, read line by line: such a file can be hundreds of megabytes, most of it not said by anyone. */
export async function chatFromSession(file: string, rule: SessionRule): Promise<ImportedChat | null> {
  const messages: Said[] = [];
  let title: unknown = null;
  const words = [...rule.messages, ...rule.titles].map((r) => Object.values(r.is).map((v) => JSON.stringify(v)));
  for await (const line of linesIn(file)) {
    if (!words.some((all) => all.every((w) => line.includes(w)))) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a line still being written
    }
    const is = (want: Readonly<Json>): boolean => Object.entries(want).every(([path, value]) => valueAt(entry, path) === value);
    const named = rule.titles.find((t) => is(t.is));
    if (named !== undefined) title = valueAt(entry, named.at) ?? title;
    const found = rule.skip.some(is) ? undefined : rule.messages.find((m) => is(m.is));
    const m = found === undefined ? null : valueAt(entry, found.at);
    if (!isObject(m) || (m["role"] !== "user" && m["role"] !== "assistant")) continue;
    const text = m["role"] === "user" ? typed(textOf(m["content"]), rule.drop) : textOf(m["content"]);
    if (text === "") continue;
    const at = timeOf(valueAt(entry, "timestamp"));
    const last = messages.at(-1);
    // An answer is written in pieces, with the tools it used in between; to the reader it is one.
    if (last !== undefined && last.role === "assistant" && m["role"] === "assistant") Object.assign(last, { content: `${last.content}\n\n${text}`, at: at ?? last.at });
    else messages.push({ role: m["role"], content: text, at });
  }
  return finish(messages, { key: basename(file), title, created: null, updated: null });
}

/** Import sessions from the given position on, for about as long as budgetMs. @returns where to go on, or null at the end */
export async function importSessions(rule: SessionRule, o: { env: Env; from: number; budgetMs: number; add: (chat: ImportedChat) => void }): Promise<{ next: number | null; total: number }> {
  const files = sessionFiles(rule, o.env);
  const started = Date.now();
  let at = o.from;
  while (at < files.length && (at === o.from || Date.now() - started < o.budgetMs)) {
    try {
      const chat = await chatFromSession(files[at]!, rule);
      if (chat !== null) o.add(chat);
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error; // a file that is gone or locked is left out
    }
    at += 1;
  }
  return { next: at < files.length ? at : null, total: files.length };
}

/** @returns the app an item of an export comes from, by a field only that app has */
export function exporterOf(item: unknown, assistants: Iterable<Assistant>): string | null {
  for (const a of assistants) if (a.export !== null && isObject(item) && item[a.export.has] !== undefined) return a.export.label;
  return null;
}

// --- shared ---

function finish(messages: Said[], o: { key: string | null; title: unknown; created: string | null; updated: string | null }): ImportedChat | null {
  if (!messages.some((m) => m.role === "user")) return null;
  let size = 0;
  const from = messages.findLastIndex((m) => (size += m.content.length) > MAX_CHAT) + 1;
  const kept = messages.slice(Math.min(from, messages.length - 1));
  const times = messages.flatMap((m) => m.at ?? []);
  const created = o.created ?? times[0] ?? o.updated;
  if (created == null) return null;
  const first = messages.find((m) => m.role === "user")!.content;
  return { key: o.key ?? `${created} ${first.slice(0, 200)}`, title: typeof o.title === "string" && o.title.trim() !== "" ? o.title : first, created, updated: o.updated ?? times.at(-1) ?? created, messages: kept, left: messages.length - kept.length };
}

/** The words of a message, whichever way it stores them; what is not text is named or left out. */
function textOf(content: unknown): string {
  if (typeof content === "string") return tidy(content);
  if (isObject(content)) return textOf(content["parts"] ?? content["text"]);
  if (!Array.isArray(content)) return "";
  return tidy(content.map((p) => {
    if (typeof p === "string") return p;
    if (!isObject(p)) return "";
    const kind = String(p["type"] ?? p["content_type"] ?? "");
    if (/image/.test(kind)) return "[Picture]";
    return /^(?:text|input_text|output_text)$/.test(kind) && typeof p["text"] === "string" ? p["text"] : "";
  }).filter((t) => t !== "").join("\n\n"));
}

/** Marks for links to sources, which only the app itself can show, are taken out. */
const tidy = (text: string): string => text.replace(/\ue200[^\ue201]*\ue201/g, "").replace(/[\ue000-\uf8ff]/g, "").trim();

/** What the user wrote, without what the tool added to it: blocks in tags such as <some-note>. Text the user pasted keeps its words. */
function typed(text: string, drop: RegExp | null): string {
  const own = text.replace(/<([a-z]+(?:[-_][a-z]+)+)>[\s\S]*?<\/\1>/g, "").replace(/<((?:[a-z]+[-_])+context)\s[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<\/?[a-z]+(?:[-_][a-z]+)+(?:\s[^<>]*)?>/g, "").trim();
  return drop?.test(own) ? "" : own;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function plain(html: string): string {
  return tidy(html.replace(/<li[^>]*>/gi, "\n- ").replace(/<(?:br|\/p|\/h\d|\/pre|\/tr|\/ul|\/ol)[^>]*>/gi, "\n").replace(/<h\d[^>]*>/gi, "\n## ").replace(/<\/?(?:b|strong)>/gi, "**").replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
      if (name !== undefined) return ENTITIES[String(name).toLowerCase()] ?? all;
      const code = dec !== undefined ? Number(dec) : parseInt(String(hex), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }).replace(/\n{3,}/g, "\n\n"));
}

/** Seconds, milliseconds or a date in words, as ISO; null for anything else. */
function timeOf(value: unknown): string | null {
  const ms = typeof value === "number" ? (value < 1e11 ? value * 1000 : value) : typeof value === "string" ? Date.parse(value) : NaN;
  const time = new Date(ms);
  return Number.isNaN(time.getTime()) || time.getUTCFullYear() < 2000 || time.getUTCFullYear() > 2100 ? null : `${time.toISOString().slice(0, 19)}Z`;
}

function commonStart(texts: readonly string[]): string {
  return texts.length === 0 ? "" : texts.reduce((a, b) => {
    let n = 0;
    while (n < a.length && a[n] === b[n]) n += 1;
    return a.slice(0, n);
  });
}

function listOf(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

async function* linesIn(file: string): AsyncGenerator<string> {
  let [parts, size]: [Buffer[], number] = [[], 0];
  const add = (b: Buffer): void => {
    size += b.length;
    if (size <= MAX_LINE) parts.push(b);
  };
  const take = (): string => {
    const line = size <= MAX_LINE ? Buffer.concat(parts).toString("utf8") : "";
    [parts, size] = [[], 0];
    return line;
  };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let to = chunk.indexOf(NEWLINE); to !== -1; to = chunk.indexOf(NEWLINE, from)) {
      add(chunk.subarray(from, to));
      from = to + 1;
      yield take();
    }
    add(chunk.subarray(from));
  }
  if (size > 0) yield take();
}
