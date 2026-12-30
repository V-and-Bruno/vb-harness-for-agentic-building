// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import type { ToolDefinition } from "../agent/toolbox.ts";
import { ParseError, messageOf } from "../errors.ts";
import type { Place } from "../model/place.ts";
import { type Json, isObject } from "../parse.ts";
import type { Bridge } from "./bridge.ts";
import type { AddonTool, Manifest, ToolInput } from "./manifest.ts";
import type { Addon, AddonStore } from "./store.ts";

// The tools of add-ons in Chat and Agent (docs/add-ons.md). An add-on's code never runs in this program. The page that shows
// the reply opens a frame without an origin of its own, and in it a worker runs tools.js for one call: it has no page, no
// storage and no way out but the questions that come back here, where only reading is answered (bridge.ts). A new frame for
// every call: what one call was told, no other call can find.

const CALL_SEC = 60;
const MAX_CALLS = 12;
const MAX_OFFERED = 24;
const MAX_TEXT = 300;
const RESULT_CHARS = 20_000;
/** A number in a range no wider than this says too little to carry something out. */
const FIXED_RANGE = 1_000_000;

export interface ToolFrame { url: string }
/** The model that answers in the chat. */
export interface Reader { key: string; name: string; place: Place }
export interface Offered { name: string; addon: string; tool: AddonTool; definition: ToolDefinition }
/** What the user is asked before a call goes on. */
export type ToolQuestion = { ask: "show"; addon: string; model: string; place: Place } | { ask: "send"; addon: string; to: string[]; inputs: [name: string, value: string][] };

export interface ToolsOptions {
  store: AddonStore;
  bridge: Bridge;
  /** the address of the frame that runs an add-on's tools */
  frame(id: string): Promise<ToolFrame>;
}

export interface CallContext {
  reader: Reader;
  signal: AbortSignal;
  /** tells the page that shows this reply */
  tell(event: string, data: Json): void;
  /** asks the user. @returns their yes */
  ask(question: ToolQuestion): Promise<boolean>;
  /** the chat may hold what is in the user's files: free words to an address need a yes each time */
  isCareful: boolean;
}

interface Running { addon: string; tool: AddonTool; end: (result: { ok: boolean; text: string }) => void }

export class AddonTools {
  readonly #o: ToolsOptions;
  readonly #running = new Map<string, Running>();

  constructor(options: ToolsOptions) { this.#o = options; }

  /** The tools of every add-on that is on and has the user's yes, for one reply. */
  open(context: CallContext): ToolSet { return new ToolSet(this.#offered(), context, (o, args, c) => this.#run(o, args, c)); }

  #offered(): Offered[] {
    const names = new Set<string>();
    return this.#ready().flatMap((a) => a.manifest.tools.map((tool) => {
      let name = `addon_${a.id.slice(0, 24)}_${tool.name}`;
      while (names.has(name)) name = `${name}x`;
      names.add(name);
      return { name, addon: a.id, tool, definition: definitionOf(name, a.manifest, tool) };
    })).slice(0, MAX_OFFERED);
  }

  #ready(): Addon[] {
    return this.#o.store.list().flatMap((a) => {
      if ("problem" in a || a.manifest.tools.length === 0) return [];
      try {
        return [this.#o.store.ready(a.id)];
      } catch (error) {
        if (error instanceof ParseError) return []; // off, or without the user's yes
        throw error;
      }
    });
  }

  async #run({ addon: id, tool }: Offered, args: Json, c: CallContext): Promise<{ ok: boolean; text: string }> {
    const inputs = inputsOf(tool, args);
    const { manifest, decisions } = this.#o.store.ready(id);
    if (c.reader.place !== "here" && !decisions.shownTo.includes(c.reader.key)) {
      if (!await c.ask({ ask: "show", addon: manifest.name, model: c.reader.name, place: c.reader.place })) return { ok: false, text: "the user does not want this model to see what the add-on knows. Do not ask for it again; go on without it" };
      this.#o.store.decide(id, { shownTo: [...new Set([...this.#o.store.get(id).decisions.shownTo, c.reader.key])] });
    }
    if (c.isCareful && tool.addresses.length > 0 && tool.inputs.some((i) => inputs[i.name] !== undefined && !isFixed(i))) {
      const to = tool.addresses.map((a) => decisions.settings[a] || a);
      if (!await c.ask({ ask: "send", addon: manifest.name, to, inputs: Object.entries(inputs).map(([k, v]) => [k, String(v)]) })) return { ok: false, text: "the user said no to sending this. Do not ask for it again; go on without it" };
    }
    if (c.signal.aborted) return { ok: false, text: "stopped" };
    const run = randomBytes(16).toString("hex");
    const { url } = await this.#o.frame(id);
    let late: NodeJS.Timeout | undefined;
    const stopped = (): void => { this.#running.get(run)?.end({ ok: false, text: "stopped" }); };
    try {
      return await new Promise((end) => {
        this.#running.set(run, { addon: id, tool, end });
        late = setTimeout(() => end({ ok: false, text: `${tool.name} gave no answer within ${CALL_SEC} seconds. The add-on's tools need the VB Harness window to stay open.` }), CALL_SEC * 1000);
        c.signal.addEventListener("abort", stopped, { once: true });
        c.tell("tool", { run, url, tool: tool.name, inputs });
      });
    } finally {
      clearTimeout(late);
      this.#running.delete(run);
      c.signal.removeEventListener("abort", stopped);
      c.tell("toolOver", { run });
    }
  }

  /** A question of a tool that is running. @throws ParseError with a sentence for the add-on */
  async call(run: string, method: string, params: Json, own: string): Promise<unknown> {
    const now = this.#running.get(run);
    if (now === undefined) throw new ParseError("this tool is not running any more");
    return this.#o.bridge.callForTool(now.addon, now.tool, method, params, own);
  }

  /** What a tool answered. @returns whether it was still waited for */
  end(run: string, data: Json): boolean {
    const now = this.#running.get(run);
    if (now === undefined) return false;
    if (typeof data["error"] === "string") now.end({ ok: false, text: data["error"].slice(0, 500) || "it failed" });
    else {
      const { result } = data;
      const text = typeof result === "string" ? result : result === undefined || result === null ? "" : JSON.stringify(result, null, 1);
      now.end({ ok: true, text: text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}\n[cut off here]` : text || "(it gave nothing back)" });
    }
    return true;
  }
}

/** What one reply can use. */
export class ToolSet {
  readonly #offered: readonly Offered[];
  readonly #context: CallContext;
  readonly #run: (o: Offered, args: Json, c: CallContext) => Promise<{ ok: boolean; text: string }>;
  #calls = 0;

  constructor(offered: readonly Offered[], context: CallContext, run: (o: Offered, args: Json, c: CallContext) => Promise<{ ok: boolean; text: string }>) {
    [this.#offered, this.#context, this.#run] = [offered, context, run];
  }

  get definitions(): ToolDefinition[] { return this.#offered.map((o) => o.definition); }
  get more(): boolean { return this.#offered.length > 0 && this.#calls < MAX_CALLS; }

  /** For a model that calls no tools: each with its inputs, in one line. */
  get lines(): string[] {
    return this.#offered.map(({ name, tool }) => `${name}: ${tool.about} Inputs: ${tool.inputs.length === 0 ? "{}" : tool.inputs.map((i) => `"${i.name}"${i.optional ? " (may be left out)" : ""}: ${hintOf(i)}`).join("; ")}`);
  }

  find(name: string): Offered | undefined { return this.#offered.find((o) => o.name === name); }

  /** Run one call. A bad one gets an error text, never an exception. */
  async call(o: Offered, args: Json | null): Promise<{ ok: boolean; text: string }> {
    if (args === null) return { ok: false, text: "error: the inputs must be one JSON object" };
    if (!this.more) return { ok: false, text: "error: no more calls to add-ons in this reply; answer with what you have" };
    this.#calls += 1;
    try {
      const { ok, text } = await this.#run(o, args, this.#context);
      return { ok, text: ok ? text : `error: ${text}` };
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      return { ok: false, text: `error: ${messageOf(error)}` };
    }
  }
}

const hintOf = (i: ToolInput): string => [i.kind === "choice" ? `one of ${i.of.join(", ")}` : i.kind === "date" ? "a date as YYYY-MM-DD" : i.kind === "yesno" ? "true or false"
  : i.kind === "number" ? ["a number", i.min === null ? "" : `from ${i.min}`, i.max === null ? "" : `to ${i.max}`].filter(Boolean).join(" ") : "text", i.about].filter(Boolean).join(", ");

function definitionOf(name: string, m: Manifest, tool: AddonTool): ToolDefinition {
  const properties = Object.fromEntries(tool.inputs.map((i): [string, Json] => [i.name, { type: i.kind === "number" ? "number" : i.kind === "yesno" ? "boolean" : "string", description: hintOf(i),
    ...(i.kind === "choice" ? { enum: i.of } : {}), ...(i.min === null ? {} : { minimum: i.min }), ...(i.max === null ? {} : { maximum: i.max }) }]));
  return { type: "function", function: { name, description: `${tool.about} (from the user's add-on ${m.name}; it only reads)`, parameters: { type: "object", properties, required: tool.inputs.filter((i) => !i.optional).map((i) => i.name) } } };
}

/** An input that cannot carry words out: a date, a choice, a yes, or a number in a narrow range. */
export function isFixed(i: ToolInput): boolean {
  return i.kind === "number" ? i.min !== null && i.max !== null && i.max - i.min <= FIXED_RANGE : i.kind !== "text";
}

/** What the model gave, checked. Anything the add-on did not ask for is left out, so nothing rides along. @throws ParseError */
export function inputsOf(tool: AddonTool, args: Json): Record<string, string | number | boolean> {
  return Object.fromEntries(tool.inputs.flatMap((i): [string, string | number | boolean][] => {
    const raw = Object.hasOwn(args, i.name) ? args[i.name] : undefined;
    if (raw === undefined || raw === null || raw === "") {
      if (i.optional) return [];
      throw new ParseError(`${i.name} is missing: ${hintOf(i)}`);
    }
    return [[i.name, valueOf(i, raw)]];
  }));
}

function isDay(text: string): boolean {
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

function valueOf(i: ToolInput, raw: unknown): string | number | boolean {
  const wrong = (): never => { throw new ParseError(`${i.name} must be ${hintOf(i)}`); };
  if (isObject(raw) || Array.isArray(raw)) return wrong();
  const text = String(raw).trim();
  if (i.kind === "yesno") return text === "true" ? true : text === "false" ? false : wrong();
  if (i.kind === "number") {
    const n = Math.round(Number(text) * 100) / 100;
    return !Number.isFinite(n) || (i.min !== null && n < i.min) || (i.max !== null && n > i.max) ? wrong() : n;
  }
  if (i.kind === "date") return /^(?:19|20)\d\d-\d\d-\d\d$/.test(text) && isDay(text) ? text : wrong();
  if (i.kind === "choice") return i.of.find((v) => v.toLowerCase() === text.toLowerCase()) ?? wrong();
  return text.length > MAX_TEXT ? wrong() : text;
}
