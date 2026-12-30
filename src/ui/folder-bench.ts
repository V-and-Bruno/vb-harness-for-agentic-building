// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import type { Env } from "../exec.ts";
import type { ToolSet } from "../addons/tools.ts";
import type { ToolDefinition } from "../agent/toolbox.ts";
import { type Json, isObject } from "../parse.ts";
import { fence } from "../untrusted.ts";
import type { HelperAnswer, ReadStep } from "./chats.ts";
import type { Draft } from "./changes.ts";
import { type FolderPlace, type OpenFolders, folderToOpen, locate, withoutKeys } from "./folders.ts";
import type { EventSink } from "./http.ts";
import { type OwnCommand, SAFE_COMMANDS, SHELL, checkOwn, describeCommands, runOwn, runSafe } from "./safe-commands.ts";

/** One request that a model wrote in its text, when it calls no tools. */
export interface FileRequest { kind: "file"; name: string; args: Json }

export const MAX_LOOKS = 40;
const [MIN_PART, MAX_PART] = [2000, 24_000];
const TAG = /<files-(list|find|read|run|locate|open|tool)(?:\s+(?:part|name)="(\w{1,80})")?\s*>([^<>]{0,2500})<\/files-(?:list|find|read|run|locate|open|tool)>/;
/** From this many tokens of memory on, a model also sees the code of the commands. */
const ROOM_FOR_CODE = 64_000;
export const seesCode = (contextTokens: number): boolean => contextTokens >= ROOM_FOR_CODE;
const OWN_TAG = /<files-own((?:\s+\w+="[^"]{0,400}")*)\s*>([^]{1,2100}?)<\/files-own>/;
const LONGEST_TAG = 4000;
/** Requests for the list of changes; the new text of a file can be long. */
const WISH_TAG = /<files-(move|bin|make|change|leave)(?:\s+path="([^"\n]{1,400})")?\s*>([^]*?)<\/files-\1>/;
const LONGEST_WISH = 420_000;
/** An edit that has all but its last tag. */
const WHOLE_EDIT = /<files-change\s+path="([^"\n]{1,400})"\s*>(\s*<{4,}[^\n]*\n[^]*?={4,}[^\n]*\n[^]*?>{4,})[ \t]*(?=\n|$)/;
const CUT_OFF = /<files-(list|find|read|run|locate|open|tool|own|move|bin|make|change|leave)\b[^>\n]*(?:>|$)/;
const EDIT = /^\s*<{4,}[^\n]*\n([^]*?)\n?={4,}[^\n]*\n([^]*?)\n?>{4,}\s*$/;

/** Takes the requests for files out of streamed text; what the user sees is the text around them. */
// What some models leave of their own way to call tools: <|name|> with either kind of bar.
const LEFTOVER = /<\/?[|\uFF5C][^<>\n|\uFF5C]{1,30}[|\uFF5C][^<>\n]{0,40}>/g;
const LEFTOVER_BEGUN = /<\/?(?:[|\uFF5C][^<>\n]{0,72})?$/;

/** How a request for an add-on's tool is called when the model wrote it in its text. */
const ADDON_TOOL = "addon_tool";

export class FileRequestFilter {
  readonly found: FileRequest[] = [];
  #pending = "";

  feed(piece: string): string {
    this.#pending += piece;
    let out = "";
    for (let tag = first(this.#pending); tag !== null; tag = first(this.#pending)) {
      const [all, what, part, inner = ""] = tag;
      const wish = WISH_TAG.exec(all);
      if (wish !== null && wish.index === 0) this.found.push({ kind: "file", name: `${what}_files`, args: wishOf(what!, part ?? "", inner) });
      else if (all.startsWith("<files-own")) this.found.push({ kind: "file", name: "run_own_command", args: ownOf(what ?? "", part ?? "") });
      else if (what === "tool") this.found.push({ kind: "file", name: ADDON_TOOL, args: { name: part ?? "", inputs: inner.trim() } });
      else this.found.push(what === "run" ? { kind: "file", name: "run_command", args: { name: part ?? "", path: inner.trim() } } : { kind: "file", name: `${what}_files`, args: what === "find" || what === "locate" ? { words: inner.trim() } : { path: inner.trim(), ...(part === undefined ? {} : { part: Number(part) }) } });
      out += this.#pending.slice(0, tag.index);
      this.#pending = this.#pending.slice(tag.index + all.length);
    }
    // A tag may still be on its way.
    const begun = this.#pending.indexOf("<files-");
    const most = /^<files-(?:move|bin|make|change|leave)\b/.test(this.#pending.slice(Math.max(0, begun))) ? LONGEST_WISH : LONGEST_TAG;
    const open = begun >= 0 && this.#pending.length - begun < most ? begun : (/<(?:f(?:i(?:l(?:es?)?)?)?)?$/.exec(this.#pending)?.index ?? -1);
    const cut = LEFTOVER_BEGUN.exec(this.#pending)?.index ?? this.#pending.length;
    const keep = Math.min(cut, open >= 0 && this.#pending.length - open < most ? open : this.#pending.length);
    out += this.#pending.slice(0, keep);
    this.#pending = this.#pending.slice(keep);
    return out.replace(LEFTOVER, "");
  }

  /** The end of a reply. A request without its last tag is never shown as text: an edit that is whole counts, any other is asked for again. */
  flush(): string {
    const rest = this.#pending.replace(LEFTOVER, "");
    this.#pending = "";
    const edit = WHOLE_EDIT.exec(rest);
    if (edit !== null) {
      this.found.push({ kind: "file", name: "change_files", args: wishOf("change", edit[1]!, edit[2]!) });
      return `${rest.slice(0, edit.index)}${rest.slice(edit.index + edit[0].length)}`;
    }
    const cut = CUT_OFF.exec(rest);
    if (cut === null) return rest;
    this.found.push({ kind: "file", name: cut[1] === "run" ? "run_command" : cut[1] === "own" ? "run_own_command" : cut[1] === "tool" ? ADDON_TOOL : `${cut[1]}_files`, args: { unfinished: true } });
    return rest.slice(0, cut.index);
  }
}

/** The first request in a text, of any kind. */
function first(text: string): RegExpExecArray | null {
  return [TAG, OWN_TAG, WISH_TAG].map((t) => t.exec(text)).reduce((a, b) => (a === null || (b !== null && b.index < a.index) ? b : a));
}

/** What a model wrote between the tags of a change, as the tools take it. */
function wishOf(what: string, path: string, inner: string): Json {
  const lines = inner.split("\n").map((l) => l.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
  if (what === "move") return { moves: lines.map((l) => { const [from = "", to = ""] = l.split(/\s*(?:->|→|=>)\s*/); return { from, to }; }) };
  if (what === "make") return { path, text: inner };
  const edit = EDIT.exec(inner);
  if (what === "change") return { path, find: edit?.[1] ?? "", replace: edit?.[2] ?? "" };
  return { paths: lines };
}

function ownOf(attributes: string, command: string): Json {
  const said = Object.fromEntries([...attributes.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  return { command, description: said["for"] ?? "", action: said["does"] ?? "", path: said["folder"] ?? "", takes_risk: said["risk"] === "accepted" };
}

export const fileRequestAsWritten = ({ name, args }: FileRequest): string => {
  if (name === "run_own_command") return `<files-own folder="${args["path"]}" for="${args["description"]}" does="${args["action"]}"${args["takes_risk"] === true ? ' risk="accepted"' : ""}>${args["command"]}</files-own>`;
  if (name === ADDON_TOOL) return `<files-tool name="${args["name"]}">${args["inputs"]}</files-tool>`;
  if (name === "run_command") return `<files-run name="${args["name"]}">${args["path"]}</files-run>`;
  const what = name.replace("_files", "");
  if (what === "move") return `<files-move>\n${(args["moves"] as Json[]).map((m) => `${m["from"]} -> ${m["to"]}`).join("\n")}\n</files-move>`;
  if (what === "bin" || what === "leave") return `<files-${what}>\n${(args["paths"] as string[]).join("\n")}\n</files-${what}>`;
  if (what === "make") return `<files-make path="${args["path"]}">${args["text"]}</files-make>`;
  if (what === "change") return `<files-change path="${args["path"]}">\n<<<<\n${args["find"]}\n====\n${args["replace"]}\n>>>>\n</files-change>`;
  return `<files-${what}${args["part"] === undefined ? "" : ` part="${args["part"]}"`}>${args["words"] ?? args["path"]}</files-${what}>`;
};

const WISHES = ["move_files", "bin_files", "make_files", "change_files", "leave_files"];

export interface BenchOptions {
  env: Env;
  home: string;
  signal: AbortSignal;
  /** the list of changes that this reply makes */
  draft: Draft;
  /** the user's own words, for numbers that come from them */
  question: string;
  withCode: boolean;
  /**
   * Shows the user a command that the model wrote. @returns whether it may run
   * @param untouched nothing came back to the model in this reply yet, so no file can have asked for the command
   */
  allow: (command: OwnCommand, untouched: boolean) => Promise<boolean>;
  /** the tools of the user's add-ons, which only read */
  addons?: ToolSet;
  /** Reaching outside of the open folders. open asks the user, always, and remembers their yes for this chat. */
  outside?: { place: FolderPlace; open: (folder: string, why: string) => Promise<boolean> };
}

/**
 * All that an Agent reply can use: looking into the folders the user opened, and the reading tools of their add-ons. No other tool is
 * here, whatever is turned on for Chat, so text in a file has nothing to turn against the user: no tool writes, and none sends free words anywhere without the user's yes (addons/tools.ts). A change only goes on a list that the user decides on, and a command that is not the harness's own passes the user, always once the model has seen anything of a file.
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
      tool("locate_files", "Find where something is outside the open folders, by words of its name. It gives places, not what is in them.", { words: { type: "string" } }, ["words"]),
      tool("open_files", "Ask the user to open a place outside the open folders, so that you can read there.", { path: text("the place, as locate_files gave it"), why: text("what you need it for, in a few plain words") }, ["path"]),
      tool("move_files", "Put files on the list to get another name or place. New folders are made by themselves.", { moves: { type: "array", items: { type: "object", properties: { from: text("the file"), to: text("its whole new path, beginning with an open folder, with the same ending") }, required: ["from", "to"] } } }, ["moves"]),
      tool("bin_files", "Put files on the list to go to the bin, from where the user can get them back.", { paths: { type: "array", items: { type: "string" } } }, ["paths"]),
      tool("make_files", "Put a new text file on the list, such as a summary (.md) or a table (.csv).", { path: text("the new file, beginning with an open folder"), text: text("all that is in it") }, ["path", "text"]),
      tool("change_files", "Put a change to one place of a text file on the list.", { path: text("the file"), find: text("the text to replace, copied exactly, and there only once"), replace: text("the new text") }, ["path", "find", "replace"]),
      tool("leave_files", "Take files off the list again.", { paths: { type: "array", items: { type: "string" } } }, ["paths"]),
      tool("run_command", `Run one of these commands. They only look.\n${describeCommands(o.withCode).join("\n")}`, { name: { type: "string", enum: SAFE_COMMANDS.map((c) => c.name) }, path: text("the folder, for a command that needs one") }, ["name"]),
      tool("run_own_command", "The way out: a command of your own, only when nothing above can do it. Nobody checked it, so you must take the risk, and the user may say no.", {
        command: text(`for ${SHELL}`), description: text("what it is for, in plain words for the user"), action: text("what exactly it does, and what it changes"),
        path: text("the open folder it starts in: do not name it again in the command"), takes_risk: { type: "boolean", description: "true: you checked the command and take the risk" } }, ["command", "description", "action", "takes_risk"]),
      ...(o.addons?.definitions ?? []),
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

  #outside(): NonNullable<BenchOptions["outside"]> {
    if (this.#o.outside === undefined) throw new ParseError("nothing outside the open folders can be reached here");
    return this.#o.outside;
  }

  async #look(name: string, args: Json | null): Promise<string> {
    const paths = Array.isArray(args?.["paths"]) ? args["paths"].map(String) : [];
    const moves = Array.isArray(args?.["moves"]) ? args["moves"].filter(isObject).map((m) => ({ from: String(m["from"] ?? ""), to: String(m["to"] ?? "") })) : [];
    const many = paths.length + moves.length;
    const what = many > 1 ? `${many} files` : String(args?.["path"] ?? args?.["words"] ?? paths[0] ?? moves[0]?.from ?? "").slice(0, 300);
    const command = SAFE_COMMANDS.find((c) => c.name === args?.["name"]);
    const note = (ok: boolean, target = what): void => {
      const step = { tool: ["list_files", "find_files", "read_files", "locate_files", "open_files", "run_command", "run_own_command", ...WISHES].includes(name) ? name : "files", target: target.slice(0, 160), ok };
      this.steps.push(step);
      this.#events.event("read", step);
    };
    const refuse = (why: string): string => {
      note(false);
      return fence(`error: ${why}`);
    };
    if (args === null) return refuse("the arguments must be one JSON object");
    if (args["unfinished"] === true) return refuse("this request had no closing tag, so nothing was done. Write it again, whole");
    if (!this.more) return refuse("no more files in this reply; answer with what you have");
    this.#looks += 1;
    const offered = this.#o.addons?.find(name === ADDON_TOOL ? String(args["name"] ?? "") : name);
    if (offered !== undefined) {
      const { ok, text } = await this.#o.addons!.call(offered, name === ADDON_TOOL ? argsOf(args["inputs"]) : args);
      const shown = text.slice(0, this.#room);
      this.#room -= shown.length;
      if (ok) this.#seen += `\n${shown}`;
      const step = { tool: "addon", target: `${offered.addon}: ${offered.tool.name}`, ok };
      this.steps.push(step);
      this.#events.event("read", step);
      return fence(shown);
    }
    try {
      let [shown, target] = ["", what];
      if (name === "list_files") shown = this.#folders.list(what);
      else if (name === "find_files") shown = this.#folders.find(what);
      else if (name === "read_files") ({ shown, path: target } = await this.#folders.read(what, Math.max(1, Math.floor(Number(args["part"] ?? 1)) || 1), this.#part));
      else if (name === "locate_files") shown = locate(what, this.#outside().place);
      else if (name === "open_files") {
        const { place, open } = this.#outside();
        const real = folderToOpen(what, place);
        target = real;
        if (!this.#folders.holds(real)) {
          if (this.#folders.isFull) throw new ParseError("no more folders can be opened in this chat: tell the user which one you need");
          if (!(await open(real, String(args["why"] ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 200))) || this.#o.signal.aborted) {
            note(false, target);
            return fence("error: the user did not open it. Do not ask for it again; go on without it");
          }
        }
        shown = `The user opened it. It is called ${JSON.stringify(this.#folders.open(real))} from now on: begin paths with that name.`;
      } else if (WISHES.includes(name)) {
        const { draft, question } = this.#o;
        const sources = `${question}\n${this.#seen}`;
        shown = name === "move_files" ? await draft.move(moves) : name === "bin_files" ? await draft.bin(paths) : name === "leave_files" ? draft.leave(paths)
          : name === "make_files" ? draft.make(what, String(args["text"] ?? ""), sources) : await draft.change(what, String(args["find"] ?? ""), String(args["replace"] ?? ""), sources);
        note(true);
        return shown; // the harness's own words: no file's
      } else if (name === "run_command") {
        const on = command?.onFolder === true ? this.#folders.files(what) : { path: "", cwd: this.#o.home, files: [] };
        target = [String(args["name"] ?? "").replaceAll("_", " "), on.path].filter(Boolean).join(" in ");
        shown = `${target}:\n${await runSafe(String(args["name"] ?? ""), on, this.#o.env, this.#o.signal)}`;
      } else if (name === "run_own_command") {
        const own = checkOwn({ command: String(args["command"] ?? ""), description: String(args["description"] ?? ""), action: String(args["action"] ?? ""), path: what, risk: args["takes_risk"] === true });
        const cwd = this.#folders.place(what);
        target = `its own command: ${own.command}`;
        if (!(await this.#o.allow(own, this.steps.length === 0)) || this.#o.signal.aborted) {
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

const UNIT = "(?:\\s?(?:[A-Z]{3}|[\u20AC$\u00A3]))?";
const SUM = new RegExp(`((?:[\u20AC$\u00A3]?\\d[\\d.,]*${UNIT}\\s*[-+\u2212\u2013]\\s*)+[\u20AC$\u00A3]?\\d[\\d.,]*)${UNIT}\\s*=\\s*(?:[A-Z]{3}\\s?|[\u20AC$\u00A3])?(\\d[\\d.,]*\\d|\\d)`, "g");
/** 1.250,50 and 1,250.50 are the same number; one or two digits after the last sign are cents. */
const valueOf = (n: string): number => {
  const cents = /[.,](\d{1,2})$/.exec(n);
  return Number(`${digits(cents === null ? n : n.slice(0, cents.index))}.${cents?.[1] ?? "0"}`);
};

/**
 * The numbers and quotes of an answer that are not in what the model was shown, or in the user's question. It may have worked them
 * out, a sum for example, or made them up: the user is told either way.
 */
export function notInSources(answer: string, sources: string): string[] {
  const known = new Set((sources.match(/\d[\d.,'\u00a0\u202f ]*/g) ?? []).flatMap((n) => [digits(n), ...n.split(/\s+/).map(digits)]));
  const words = plain(sources);
  const text = answer.replace(/```[^]*?```/g, (code) => code.replaceAll("`", ""));
  const numbers = (text.match(NUMBER) ?? []).map((n) => n.trim()).filter((n) => digits(n).length >= 3 && !known.has(digits(n)) && !n.split(/\s+/).every((p) => digits(p).length < 3 || known.has(digits(p))));
  // A sum that the answer writes out with numbers from the sources, and that is right, needs no second look.
  for (const [, parts = "", total = ""] of text.replaceAll(/[*_`]/g, "").matchAll(SUM)) {
    const terms = [...parts.matchAll(/([-\u2212\u2013+]?)\s*(\d[\d.,]*)/g)].map((m) => ({ minus: m[1] !== "" && m[1] !== "+", n: m[2]! }));
    const isRight = Math.abs(terms.reduce((sum, t) => sum + (t.minus ? -1 : 1) * valueOf(t.n), 0) - valueOf(total)) < 0.005;
    if (isRight && terms.every((t) => known.has(digits(t.n)))) for (const [i, n] of [...numbers.entries()].reverse()) if (digits(n) === digits(total)) numbers.splice(i, 1);
  }
  const quotes = [...text.matchAll(QUOTE)].map((m) => m[1]!).filter((q) => !words.includes(plain(q))).map((q) => `“${q.length > 60 ? `${q.slice(0, 60).trimEnd()}…` : q}”`);
  return [...new Set([...numbers, ...quotes])].slice(0, 12);
}
