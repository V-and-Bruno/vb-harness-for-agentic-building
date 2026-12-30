// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError, messageOf } from "../errors.ts";
import { type Env, envLookup } from "../exec.ts";
import type { Place } from "../model/place.ts";
import { type Json, isObject } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import { fence } from "../untrusted.ts";
import { VERSION } from "../version.ts";
import type { Fetch } from "./github.ts";
import { APIS, type AddonTool, UNSENT, originOf } from "./manifest.ts";
import type { Addon, AddonModel, AddonStore } from "./store.ts";

// What an add-on can do, version 1 of the interface (docs/add-ons.md). An add-on's page has no other way out: it cannot
// load or send anything itself. It asks here, and only what the user agreed to is done. Keys are put in here, on the way
// out, and are taken out of every answer: neither the add-on nor a model ever sees one.

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const REQUEST_SEC = 60;
const MAX_ANSWER = 5 * 1024 * 1024;
const MAX_KEY = 200;
/** Headers of an answer that are passed on. */
const SHOWN = ["content-type", "location", "retry-after", "link", "last-modified", "etag"];
const HERE = new Set(["127.0.0.1", "localhost", "[::1]", "0.0.0.0"]);

export interface Asked { name: string; place: Place; room: number; ask(messages: readonly { role: "system" | "user"; content: string }[], onText: (piece: string) => void): Promise<string> }
export interface BridgeOptions {
  store: AddonStore;
  env: Env;
  fetcher: Fetch;
  /** the model the user chose for an add-on; it is never replaced by another one. @throws ParseError when it is gone */
  model(choice: AddonModel, signal: AbortSignal): Promise<Asked>;
  modelInfo(choice: AddonModel): { name: string; place: Place } | null;
}

export class Bridge {
  readonly #o: BridgeOptions;
  /** one question at a time for each add-on: a model on this computer cannot do more */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: BridgeOptions) { this.#o = options; }

  /**
   * @param own the port VB Harness itself answers on: an add-on never reaches it
   * @throws ParseError with a sentence the add-on can show
   */
  async call(id: string, method: string, params: Json, own: string): Promise<unknown> {
    const addon = this.#o.store.ready(id);
    switch (method) {
      case "info": return this.#info(addon);
      case "storage.keys": return [...this.#o.store.stored(id).keys()];
      case "storage.get": return this.#o.store.stored(id).get(keyOf(params)) ?? null;
      case "storage.set": {
        const [key, value] = [keyOf(params), params["value"]];
        if (value === undefined) throw new ParseError("storage.set needs a value; use storage.remove to take one away");
        this.#o.store.store(id, new Map([...this.#o.store.stored(id), [key, value]]));
        return null;
      }
      case "storage.remove": {
        const data = this.#o.store.stored(id);
        if (data.delete(keyOf(params))) this.#o.store.store(id, data);
        return null;
      }
      case "request": return this.#request(addon, params, own);
      default: throw new ParseError(`this VB Harness has no "${method.slice(0, 60)}" for add-ons`);
    }
  }

  /**
   * The same for a tool of the add-on while a chat's model uses it: it reads, and nothing else. What it stored it can get and not
   * change, and it reaches only the addresses that this tool names, with GET, or with POST where the user was shown that.
   */
  async callForTool(id: string, tool: AddonTool, method: string, params: Json, own: string): Promise<unknown> {
    const addon = this.#o.store.ready(id);
    if (["info", "storage.keys", "storage.get"].includes(method)) return this.call(id, method, params, own);
    if (method === "request") return this.#request(addon, params, own, tool);
    throw new ParseError(`a tool can only read: it has no "${method.slice(0, 60)}"`);
  }

  #info({ manifest, decisions }: Addon): Json {
    const values = manifest.settings.filter((s) => s.kind !== "key").map((s) => [s.name, decisions.settings[s.name] ?? ""]);
    const keys = manifest.settings.filter((s) => s.kind === "key").map((s) => [s.name, this.#keyOf(decisions.settings[s.name]) !== null]);
    return { api: manifest.api, apis: APIS, harness: VERSION, addon: { id: manifest.id, name: manifest.name, version: manifest.version },
      settings: Object.fromEntries(values), keys: Object.fromEntries(keys), model: decisions.model === null ? null : this.#o.modelInfo(decisions.model) };
  }

  /** @param name of an environment variable @returns its value */
  #keyOf(name: string | undefined): string | null { return (name === undefined ? undefined : envLookup(this.#o.env, name)) || null; }

  async #request({ manifest, decisions }: Addon, params: Json, own: string, tool: AddonTool | null = null): Promise<Json> {
    const url = String(params["url"] ?? "");
    const origin = originOf(url, "request");
    const target = new URL(url);
    const named = (setting: string): string | null => {
      const value = manifest.settings.some((s) => s.kind === "address" && s.name === setting) ? decisions.settings[setting] : undefined;
      return value === undefined ? null : originOf(value);
    };
    const allowed = [...manifest.allow.addresses, ...manifest.settings.flatMap((s) => (s.kind === "address" ? named(s.name) ?? [] : []))];
    if (!allowed.includes(origin)) throw new ParseError(`this add-on may not reach ${origin}. ${allowed.length === 0 ? "It has no addresses it may reach." : `It may reach ${allowed.join(", ")}.`}`);
    if (tool !== null && !tool.addresses.some((a) => (named(a) ?? a) === origin)) throw new ParseError(`the tool ${tool.name} may not reach ${origin}: name it in the tool's "addresses"`);
    if (HERE.has(target.hostname) && (target.port || (target.protocol === "https:" ? "443" : "80")) === own) throw new ParseError("an add-on cannot reach VB Harness itself");
    const method = METHODS.find((m) => m === String(params["method"] ?? "GET").toUpperCase());
    if (method === undefined) throw new ParseError(`request: "method" must be one of ${METHODS.join(", ")}`);
    if (tool !== null && method !== "GET" && !(method === "POST" && tool.readsByPost.some((r) => (named(r.to) ?? r.to) === origin && r.path === target.pathname))) {
      throw new ParseError(`a tool only reads: use GET, or name this path in the tool's "readsByPost"`);
    }
    const headers = new Headers();
    const given = params["headers"] === undefined ? {} : params["headers"];
    if (!isObject(given)) throw new ParseError(`request: "headers" must be an object`);
    let body: string | undefined;
    if (params["body"] !== undefined && params["body"] !== null) {
      if (method === "GET") throw new ParseError(`request: a GET has no "body"`);
      body = typeof params["body"] === "string" ? params["body"] : JSON.stringify(params["body"]);
      headers.set("content-type", typeof params["body"] === "string" ? "text/plain; charset=utf-8" : "application/json");
    }
    const secrets: string[] = [];
    try {
      for (const [name, value] of Object.entries(given)) if (!UNSENT.has(name.toLowerCase())) headers.set(name, String(value));
      for (const s of manifest.settings) {
        if (s.kind !== "key" || (named(s.to) ?? s.to) !== origin) continue;
        const key = this.#keyOf(decisions.settings[s.name]);
        if (key === null) {
          headers.delete(s.header);
          continue;
        }
        headers.set(s.header, `${s.prefix}${key}`);
        secrets.push(key);
      }
    } catch (error) {
      throw new ParseError(hide(`request: a header cannot be sent: ${messageOf(error)}`, secrets));
    }
    let res: Response;
    try {
      // A redirect is handed back, not followed: it could lead to an address the user did not agree to, with the key.
      res = await this.#o.fetcher(url, { method, headers, redirect: "manual", signal: AbortSignal.timeout(REQUEST_SEC * 1000), ...(body === undefined ? {} : { body }) });
      const text = await textOf(res);
      return { status: res.status, ok: res.ok, headers: Object.fromEntries(SHOWN.flatMap((h) => (res.headers.has(h) ? [[h, hide(res.headers.get(h) ?? "", secrets)]] : []))), text: hide(text, secrets) };
    } catch (error) {
      if (error instanceof ParseError) throw error;
      const isLate = error instanceof Error && error.name === "TimeoutError";
      throw new ParseError(isLate ? `${origin} did not answer within ${REQUEST_SEC} seconds` : `${origin} could not be reached`);
    }
  }

  /** Ask the add-on's model; the answer comes in pieces. @returns the whole answer. @throws ParseError */
  async ask(id: string, params: Json, signal: AbortSignal, onText: (piece: string) => void): Promise<string> {
    const { manifest, decisions } = this.#o.store.ready(id);
    if (!manifest.allow.model) throw new ParseError(`this add-on did not ask to use a model: its addon.json needs "allow": { "model": true }`);
    if (decisions.model === null) throw new ParseError("choose a model for this add-on first");
    const choice = decisions.model;
    const prompt = String(params["prompt"] ?? "").trim();
    if (prompt === "") throw new ParseError(`ask needs a "prompt"`);
    const data = params["data"] === undefined || params["data"] === null ? "" : typeof params["data"] === "string" ? params["data"] : JSON.stringify(params["data"], null, 1);
    const before = this.#turns.get(id) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(async () => {
      if (signal.aborted) throw new ParseError("stopped");
      const model = await this.#o.model(choice, signal);
      const size = prompt.length + data.length;
      if (size > model.room) throw new ParseError(`that is too much for ${model.name}: ${size} characters, and it has room for ${model.room}. Send less, or ask in parts`);
      return model.ask([{ role: "system", content: renderPrompt("addon_system", { hasData: data !== "" }) },
        { role: "user", content: data === "" ? prompt : `${prompt}\n\n${fence(data)}` }], onText);
    });
    this.#turns.set(id, mine);
    try {
      return await mine;
    } finally {
      if (this.#turns.get(id) === mine) this.#turns.delete(id);
    }
  }
}

function keyOf(params: Json): string {
  const key = params["key"];
  if (typeof key !== "string" || key === "" || key.length > MAX_KEY) throw new ParseError(`storage: "key" must be text of 1 to ${MAX_KEY} characters`);
  return key;
}

function hide(text: string, secrets: readonly string[]): string { return secrets.reduce((t, s) => t.replaceAll(s, "[key]"), text); }

async function textOf(res: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    if ((size += part.length) > MAX_ANSWER) throw new ParseError("the answer is larger than 5 MB: ask for less at a time");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}
