// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { ToolSet } from "../addons/tools.ts";
import type { ToolDefinition } from "../agent/toolbox.ts";
import { ConfigError, ModelUnavailableError, ParseError, messageOf } from "../errors.ts";
import { FIGMA_READ, type FigmaTools } from "../figma/tools.ts";
import { type McpClient, type McpTool, mcpDefinition, mcpName } from "../mcp.ts";
import { type Json, isObject } from "../parse.ts";
import type { Skill, Skills } from "../skills.ts";
import { fence } from "../untrusted.ts";
import type { ChatTools } from "./chat-tools.ts";
import type { HelperAnswer, ReadStep } from "./chats.ts";
import { DIAGRAM_TEMPLATES, DIAGRAM_THEMES, composeDiagramPatch, diagramManual } from "./diagram-manual.ts";
import type { EventSink } from "./http.ts";
import type { TextRequest } from "./requests.ts";

/** Other models one reply may ask, and tool-server calls it may make: each costs time, and maybe the user's plan. */
export const MAX_ASKS = 4;
const MAX_MCP_CALLS = 12;
const MAX_PAGE_ASKS = 8;
const MAX_DESIGN_READS = 8;
const MAX_DESIGN_UPDATES = 6;
const MAX_DIAGRAM_CALLS = 8;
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
  /** the tools of the user's add-ons */
  addons?: ToolSet | undefined;
  helpers: readonly Helper[];
  skills: { store: Skills | null; on: readonly Skill[] };
  events: EventSink;
  /** the designs the user linked to in this chat, and the characters of them that fit */
  figma?: { tools: FigmaTools; room: number } | undefined;
  /** the Taskmaster page, for reminders and for models the user trusts */
  page?: PageAccess | undefined;
  /** whether the model can update the live Design canvas (never writes project files) */
  designCanvas?: boolean | undefined;
  /** optional callbacks to read/persist session designs (and user-permitted foreign designs) */
  designStore?: { read(): Json; save(patch: Json): string | void } | undefined;
  /** whether the model can use Diagram Mode (diagram_manual + update_diagram; never writes project files) */
  diagramCanvas?: boolean | undefined;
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
  #designUpdates = 0;
  #diagramCalls = 0;
  #lastDiagramCode: string | null = null;
  #designRoom: number;

  constructor(options: WorkbenchOptions) {
    this.#o = options;
    this.#designRoom = options.figma?.room ?? 0;
    const { reading, mcp, helpers, skills, page } = options;
    const tool = (name: string, description: string, properties: Json, required = Object.keys(properties)): ToolDefinition => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    this.definitions = [
      ...(reading?.definitions ?? []),
      ...(options.figma === undefined ? [] : [tool(FIGMA_READ.name, FIGMA_READ.description, FIGMA_READ.properties, [])]),
      ...(options.designCanvas === true ? [tool("update_design", "Update the live Design canvas beside the chat (never writes project files). Use for UI looks or structured strategy documents (SEO plans, website plans, growth plans, research briefs).", {
        title: { type: "string", description: "Short name for this design or document" },
        mood: { type: "string", enum: ["cosy", "crisp", "night", "calm", "lively"], description: "Base mood preset" },
        accent: { type: "string", description: "Primary accent hex colour, e.g. #2563eb" },
        accent2: { type: "string", description: "Optional second hex colour for a mix gradient accent" },
        bg: { type: "string", description: "Page background hex colour" },
        surface: { type: "string", description: "Card surface hex colour" },
        text: { type: "string", description: "Main text hex colour" },
        muted: { type: "string", description: "Secondary text hex colour" },
        border: { type: "string", description: "Border hex colour" },
        radius: { type: "string", description: "Corner radius, e.g. 12px" },
        font: { type: "string", description: "Font family, e.g. Georgia, serif" },
        brand: { type: "string", description: "Site or brand name shown in the canvas" },
        heading: { type: "string", description: "Hero or document headline" },
        subhead: { type: "string", description: "Subtitle or executive summary" },
        metrics: { type: "array", description: "Optional KPI/metric cards: [{ label, value }]", items: { type: "object" } },
        sections: { type: "array", description: "Structured document sections for plans/briefs: [{ title, summary, items?: string[] }]", items: { type: "object" } },
        note: { type: "string", description: "Short summary of this canvas update" },
        variations: { type: "array", description: "2 to 5 custom look variations replacing the default mood chips", items: { type: "object" } },
        schemes: { type: "array", description: "2 to 5 custom colour/gradient schemes replacing the default colour dots", items: { type: "object" } },
      }, [])] : []),
      ...(options.designStore !== undefined ? [tool("read_session_designs", "Read designs saved in this chat session, plus any designs from other sessions that the user explicitly shared with this chat.", {}, [])] : []),
      ...(options.diagramCanvas === true ? [
        tool("diagram_manual", "Low-token Q/A catalog for Diagram Mode (Mermaid). Call with no topic for the compact menu of diagram types, starter templates, shapes, and Q/A topics, or pass a specific topic when you need syntax help.", {
          topic: { type: "string", description: "Optional topic: menu, flowchart, sequence, state, er, mindmap, timeline, qa-quoting, qa-arrows, qa-subgraphs, qa-layout" },
        }, []),
        tool("update_diagram", "Paint or update the live Diagram Mode canvas (Mermaid syntax; never writes project files). Pick a starter template, pass Mermaid code directly, or incrementally addNode / addEdge.", {
          title: { type: "string", description: "Short diagram title" },
          template: { type: "string", enum: DIAGRAM_TEMPLATES.map((t) => t.id), description: "Starter template ID from diagram_manual" },
          code: { type: "string", description: "Mermaid diagram source" },
          theme: { type: "string", enum: [...DIAGRAM_THEMES], description: "Visual colour theme" },
          addNode: { type: "object", description: "Incrementally add a flowchart node: { id, label, shape? }" },
          addEdge: { type: "object", description: "Incrementally add a flowchart edge: { from, to, label?, style? }" },
          note: { type: "string", description: "Short summary shown as toast" },
        }, []),
      ] : []),
      ...(page === undefined ? [] : [tool("ask_page_change", page.trusted ? "Make one change to the user's Taskmaster page." : "Ask the user to allow one change to their Taskmaster page. Nothing changes until they approve it.", {
        action: { type: "string", enum: ["done", "add", "change", "remove"], description: "done: tick off a task" }, old: { type: "string", description: "done: the words of the task. change, remove: the exact text on the page, there only once. add: empty" },
        text: { type: "string", description: "add, change: the text to write. done, remove: empty" }, under: { type: "string", description: "add: the heading to add it under, or empty for the end" }, why: { type: "string" } })]),
      ...(page?.read === undefined ? [] : [tool("read_taskmaster", "Read the user's Taskmaster page: their tasks and notes, as they are now.", {})]),
      ...(helpers.length === 0 ? [] : [tool("ask_model", "Ask another model for help with one part of the work. It does not see this conversation: put everything it needs in the question.",
        { model: { type: "string", enum: helpers.map((h) => h.name) }, question: { type: "string" } })]),
      ...(skills.on.length === 0 ? [] : [tool("use_skill", "Read the instructions of a skill the user turned on.", { name: { type: "string", enum: skills.on.map((s) => s.name) } })]),
      ...mcp.flatMap(({ client, tools }) => tools.map((t) => mcpDefinition(client.server.name, t))),
      ...(options.addons?.definitions ?? []),
    ];
  }

  /** Whether another call may be made in this reply. */
  get more(): boolean {
    const { reading, helpers, mcp, skills } = this.#o;
    return (reading?.more ?? false) || (this.#o.addons?.more ?? false) || this.#moreDesign || (this.#o.designCanvas === true && this.#designUpdates < MAX_DESIGN_UPDATES && this.steps.length < MAX_MCP_CALLS) || (this.#o.diagramCanvas === true && this.#diagramCalls < MAX_DIAGRAM_CALLS && this.steps.length < MAX_MCP_CALLS) || (this.#o.page !== undefined && this.#pageAsks < MAX_PAGE_ASKS && this.steps.filter((s) => s.tool === "page" && !s.ok).length < MAX_PAGE_FAILS) || (helpers.length > 0 && this.#asks < MAX_ASKS) || (mcp.length > 0 && this.#mcpCalls < MAX_MCP_CALLS) || (skills.on.length > 0 && this.steps.length < MAX_MCP_CALLS);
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
    if (name === "update_design" && this.#o.designCanvas === true) return this.#updateDesignCanvas(args);
    if (name === "read_session_designs" && this.#o.designStore !== undefined) return this.#readSessionDesigns();
    if (name === "diagram_manual" && this.#o.diagramCanvas === true) return this.#diagramManual(args);
    if (name === "update_diagram" && this.#o.diagramCanvas === true) return this.#updateDiagram(args);
    if (name === "use_skill" && this.#o.skills.on.length > 0) return this.#skill(String(args?.["name"] ?? ""));
    for (const { client, tools } of this.#o.mcp) {
      const tool = tools.find((t) => mcpName(client.server.name, t.name) === name);
      if (tool !== undefined) return this.#mcp(client, tool.name, args);
    }
    const fromAddon = await this.addon(name, args);
    if (fromAddon !== null) return fromAddon.text;
    const { reading } = this.#o;
    if (reading === null) return this.#step({ tool: name.slice(0, 40), target: "", ok: false }, `error: there is no tool ${JSON.stringify(name.slice(0, 40))} here`);
    const out = await reading.call(name, raw);
    const step = reading.steps.at(-1);
    if (step !== undefined) this.#note(step);
    return out;
  }

  /** The tools of add-ons in this reply. */
  get addonTools(): readonly ToolDefinition[] { return this.#o.addons?.definitions ?? []; }

  /** Run a tool of an add-on. @returns null when there is none of that name */
  async addon(name: string, args: Json | null): Promise<{ ok: boolean; text: string } | null> {
    const offered = this.#o.addons?.find(name);
    if (offered === undefined) return null;
    const step = { tool: "addon", target: `${offered.addon}: ${offered.tool.name}` };
    if (this.#sawPage && offered.tool.addresses.length > 0) return { ok: false, text: this.#step({ ...step, ok: false }, "error: you have read the user's private page in this reply, so nothing may go to an add-on that can send it on") };
    const { ok, text } = await this.#o.addons!.call(offered, args);
    return { ok, text: this.#step({ ...step, ok }, text) };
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

  #updateDesignCanvas(args: Json | null): string {
    if (args === null) return this.#step({ tool: "update_design", target: "", ok: false }, "error: the arguments must be one JSON object");
    if (this.#designUpdates >= MAX_DESIGN_UPDATES) return this.#step({ tool: "update_design", target: "", ok: false }, "error: no more Design canvas updates in this reply");
    const patch = sanitizeDesignCanvasPatch(args);
    if (patch === null) return this.#step({ tool: "update_design", target: "", ok: false }, "error: provide at least one valid colour, mood, variation, scheme, or copy field");
    this.#designUpdates += 1;
    const savedId = this.#o.designStore?.save(patch);
    const emittedPatch = typeof savedId === "string" && savedId !== "" ? { ...patch, id: savedId } : patch;
    const target = String(patch["title"] ?? patch["note"] ?? patch["mood"] ?? (Array.isArray(patch["variations"]) ? `${patch["variations"].length} variations` : Array.isArray(patch["schemes"]) ? `${patch["schemes"].length} schemes` : patch["accent"] ?? "canvas")).slice(0, 120);
    this.#o.events.event("design", emittedPatch);
    this.#note({ tool: "update_design", target, ok: true });
    return "Updated the live Design canvas. The user sees it beside the chat now; no project files were changed.";
  }

  #readSessionDesigns(): string {
    if (this.steps.length >= MAX_MCP_CALLS) return this.#step({ tool: "read_session_designs", target: "", ok: false }, "error: no more lookups in this reply");
    const data = this.#o.designStore?.read() ?? {};
    return this.#step({ tool: "read_session_designs", target: "session designs", ok: true }, JSON.stringify(data, null, 2).slice(0, ANSWER_CHARS));
  }

  #diagramManual(args: Json | null): string {
    if (this.#diagramCalls >= MAX_DIAGRAM_CALLS) return this.#step({ tool: "diagram_manual", target: "", ok: false }, "error: no more Diagram manual lookups in this reply");
    this.#diagramCalls += 1;
    const topic = typeof args?.["topic"] === "string" && args["topic"].trim() !== "" ? args["topic"].trim().slice(0, 40) : "menu";
    this.#note({ tool: "diagram_manual", target: topic, ok: true });
    return diagramManual(topic);
  }

  #updateDiagram(args: Json | null): string {
    if (args === null) return this.#step({ tool: "update_diagram", target: "", ok: false }, "error: the arguments must be one JSON object");
    if (this.#diagramCalls >= MAX_DIAGRAM_CALLS) return this.#step({ tool: "update_diagram", target: "", ok: false }, "error: no more Diagram updates in this reply");
    const composed = composeDiagramPatch(args, this.#lastDiagramCode);
    if (!composed.ok) return this.#step({ tool: "update_diagram", target: "", ok: false }, `error: ${composed.error}`);
    this.#diagramCalls += 1;
    this.#lastDiagramCode = composed.code;
    const target = String(composed.patch["title"] ?? "Diagram").slice(0, 120);
    this.#o.events.event("diagram", composed.patch);
    this.#note({ tool: "update_diagram", target, ok: true });
    return "Updated the live Diagram canvas. The user sees the rendered Mermaid diagram beside the chat now; no project files were changed.";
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

const CANVAS_HEX = /^#[0-9a-f]{6}$/i;
const CANVAS_MOODS = new Set(["cosy", "crisp", "night", "calm", "lively"]);
const CANVAS_RADIUS = /^\d{1,3}(?:px|rem|em)$/;
const CANVAS_FONT = /^[A-Za-z0-9 ,'"-]{1,120}$/;
const CANVAS_WEIGHT = /^(?:[1-9]00|650)$/;

const hexOf = (v: unknown): string | undefined => (typeof v === "string" && CANVAS_HEX.test(v.trim()) ? v.trim().toLowerCase() : undefined);
const cleanStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\r\n]+/g, " ").trim().slice(0, max);
  return s === "" ? undefined : s;
};

/** Strictly sanitize an agent's live Design canvas update (in-memory preview only). */
export function sanitizeDesignCanvasPatch(raw: Json): Json | null {
  const out: Json = {};
  if (typeof raw["mood"] === "string" && CANVAS_MOODS.has(raw["mood"].trim().toLowerCase())) out["mood"] = raw["mood"].trim().toLowerCase();
  for (const key of ["accent", "accent2", "bg", "surface", "text", "muted", "border"]) {
    const hex = hexOf(raw[key]);
    if (hex !== undefined) out[key] = hex;
  }
  if (typeof raw["radius"] === "string" && CANVAS_RADIUS.test(raw["radius"].trim())) out["radius"] = raw["radius"].trim();
  if (typeof raw["btnRadius"] === "string" && CANVAS_RADIUS.test(raw["btnRadius"].trim())) out["btnRadius"] = raw["btnRadius"].trim();
  if (typeof raw["font"] === "string" && CANVAS_FONT.test(raw["font"].trim())) out["font"] = raw["font"].trim();
  if (typeof raw["weight"] === "string" && CANVAS_WEIGHT.test(raw["weight"].trim())) out["weight"] = raw["weight"].trim();
  const title = cleanStr(raw["title"], 80);
  const brand = cleanStr(raw["brand"], 80);
  const heading = cleanStr(raw["heading"], 140);
  const subhead = cleanStr(raw["subhead"], 320);
  const note = cleanStr(raw["note"], 120);
  if (title !== undefined) out["title"] = title;
  if (brand !== undefined) out["brand"] = brand;
  if (heading !== undefined) out["heading"] = heading;
  if (subhead !== undefined) out["subhead"] = subhead;
  if (note !== undefined) out["note"] = note;

  if (Array.isArray(raw["metrics"])) {
    const metrics = raw["metrics"].slice(0, 8).flatMap((m): Json[] => {
      if (!isObject(m)) return [];
      const label = cleanStr(m["label"], 48);
      const value = cleanStr(m["value"], 48);
      return label && value ? [{ label, value }] : [];
    });
    if (metrics.length > 0) out["metrics"] = metrics;
  }

  if (Array.isArray(raw["sections"])) {
    const sections = raw["sections"].slice(0, 24).flatMap((s): Json[] => {
      if (!isObject(s)) return [];
      const st = cleanStr(s["title"], 100);
      const summary = cleanStr(s["summary"], 600);
      const items = Array.isArray(s["items"])
        ? s["items"].slice(0, 20).map((it) => cleanStr(it, 240)).filter((it): it is string => it !== undefined)
        : [];
      return st || summary || items.length > 0 ? [{ title: st ?? "Section", ...(summary ? { summary } : {}), ...(items.length > 0 ? { items } : {}) }] : [];
    });
    if (sections.length > 0) out["sections"] = sections;
  }

  if (Array.isArray(raw["variations"])) {
    const vars = raw["variations"].slice(0, 5).flatMap((v, idx): Json[] => {
      if (!isObject(v)) return [];
      const label = cleanStr(v["label"] ?? v["name"], 28);
      if (label === undefined) return [];
      const item: Json = { id: cleanStr(v["id"], 32) ?? `var-${idx + 1}`, label };
      for (const k of ["accent", "accent2", "bg", "surface", "text", "muted", "border"]) {
        const hex = hexOf(v[k]);
        if (hex !== undefined) item[k] = hex;
      }
      if (typeof v["radius"] === "string" && CANVAS_RADIUS.test(v["radius"].trim())) item["radius"] = v["radius"].trim();
      if (typeof v["btnRadius"] === "string" && CANVAS_RADIUS.test(v["btnRadius"].trim())) item["btnRadius"] = v["btnRadius"].trim();
      if (typeof v["font"] === "string" && CANVAS_FONT.test(v["font"].trim())) item["font"] = v["font"].trim();
      if (typeof v["weight"] === "string" && CANVAS_WEIGHT.test(v["weight"].trim())) item["weight"] = v["weight"].trim();
      const b = cleanStr(v["brand"], 80);
      const h = cleanStr(v["heading"], 140);
      const s = cleanStr(v["subhead"], 260);
      if (b !== undefined) item["brand"] = b;
      if (h !== undefined) item["heading"] = h;
      if (s !== undefined) item["subhead"] = s;
      return [item];
    });
    if (vars.length > 0) out["variations"] = vars;
  }

  if (Array.isArray(raw["schemes"])) {
    const schemes = raw["schemes"].slice(0, 5).flatMap((s, idx): Json[] => {
      if (!isObject(s)) return [];
      const accent = hexOf(s["accent"] ?? s["hex"] ?? (Array.isArray(s["colors"]) ? s["colors"][0] : undefined));
      if (accent === undefined) return [];
      const accent2 = hexOf(s["accent2"] ?? (Array.isArray(s["colors"]) ? s["colors"][1] : undefined));
      const item: Json = { name: cleanStr(s["name"] ?? s["label"], 28) ?? `Scheme ${idx + 1}`, accent, ...(accent2 === undefined ? {} : { accent2 }) };
      for (const k of ["bg", "surface", "text", "muted", "border"]) {
        const hex = hexOf(s[k]);
        if (hex !== undefined) item[k] = hex;
      }
      return [item];
    });
    if (schemes.length > 0) out["schemes"] = schemes;
  }

  return Object.keys(out).length === 0 ? null : out;
}
