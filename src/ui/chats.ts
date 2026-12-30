// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Care } from "./changes.ts";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, ParseError } from "../errors.ts";
import { isDir, join, readJson, writeJson } from "../fsx.ts";
import type { TokenUse } from "../model/usage.ts";
import { isObject } from "../parse.ts";
import { isoSeconds, localStamp } from "../text.ts";

const ID = /^c\d{8}-\d{6}-[0-9a-f]{6}$/;
const TITLE_MAX = 60;
const MAX_TEXT = 200_000;
const NEW_TITLE = "New chat";

export const THINKING_LEVELS = ["off", "low", "medium", "high", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const isThinkingLevel = (value: unknown): value is ThinkingLevel => typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
export interface ModelChoice { profile: string; model: string; thinking?: ThinkingLevel }
export interface AttachedFile { kind: string; name: string; meta: string; content: string }
/** What a reply looked up in the project. */
export interface ReadStep { tool: string; target: string; ok: boolean }

/** What another model answered when this reply asked it. */
export interface HelperAnswer { model: string; question: string; answer: string; ok: boolean; ms: number }

/** One message. Fields besides role and at depend on the role. */
export interface Message {
  /** "note" is a remark of the app, such as a model switch; "build" is a run started here */
  role: "user" | "assistant" | "note" | "build";
  at?: string;
  content?: string;
  mode?: "chat" | "build" | "agent";
  images?: string[];
  files?: AttachedFile[];
  /** the project the user let this message read */
  reads?: string;
  /** a linked design, read once and saved */
  design?: string;
  designError?: string;
  thinking?: string;
  thinkingMs?: number;
  model?: string;
  finish?: string;
  /** asked again with thinking off */
  retried?: boolean;
  read?: ReadStep[];
  /** Agent: numbers and quotes of the answer that are not in the files it was shown */
  unfound?: string[];
  /** Agent: the list of changes it would like to make */
  changes?: string;
  helpers?: HelperAnswer[];
  /** what the reply cost, only when the server counted it */
  usage?: TokenUse;
  /** whether the reply contains a concrete plan or change worth sending to Build mode */
  buildable?: boolean;
  /** the skill the user named for this message */
  skill?: string;
  runId?: string;
  project?: string;
  /** the instructions of a reminder that came at this time */
  reminder?: { title: string; slot: string; missed: boolean };
}

/** A chat of another app. key is its name there; left counts older messages that were too much to keep. */
export interface ImportedChat { key: string; title: string; created: string; updated: string; messages: { role: "user" | "assistant"; content: string; at: string | null }[]; left: number }

export interface Chat {
  id: string;
  title: string;
  model: ModelChoice | null;
  messages: Message[];
  /** the messages up to upTo, summarized */
  summary: { upTo: number; text: string } | null;
  created: string;
  updated: string;
  /** where an imported chat came from, and how many messages it had then */
  source?: { app: string; count: number };
  /** the reminder that writes here: this chat never goes to another model than the reminder's */
  reminder?: string;
  /** hidden from the main sidebar list, shown under Archived */
  archived?: boolean;
  /** Agent: the folders the user opened in this chat, and the models that are not on this computer they agreed to send files to */
  agent?: { folders: string[]; agreed: string[]; care?: Care };
  /** the name of this chat's own list on the Taskmaster page */
  tasks?: string;
}

/** What the sidebar shows; run is the chat's latest build, and said is when the user last wrote after it. */
export interface ChatSummary { id: string; title: string; updated: string; run?: string; said?: string; reminder?: string; archived?: boolean; tasks?: string }

/** Chats, saved as chats/<id>.json (git-ignored, DESIGN.md 11.3). */
export class Chats {
  readonly #dir: string;
  readonly #index = new Map<string, { sig: string; summary: ChatSummary | null }>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** @returns newest first */
  list(): ChatSummary[] {
    const ids = isDir(this.#dir) ? fs.readdirSync(this.#dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
    return ids.flatMap((id) => this.summaryOf(id) ?? []).sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : b.id.localeCompare(a.id)));
  }

  /** @returns null for an unknown chat. Read again only when the file changed. */
  summaryOf(id: string): ChatSummary | null {
    if (!ID.test(id)) return null;
    const stat = fs.statSync(this.#path(id), { throwIfNoEntry: false });
    if (stat === undefined) {
      this.#index.delete(id);
      return null;
    }
    const sig = `${stat.mtimeMs} ${stat.size}`;
    const known = this.#index.get(id);
    if (known?.sig === sig) return known.summary;
    const chat = this.#read(id);
    const at = chat?.messages.findLastIndex((m) => m.role === "build") ?? -1;
    const run = chat?.messages[at]?.runId;
    const said = chat?.messages.slice(at + 1).findLast((m) => m.role === "user")?.at;
    const summary = chat === null ? null : { id, title: chat.title, updated: chat.updated, ...(run === undefined ? {} : { run, ...(said == null ? {} : { said }) }), ...(chat.reminder === undefined ? {} : { reminder: chat.reminder }), ...(chat.archived === true ? { archived: true } : {}), ...(chat.tasks === undefined ? {} : { tasks: chat.tasks }) };
    this.#index.set(id, { sig, summary });
    return summary;
  }

  create(model: ModelChoice | null = null, more: { reminder?: string; title?: string } = {}): Chat {
    const now = new Date();
    const at = isoSeconds(now);
    const chat: Chat = { id: `c${localStamp(now).compact}-${randomBytes(3).toString("hex")}`, title: NEW_TITLE, model, messages: [], summary: null, created: at, updated: at, ...more };
    writeJson(this.#path(chat.id), chat);
    return chat;
  }

  /**
   * Add a chat of another app. Its id comes from the app's own, so importing again adds nothing twice; a chat that grew
   * there is brought up to date, unless the user went on with it here.
   */
  addImported(app: string, from: ImportedChat): "added" | "updated" | "known" {
    const id = `c${from.created.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${createHash("sha256").update(`${app}\n${from.key}`).digest("hex").slice(0, 6)}`;
    const before = ID.test(id) ? this.#read(id) : null;
    const remark = `From ${app}.${from.left > 0 ? ` Its ${from.left} oldest messages were left out.` : ""}`;
    const messages: Message[] = [{ role: "note", content: remark, at: from.created }, ...from.messages.map((m) => ({ role: m.role, content: m.content.slice(0, MAX_TEXT), at: m.at ?? from.created, ...(m.role === "user" ? { mode: "chat" as const } : {}) }))];
    if (before !== null && (before.source === undefined || before.messages.length !== before.source.count || before.updated >= from.updated)) return "known";
    const title = oneLine(from.title);
    const chat: Chat = { id, title: before?.title ?? (title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX)}…` : title), model: before?.model ?? null, messages, summary: null, created: from.created, updated: from.updated, source: { app, count: messages.length } };
    if (!ID.test(id)) throw new ParseError("a chat without a usable date");
    writeJson(this.#path(id), chat);
    return before === null ? "added" : "updated";
  }

  /** @throws ConfigError for an unknown or malformed id */
  get(id: unknown): Chat {
    const chat = typeof id === "string" && ID.test(id) ? this.#read(id) : null;
    if (chat === null) throw new ConfigError(`no chat ${String(id).slice(0, 40)}`);
    return chat;
  }

  /** Change a chat and save it. @throws ConfigError for an unknown id; what change throws, with nothing saved */
  update(id: unknown, change: (chat: Chat) => void): Chat {
    const chat = this.get(id);
    change(chat);
    chat.updated = isoSeconds(new Date());
    writeJson(this.#path(chat.id), chat);
    return chat;
  }

  /** Archive or unarchive a chat. */
  setArchived(id: unknown, archived: boolean): Chat {
    return this.update(id, (chat) => {
      if (archived) chat.archived = true;
      else delete chat.archived;
    });
  }

  /** Name the chat's own list on the Taskmaster page. The chat stays where it is in the sidebar. @throws ParseError */
  setTasks(id: unknown, list: unknown): void {
    const name = oneLine(list);
    if (name === "" || name.length > TITLE_MAX * 2 + 10) throw new ParseError("a list needs a name");
    const chat = this.get(id);
    chat.tasks = name;
    writeJson(this.#path(chat.id), chat);
  }

  /** The user renamed a list: the chat it belongs to goes with it. */
  renameTasks({ from, to }: { from: string; to: string }): void {
    for (const c of this.list()) if (c.tasks === from) this.setTasks(c.id, to);
  }

  /** Add a message; the first one names the chat. */
  append(id: string, message: Message): Chat {
    return this.update(id, (chat) => {
      const m = { ...message, at: isoSeconds(new Date()) };
      if (m.content !== undefined) m.content = m.content.slice(0, MAX_TEXT);
      chat.messages.push(m);
      if (chat.title === NEW_TITLE && m.role === "user") {
        const first = oneLine(m.content) || (m.files?.[0]?.name ?? (m.images ? "Picture" : NEW_TITLE));
        chat.title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX)}…` : first;
      }
    });
  }

  /** @throws ParseError */
  rename(id: string, title: unknown): Chat {
    const text = oneLine(title);
    if (text === "" || text.length > TITLE_MAX * 2) throw new ParseError(`a title of 1-${TITLE_MAX * 2} characters`);
    return this.update(id, (c) => { c.title = text; });
  }

  /** Forget the messages; the title and model stay. */
  clear(id: string): Chat {
    return this.update(id, (c) => { [c.messages, c.summary] = [[], null]; });
  }

  delete(id: string): void {
    fs.rmSync(this.#path(this.get(id).id));
  }

  #path(id: string): string { return join(this.#dir, `${id}.json`); }

  #read(id: string): Chat | null {
    try {
      const data = readJson(this.#path(id));
      return isObject(data) && data["id"] === id && Array.isArray(data["messages"]) ? (data as unknown as Chat) : null; // written by this class
    } catch {
      return null;
    }
  }
}

function oneLine(text: unknown): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}
