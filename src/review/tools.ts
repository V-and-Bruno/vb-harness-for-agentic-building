// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { parseArguments } from "../agent/session.ts";
import { PathError, ParseError } from "../errors.ts";
import { type Retriever, formatLookup } from "../evidence/retrieve.ts";
import { isFile } from "../fsx.ts";
import type { Client } from "../model/client.ts";
import type { Role } from "../model/profiles.ts";
import type { ChatMessage } from "../model/wire.ts";
import { type Json, isObject } from "../parse.ts";
import type { RepoMap } from "../repo/map.ts";
import { normalizePath, resolveInWorktree } from "../repo/paths.ts";
import { READ_FILE_BYTES, numberedRange } from "../repo/read.ts";
import { linesOf } from "../text.ts";
import { fence } from "../untrusted.ts";

const MAX_LINES = 120;
const MAX_SYMBOL_FILES = 3;

export interface FetchOptions {
  root: string;
  protectedPaths: readonly string[];
  map: RepoMap | null;
  retriever: Retriever | null;
}

/**
 * Read-only tools for the verifier and the challenge (DESIGN.md 8.1): read_file and find_symbol over the worktree,
 * guarded by I2, and lookup_docs over the evidence. Every result is fenced (I9). The code a tool returned is kept, so
 * the gate can check quotes against everything the model saw.
 */
export class FetchTools {
  /** lookups made so far */
  calls = 0;
  /** code returned so far, by file */
  readonly seen = new Map<string, string>();
  readonly #o: FetchOptions;

  constructor(options: FetchOptions) {
    this.#o = options;
  }

  /** @returns OpenAI tool definitions */
  definitions(): Json[] {
    const tool = (name: string, description: string, properties: Json, required = Object.keys(properties)): Json =>
      ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    const docs = tool("lookup_docs", "Search the official framework documentation for the version the code uses. Pass a short query such as an API name or directive, not a URL.",
      { query: { type: "string" }, latest: { type: "boolean" } }, ["query"]);
    return [
      tool("read_file", `Read lines of a file in the repository, to check code a claim depends on. At most ${MAX_LINES} lines per call.`,
        { path: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" } }),
      tool("find_symbol", "Find where a type, function, component or constant is exported, and show its declaration.", { name: { type: "string" } }),
      ...(this.#o.retriever === null ? [] : [docs]),
    ];
  }

  /**
   * Run one tool call. Unknown tools and bad arguments get an error text, never an exception.
   * @returns the fenced result
   */
  call(name: string, args: Json): string {
    this.calls += 1;
    const text = (key: string): string => (typeof args[key] === "string" ? args[key].trim() : "");
    switch (name) {
      case "read_file": return fence(this.#read(text("path"), Number(args["start_line"]) || 1, Number(args["end_line"]) || 1));
      case "find_symbol": return fence(this.#symbol(text("name")));
      case "lookup_docs": return fence(this.#docs(text("query"), args["latest"] === true));
      default: return fence(`error: unknown tool ${JSON.stringify(name.slice(0, 40))}`);
    }
  }

  #read(path: string, start: number, end: number): string {
    let full: string;
    try {
      full = resolveInWorktree(this.#o.root, path, this.#o.protectedPaths);
    } catch (error) {
      if (error instanceof PathError) return `error: ${error.message}`;
      throw error;
    }
    if (!isFile(full)) return `error: ${path} does not exist`;
    const { size } = fs.statSync(full);
    if (size > READ_FILE_BYTES) return `error: ${path} is ${Math.floor(size / 1024)} KB; read_file opens files up to ${READ_FILE_BYTES / 1024 / 1024} MB`;
    const lines = linesOf(fs.readFileSync(full, "utf8"));
    const from = Math.max(Math.trunc(start), 1);
    if (from > lines.length) return `error: ${path} has ${lines.length} lines`;
    const { rows, last } = numberedRange(lines, from, Math.min(Math.max(Math.trunc(end), from), from + MAX_LINES - 1));
    this.#keep(normalizePath(path), lines.slice(from - 1, last).join("\n"));
    return [`${path} lines ${from}-${last} of ${lines.length}:`, ...rows].join("\n");
  }

  #symbol(name: string): string {
    if (!/^[A-Za-z_$][\w$]{0,80}$/.test(name)) return "error: no symbol name given";
    const { map } = this.#o;
    if (map === null) return "error: no context map";
    const found = map.findSymbol(name).slice(0, MAX_SYMBOL_FILES).flatMap((file) => {
      const signature = map.signature(file);
      if (signature !== null) this.#keep(file, signature);
      return signature ?? [];
    });
    return found.length === 0 ? `${name}: not exported by any file in the repository` : found.join("\n\n");
  }

  #docs(query: string, latest: boolean): string {
    return this.#o.retriever === null ? "error: no documentation source is configured" : formatLookup(this.#o.retriever.lookup(query, latest));
  }

  #keep(file: string, code: string): void {
    const before = this.seen.get(file);
    this.seen.set(file, before === undefined ? code : `${before}\n${code}`);
  }
}

const GO_ON = "Continue: call another tool if you still need evidence, or reply with ";
const EMULATED = `You can look things up. To call a tool, reply with only {"lookup": {"tool": "<name>", "args": {...}}}. When you have the evidence you need, reply with only {"done": true}.
Tools:
`;

export interface ResearchOptions { client: Client; role: Role; system: string; user: string; label: string; tools: FetchTools; maxCalls: number }

/**
 * The research conversation: the model may call tools up to maxCalls times. Profiles without native tool calls use a
 * JSON reply protocol instead (DESIGN.md 8.1).
 * @returns the conversation so far, ending in a reply of the model, ready for the question that asks for the verdict
 * @throws ModelOutputError, ContextOverflowError, ModelUnavailableError
 */
export async function research(o: ResearchOptions): Promise<ChatMessage[]> {
  const { toolCalls } = await o.client.capabilities(o.role);
  const history = o.maxCalls <= 0 ? [{ role: "user", content: o.user } satisfies ChatMessage] : await (toolCalls === "native" ? native(o) : emulated(o));
  return history.at(-1)?.role === "assistant" ? history : [...history, { role: "assistant", content: "DONE" }];
}

async function native({ client, role, system, user, label, tools, maxCalls }: ResearchOptions): Promise<ChatMessage[]> {
  const history: ChatMessage[] = [];
  let prompt = user;
  for (let used = 0; ;) {
    const c = await client.complete(role, { system, user: prompt, history }, { label: `${label}.research`, tools: tools.definitions() });
    history.push({ role: "user", content: prompt });
    const calls = c.toolCalls.flatMap((raw) => {
      const fn = raw["function"];
      return isObject(fn) && typeof fn["name"] === "string" ? [{ raw, name: fn["name"], ...parseArguments(fn["arguments"]) }] : [];
    });
    if (calls.length === 0) return [...history, { role: "assistant", content: c.text === "" ? "DONE" : c.text }];
    history.push({ role: "assistant", content: c.text, tool_calls: calls.map((call) => call.raw) });
    for (const { raw, name, args, bad } of calls) {
      const content = used >= maxCalls ? fence("error: lookup limit reached; answer with the evidence you have")
        : bad !== null ? fence(`error: invalid JSON in tool arguments (${bad}); pass a valid JSON object`) : tools.call(name, args);
      used += 1;
      history.push({ role: "tool", tool_call_id: String(raw["id"] ?? ""), content });
    }
    prompt = `${GO_ON}the single word DONE.`;
    if (used >= maxCalls) return [...history, { role: "user", content: prompt }];
  }
}

async function emulated({ client, role, system, user, label, tools, maxCalls }: ResearchOptions): Promise<ChatMessage[]> {
  const listing = tools.definitions().map((d) => {
    const fn = d["function"] as { name: string; description: string; parameters: { properties: Json } };
    return `- ${fn.name}(${Object.keys(fn.parameters.properties).join(", ")}): ${fn.description}`;
  });
  const history: ChatMessage[] = [];
  let prompt = user;
  for (let i = 0; i < maxCalls; i += 1) {
    const c = await client.complete(role, { system: `${system}\n\n${EMULATED}${listing.join("\n")}`, user: prompt, history }, { label: `${label}.research`, parser: lookupRequest });
    history.push({ role: "user", content: prompt }, { role: "assistant", content: c.text });
    if (c.value === null) return history;
    prompt = `Tool result:\n${tools.call(c.value.tool, c.value.args)}\n\n${GO_ON}{"done": true}.`;
  }
  return [...history, { role: "user", content: prompt }];
}

/** @returns null for "done" */
function lookupRequest(raw: unknown): { tool: string; args: Json } | null {
  if (isObject(raw) && raw["done"] === true) return null;
  const lookup = isObject(raw) ? raw["lookup"] : undefined;
  if (lookup === undefined) throw new ParseError('expected {"lookup": ...} or {"done": true}');
  if (!isObject(lookup) || typeof lookup["tool"] !== "string") throw new ParseError("lookup must be an object with a tool name");
  return { tool: lookup["tool"], args: isObject(lookup["args"]) ? lookup["args"] : {} };
}
