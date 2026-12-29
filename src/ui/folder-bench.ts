// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import type { Env } from "../exec.ts";
import type { ToolDefinition } from "../agent/toolbox.ts";
import { type Json, isObject } from "../parse.ts";
import { fence } from "../untrusted.ts";
import type { HelperAnswer, ReadStep } from "./chats.ts";
import { type OpenFolders, withoutKeys } from "./folders.ts";
import type { EventSink } from "./http.ts";
import { type OwnCommand, SAFE_COMMANDS, SHELL, checkOwn, describeCommands, runOwn, runSafe } from "./safe-commands.ts";

/** One request that a model wrote in its text, when it calls no tools. */
export interface FileRequest { kind: "file"; name: string; args: Json }

export const MAX_LOOKS = 40;
const [MIN_PART, MAX_PART] = [2000, 24_000];
const TAG = /<files-(list|find|read|run)(?:\s+(?:part|name)="(\w{1,40})")?\s*>([^<>]{0,500})<\/files-(?:list|find|read|run)>/;
/** From this many tokens of memory on, a model also sees the code of the commands. */
const ROOM_FOR_CODE = 64_000;
export const seesCode = (contextTokens: number): boolean => contextTokens >= ROOM_FOR_CODE;
const OWN_TAG = /<files-own((?:\s+\w+="[^"]{0,400}")*)\s*>([^]{1,2100}?)<\/files-own>/;
const LONGEST_TAG = 4000;

/** Takes the requests for files out of streamed text; what the user sees is the text around them. */
export class FileRequestFilter {
  readonly found: FileRequest[] = [];
  #pending = "";

  feed(piece: string): string {
    this.#pending += piece;
    let out = "";
    for (let tag = first(this.#pending); tag !== null; tag = first(this.#pending)) {
      const [all, what, part, inner = ""] = tag;
      if (all.startsWith("<files-own")) this.found.push({ kind: "file", name: "run_own_command", args: ownOf(what ?? "", part ?? "") });
      else this.found.push(what === "run" ? { kind: "file", name: "run_command", args: { name: part ?? "", path: inner.trim() } } : { kind: "file", name: `${what}_files`, args: what === "find" ? { words: inner.trim() } : { path: inner.trim(), ...(part === undefined ? {} : { part: Number(part) }) } });
      out += this.#pending.slice(0, tag.index);
      this.#pending = this.#pending.slice(tag.index + all.length);
    }
    // A tag may still be on its way.
    const begun = this.#pending.indexOf("<files-");
    const open = begun >= 0 && this.#pending.length - begun < LONGEST_TAG ? begun : (/<(?:f(?:i(?:l(?:es?)?)?)?)?$/.exec(this.#pending)?.index ?? -1);
    const keep = open >= 0 && this.#pending.length - open < LONGEST_TAG ? open : this.#pending.length;
    out += this.#pending.slice(0, keep);
    this.#pending = this.#pending.slice(keep);
    return out;
  }

  flush(): string {
    const rest = this.#pending;
    this.#pending = "";
    return rest;
  }
}

/** The first request in a text, of either kind. */
function first(text: string): RegExpExecArray | null {
  const [a, b] = [TAG.exec(text), OWN_TAG.exec(text)];
  return a === null || (b !== null && b.index < a.index) ? b : a;
}

function ownOf(attributes: string, command: string): Json {
  const said = Object.fromEntries([...attributes.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  return { command, description: said["for"] ?? "", action: said["does"] ?? "", path: said["folder"] ?? "", takes_risk: said["risk"] === "accepted" };
}

export const fileRequestAsWritten = ({ name, args }: FileRequest): string => {
  if (name === "run_own_command") return `<files-own folder="${args["path"]}" for="${args["description"]}" does="${args["action"]}"${args["takes_risk"] === true ? ' risk="accepted"' : ""}>${args["command"]}</files-own>`;
  if (name === "run_command") return `<files-run name="${args["name"]}">${args["path"]}</files-run>`;
  const what = name.replace("_files", "");
  return `<files-${what}${args["part"] === undefined ? "" : ` part="${args["part"]}"`}>${args["words"] ?? args["path"]}</files-${what}>`;
};

export interface BenchOptions {
  env: Env;
  home: string;
  signal: AbortSignal;
  withCode: boolean;
  /** shows the user a command that the model wrote. @returns whether it may run */
  allow: (command: OwnCommand) => Promise<boolean>;
}

/**
 * All that an Agent reply can use: looking into the folders the user opened. No other tool is here, whatever is turned on for Chat, so
 * text in a file has nothing to turn against the user: no tool sends or writes, and and a command that is not the harness's own passes the user, or a model the user's list trusts.
 */
export class FolderBench {
  readonly steps: ReadStep[] = [];
  readonly answers: HelperAnswer[] = [];
  readonly definitions: ToolDefinition[];
  readonly #folders: OpenFolders;
  readonly #events: EventSink;
  readonly #part: number;
  readonly #o: BenchOptions;
  #room: number;
  #looks = 0;
  #seen = "";

  /**
   * @param room the characters that all results together may fill
   * @param o.env for commands, without keys (I5); o.home where commands that need no folder run; o.withCode the model sees their code
   */
  constructor(folders: OpenFolders, room: number, events: EventSink, o: BenchOptions) {
    [this.#folders, this.#room, this.#events, this.#o] = [folders, room, events, o];
    this.#part = Math.min(MAX_PART, Math.max(MIN_PART, Math.floor(room / 4)));
    const text = (description: string): Json => ({ type: "string", description });
    const tool = (name: string, description: string, properties: Json, required: string[]): ToolDefinition => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    this.definitions = [
      tool("list_files", "List what is in one folder.", { path: text("the folder, beginning with the name of an open folder") }, ["path"]),
      tool("find_files", "Find files by words in their name, and lines in plain text files that hold the words.", { words: { type: "string" } }, ["words"]),
      tool("read_files", "Read one file: a PDF, a document, a table or text. A long file comes in parts.", { path: text("the file, beginning with the name of an open folder"), part: { type: "integer", description: "which part, from 1" } }, ["path"]),
      tool("run_command", `Run one of these commands. They only look.\n${describeCommands(o.withCode).join("\n")}`, { name: { type: "string", enum: SAFE_COMMANDS.map((c) => c.name) }, path: text("the folder, for a command that needs one") }, ["name"]),
      tool("run_own_command", "The way out: a command of your own, only when nothing above can do it. Nobody checked it, so you must take the risk, and the user may say no.", {
        command: text(`for ${SHELL}`), description: text("what it is for, in plain words for the user"), action: text("what exactly it does, and what it changes"),
        path: text("the open folder it starts in: do not name it again in the command"), takes_risk: { type: "boolean", description: "true: you checked the command and take the risk" } }, ["command", "description", "action", "takes_risk"]),
    ];
  }

  get more(): boolean { return this.#looks < MAX_LOOKS && this.#room > 0; }

  /** What the model was shown in this reply. */
  get seen(): string { return this.#seen; }

  async run(calls: readonly { name: string; arguments: unknown }[]): Promise<string[]> {
    const out: string[] = [];
    for (const c of calls) out.push(await this.#look(c.name, argsOf(c.arguments)));
    return out;
  }

  /** The same for requests a model wrote in its text. @returns one message with every result */
  async answer(requests: readonly FileRequest[]): Promise<string> {
    const out: string[] = [];
    for (const r of requests) out.push(await this.#look(r.name, r.args));
    return `${out.join("\n\n")}\n\n${this.more ? "Ask for more in the same way, or answer the user now. Do not repeat what you already wrote." : "You cannot look at more files in this reply. Answer the user now with what you have, and say what you did not look at."}`;
  }

  async #look(name: string, args: Json | null): Promise<string> {
    const what = String(args?.["path"] ?? args?.["words"] ?? "").slice(0, 300);
    const command = SAFE_COMMANDS.find((c) => c.name === args?.["name"]);
    const note = (ok: boolean, target = what): void => {
      const step = { tool: ["list_files", "find_files", "read_files", "run_command", "run_own_command"].includes(name) ? name : "files", target: target.slice(0, 160), ok };
      this.steps.push(step);
      this.#events.event("read", step);
    };
    const refuse = (why: string): string => {
      note(false);
      return fence(`error: ${why}`);
    };
    if (args === null) return refuse("the arguments must be one JSON object");
    if (!this.more) return refuse("no more files in this reply; answer with what you have");
    this.#looks += 1;
    try {
      let [shown, target] = ["", what];
      if (name === "list_files") shown = this.#folders.list(what);
      else if (name === "find_files") shown = this.#folders.find(what);
      else if (name === "read_files") ({ shown, path: target } = await this.#folders.read(what, Math.max(1, Math.floor(Number(args["part"] ?? 1)) || 1), this.#part));
      else if (name === "run_command") {
        const on = command?.onFolder === true ? this.#folders.files(what) : { path: "", cwd: this.#o.home, files: [] };
        target = [String(args["name"] ?? "").replaceAll("_", " "), on.path].filter(Boolean).join(" in ");
        shown = `${target}:\n${await runSafe(String(args["name"] ?? ""), on, this.#o.env, this.#o.signal)}`;
      } else if (name === "run_own_command") {
        const own = checkOwn({ command: String(args["command"] ?? ""), description: String(args["description"] ?? ""), action: String(args["action"] ?? ""), path: what, risk: args["takes_risk"] === true });
        const cwd = this.#folders.place(what);
        target = `its own command: ${own.command}`;
        if (!(await this.#o.allow(own)) || this.#o.signal.aborted) {
          note(false, target);
          return fence("error: the user said no to this command. Do not ask for it again; go on without it");
        }
        shown = withoutKeys(await runOwn(own, cwd, this.#o.env, this.#o.signal));
      } else return refuse(`there is no tool ${JSON.stringify(name.slice(0, 40))} here`);
      const text = shown.length > this.#room ? `${shown.slice(0, this.#room)}\n(cut here: no more fits)` : shown;
      this.#room -= text.length;
      this.#seen += `\n${text}`;
      note(true, target);
      return fence(text);
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      return refuse(error.message);
    }
  }
}

function argsOf(raw: unknown): Json | null {
  if (isObject(raw)) return raw;
  try {
    const value: unknown = JSON.parse(typeof raw === "string" && raw !== "" ? raw : "{}");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const NUMBER = /(?<![\p{L}\p{N}])\d[\d.,'\u00a0\u202f ]*\d(?![\p{L}\p{N}])/gu;
const QUOTE = /[“"„«]([^“”"„«»\n]{12,300})[”"“»]/g;
const digits = (s: string): string => s.replace(/\D/g, "");
const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The numbers and quotes of an answer that are not in what the model was shown, or in the user's question. It may have worked them
 * out, a sum for example, or made them up: the user is told either way.
 */
export function notInSources(answer: string, sources: string): string[] {
  const known = new Set((sources.match(/\d[\d.,'\u00a0\u202f ]*/g) ?? []).flatMap((n) => [digits(n), ...n.split(/\s+/).map(digits)]));
  const words = plain(sources);
  const text = answer.replace(/```[^]*?```/g, (code) => code.replaceAll("`", ""));
  const numbers = (text.match(NUMBER) ?? []).map((n) => n.trim()).filter((n) => digits(n).length >= 3 && !known.has(digits(n)) && !n.split(/\s+/).every((p) => digits(p).length < 3 || known.has(digits(p))));
  const quotes = [...text.matchAll(QUOTE)].map((m) => m[1]!).filter((q) => !words.includes(plain(q))).map((q) => `“${q.length > 60 ? `${q.slice(0, 60).trimEnd()}…` : q}”`);
  return [...new Set([...numbers, ...quotes])].slice(0, 12);
}
