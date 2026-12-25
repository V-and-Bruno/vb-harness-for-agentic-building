// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { ToolDefinition } from "../agent/toolbox.ts";
import { ConfigError, ModelUnavailableError, ParseError, messageOf } from "../errors.ts";
import { FIGMA_READ, type FigmaTools } from "../figma/tools.ts";
import { type McpClient, type McpTool, mcpDefinition, mcpName } from "../mcp.ts";
import { type Json, isObject } from "../parse.ts";
import type { Skill, Skills } from "../skills.ts";
import { fence } from "../untrusted.ts";
import type { ChatTools } from "./chat-tools.ts";
import type { HelperAnswer, ReadStep } from "./chats.ts";
import type { EventSink } from "./http.ts";
import type { TextRequest } from "./requests.ts";

/** Other models one reply may ask, and tool-server calls it may make: each costs time, and maybe the user's plan. */
export const MAX_ASKS = 4;
const MAX_MCP_CALLS = 12;
const MAX_PAGE_ASKS = 8;
const MAX_DESIGN_READS = 8;
/** A model that got this many requests wrong is not asked for them again. */
const MAX_PAGE_FAILS = 2;
const ANSWER_CHARS = 24_000;

export interface Helper {
  /** the profile's name, which a model uses to ask it */
  name: string;
  ask(question: string): Promise<string>;
  /** whether the user lets this one see the Taskmaster page */
  trusted: boolean;
}

export interface PageAccess {
  /** leaves a request to change the page. @returns true when it was carried out at once, because the user trusts this model */
  change(ask: Json): boolean;
  /** missing when the model has the page already */
  read?: () => string;
  /** what the model is told about its changes */
  trusted: boolean;
}

export interface WorkbenchOptions {
  reading: ChatTools | null;
  mcp: readonly { client: McpClient; tools: readonly McpTool[] }[];
  helpers: readonly Helper[];
  skills: { store: Skills | null; on: readonly Skill[] };
  events: EventSink;
  /** the designs the user linked to in this chat, and the characters of them that fit */
  figma?: { tools: FigmaTools; room: number } | undefined;
  /** the Taskmaster page, for reminders and for models the user trusts */
  page?: PageAccess | undefined;
}

/**
 * Everything a chat reply can use besides the conversation: the project's files, the user's tool servers and skills, and
 * other models. What comes back is fenced (I9), except a skill: the user chose those instructions.
 */
export class Workbench {
  readonly steps: ReadStep[] = [];
  readonly answers: HelperAnswer[] = [];
  readonly definitions: ToolDefinition[];
  readonly #o: WorkbenchOptions;
  #asks = 0;
  #pageAsks = 0;
  #sawPage = false;
  #mcpCalls = 0;
  #designReads = 0;
  #designRoom: number;

  constructor(options: WorkbenchOptions) {
    this.#o = options;
    this.#designRoom = options.figma?.room ?? 0;
    const { reading, mcp, helpers, skills, page } = options;
    const tool = (name: string, description: string, properties: Json, required = Object.keys(properties)): ToolDefinition => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    this.definitions = [
      ...(reading?.definitions ?? []),
      ...(options.figma === undefined ? [] : [tool(FIGMA_READ.name, FIGMA_READ.description, FIGMA_READ.properties, [])]),
      ...(page === undefined ? [] : [tool("ask_page_change", page.trusted ? "Make one change to the user's Taskmaster page." : "Ask the user to allow one change to their Taskmaster page. Nothing changes until they approve it.", {
        action: { type: "string", enum: ["done", "add", "change", "remove"], description: "done: tick off a task" }, old: { type: "string", description: "done: the words of the task. change, remove: the exact text on the page, there only once. add: empty" },
        text: { type: "string", description: "add, change: the text to write. done, remove: empty" }, under: { type: "string", description: "add: the heading to add it under, or empty for the end" }, why: { type: "string" } })]),
      ...(page?.read === undefined ? [] : [tool("read_taskmaster", "Read the user's Taskmaster page: their tasks and notes, as they are now.", {})]),
      ...(helpers.length === 0 ? [] : [tool("ask_model", "Ask another model for help with one part of the work. It does not see this conversation: put everything it needs in the question.",
        { model: { type: "string", enum: helpers.map((h) => h.name) }, question: { type: "string" } })]),
      ...(skills.on.length === 0 ? [] : [tool("use_skill", "Read the instructions of a skill the user turned on.", { name: { type: "string", enum: skills.on.map((s) => s.name) } })]),
      ...mcp.flatMap(({ client, tools }) => tools.map((t) => mcpDefinition(client.server.name, t))),
    ];
  }

  /** Whether another call may be made in this reply. */
  get more(): boolean {
    const { reading, helpers, mcp, skills } = this.#o;
    return (reading?.more ?? false) || this.#moreDesign || (this.#o.page !== undefined && this.#pageAsks < MAX_PAGE_ASKS && this.steps.filter((s) => s.tool === "page" && !s.ok).length < MAX_PAGE_FAILS) || (helpers.length > 0 && this.#asks < MAX_ASKS) || (mcp.length > 0 && this.#mcpCalls < MAX_MCP_CALLS) || (skills.on.length > 0 && this.steps.length < MAX_MCP_CALLS);
  }

  get #moreDesign(): boolean { return this.#o.figma !== undefined && this.#designReads < MAX_DESIGN_READS && this.#designRoom > 0; }

  /** Run the calls of one reply: other models at the same time, the rest in order. A bad call gets an error text. */
  async run(calls: readonly { name: string; arguments: unknown }[]): Promise<string[]> {
    const asked = calls.map((c) => {
      const args = c.name === "ask_model" ? argsOf(c.arguments) : null;
      return args === null ? null : this.#ask(String(args["model"] ?? ""), String(args["question"] ?? ""));
    });
    const out: string[] = [];
    for (const [i, c] of calls.entries()) out.push(await (asked[i] ?? this.#call(c.name, c.arguments)));
    return out;
  }

  /** The same for requests a model wrote in its text. @returns one message with every result */
  async answer(requests: readonly TextRequest[]): Promise<string> {
    const parts = await Promise.all(requests.map(async (r) => (r.kind === "page" ? this.#askPage(r.ask) : r.kind === "page-read" ? this.#readPage() : r.kind === "ask" ? `Answer of ${r.name}:\n${await this.#ask(r.name, r.text)}` : this.#skill(r.name))));
    return `${parts.join("\n\n")}\n\nGo on with your reply to the user. Do not repeat what you already wrote.`;
  }

  async #ask(name: string, question: string): Promise<string> {
    const helper = this.#o.helpers.find((h) => h.name === name);
    if (helper === undefined) return fence(`error: there is no model ${JSON.stringify(name.slice(0, 40))} to ask; there are ${this.#o.helpers.map((h) => h.name).join(", ") || "none"}`);
    if (question.trim() === "") return fence("error: write the question");
    if (this.#sawPage && !helper.trusted) return fence("error: you have read the user's private page in this reply, so you cannot ask a model that the user did not trust with it");
    if (this.#asks >= MAX_ASKS) return fence("error: no more questions to other models in this reply; go on with what you have");
    const id = this.#asks;
    this.#asks += 1;
    const started = performance.now();
    this.#o.events.event("helper", { id, model: name, question, state: "running" });
    let entry: HelperAnswer;
    try {
      const answer = (await helper.ask(question)).trim().slice(0, ANSWER_CHARS);
      entry = { model: name, question, answer, ok: true, ms: 0 };
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      entry = { model: name, question, answer: messageOf(error), ok: false, ms: 0 };
    }
    entry.ms = Math.round(performance.now() - started);
    this.answers[id] = entry;
    this.#o.events.event("helper", { id, ...entry, state: entry.ok ? "done" : "failed" });
    return fence(entry.ok ? entry.answer : `error: ${entry.answer}`);
  }

  async #call(name: string, raw: unknown): Promise<string> {
    const args = argsOf(raw);
    if (name === "ask_model") return fence("error: the arguments must be one JSON object");
    if (name === "ask_page_change" && this.#o.page !== undefined) return args === null ? fence("error: the arguments must be one JSON object") : this.#askPage(args);
    if (name === "read_taskmaster" && this.#o.page?.read !== undefined) return this.#readPage();
    if (name === FIGMA_READ.name && this.#o.figma !== undefined) return this.#design(this.#o.figma.tools, args);
    if (name === "use_skill" && this.#o.skills.on.length > 0) return this.#skill(String(args?.["name"] ?? ""));
    for (const { client, tools } of this.#o.mcp) {
      const tool = tools.find((t) => mcpName(client.server.name, t.name) === name);
      if (tool !== undefined) return this.#mcp(client, tool.name, args);
    }
    const { reading } = this.#o;
    if (reading === null) return this.#step({ tool: name.slice(0, 40), target: "", ok: false }, `error: there is no tool ${JSON.stringify(name.slice(0, 40))} here`);
    const out = await reading.call(name, raw);
    const step = reading.steps.at(-1);
    if (step !== undefined) this.#note(step);
    return out;
  }

  async #design(figma: FigmaTools, args: Json | null): Promise<string> {
    const step = { tool: "figma", target: [args?.["node"], args?.["page"] == null ? null : `part ${String(args["page"])}`].filter((t) => t != null && t !== "").join(", ").slice(0, 80) || "from the start" };
    const refuse = (why: string): string => this.#step({ ...step, ok: false }, `error: ${why}`);
    if (args === null) return refuse("the arguments must be one JSON object");
    if (this.#sawPage) return refuse("you have read the user's private page in this reply, so nothing may go to Figma");
    if (!this.#moreDesign) return refuse("no more of the design fits in this reply; answer with what you have");
    this.#designReads += 1;
    try {
      const text = await figma.read(args);
      this.#designRoom -= text.length;
      return this.#step({ ...step, ok: true }, text);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return refuse(error.message);
    }
  }

  async #mcp(client: McpClient, tool: string, args: Json | null): Promise<string> {
    const step = { tool: "mcp", target: `${client.server.name}: ${tool}` };
    if (args === null) return this.#step({ ...step, ok: false }, "error: the arguments must be one JSON object");
    if (this.#sawPage) return this.#step({ ...step, ok: false }, "error: you have read the user's private page in this reply, so nothing may go to a tool server");
    if (this.#mcpCalls >= MAX_MCP_CALLS) return this.#step({ ...step, ok: false }, "error: no more calls to tool servers in this reply");
    this.#mcpCalls += 1;
    try {
      const { ok, text } = await client.call(tool, args);
      return this.#step({ ...step, ok }, text);
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      return this.#step({ ...step, ok: false }, `error: ${messageOf(error)}`);
    }
  }

  #askPage(ask: Json): string {
    const target = String(ask["text"] || ask["old"] || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (this.#pageAsks >= MAX_PAGE_ASKS) return this.#step({ tool: "page", target, ok: false }, "error: no more requests in this reply");
    // What the model believes is on the page may be old or made up, so it sees the page before it changes it.
    if (this.#o.page?.read !== undefined && !this.#sawPage) return `${this.#readPage()}\n\nThe page has NOT changed yet. Above is the page as it is now. Send your change again, with old text copied exactly from it, and say nothing about it before that.`;
    this.#pageAsks += 1;
    try {
      const done = this.#o.page?.change(ask) === true;
      return done ? this.#step({ tool: "page-changed", target, ok: true }, "Done: the page has this change now.") : this.#step({ tool: "page", target, ok: true }, "The request waits for the user's approval. The page has not changed.");
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      return this.#step({ tool: "page", target, ok: false }, `error: ${error.message}`);
    }
  }

  #readPage(): string {
    if (this.#pageAsks >= MAX_PAGE_ASKS) return this.#step({ tool: "page-read", target: "", ok: false }, "error: no more reading in this reply");
    this.#pageAsks += 1;
    this.#sawPage = true;
    return this.#step({ tool: "page-read", target: "Taskmaster", ok: true }, this.#o.page?.read?.() ?? "");
  }

  #skill(name: string): string {
    const text = this.#o.skills.on.some((s) => s.name === name) ? (this.#o.skills.store?.read(name) ?? null) : null;
    if (text === null) return this.#step({ tool: "skill", target: name.slice(0, 64), ok: false }, `error: no skill ${JSON.stringify(name.slice(0, 40))} is on`);
    this.#note({ tool: "skill", target: name, ok: true });
    return `Skill ${name}, chosen by the user:\n${text}`;
  }

  #step(step: ReadStep, text: string): string {
    this.#note(step);
    return fence(text);
  }

  #note(step: ReadStep): void {
    this.steps.push(step);
    this.#o.events.event("read", step);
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
