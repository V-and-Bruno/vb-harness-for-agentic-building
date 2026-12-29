// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import { ModelUnavailableError, ParseError } from "../errors.ts";
import type { Env } from "../exec.ts";
import { join, readJson, writeJson } from "../fsx.ts";
import * as parse from "../parse.ts";
import { type Json, isObject } from "../parse.ts";
import { type HttpLike, type HttpResponse, errorText, isOk } from "./http.ts";
import type { Profile } from "./profiles.ts";
import { estimate } from "./tokens.ts";
import { CONTINUE, type ChatMessage, type Continuation, THINKING_CONTROLS, THINKING_OFF, type ThinkingControl, firstChoice, firstMessage,
  reasoningField, splitThinking, tryJson } from "./wire.ts";

/** What a (baseUrl, model id) pair can do. */
export interface Capabilities {
  modelId: string;
  contextTokens: number;
  contextSource: "models" | "overflow" | "default" | "profile";
  structuredOutput: "json_schema" | "json_object" | "prompt";
  toolCalls: "native" | "none";
  thinkingControl: ThinkingControl;
  /** where reasoning appears in a reply */
  reasoning: "separate" | "inline" | "none";
  promptTps: number | null;
  genTps: number | null;
  continuation: Continuation;
  images: "native" | "none";
  /** whether the server counts the tokens of a streamed reply when asked to */
  streamUsage: "native" | "none";
}
type Field = "contextTokens" | "structuredOutput" | "toolCalls" | "thinkingControl" | "continuation";

export interface ProbeOptions {
  http: HttpLike;
  /** holds probe/<sha256>.json */
  cacheDir: string;
  /** where apiKeyEnv is looked up (I12) */
  env: Readonly<Partial<Env>>;
  /** seconds per probe request */
  timeoutSec?: number;
  /** monotonic milliseconds */
  clock?: () => number;
}

const DEFAULT_CONTEXT = 8192;
/** The other fields of a listing say nothing about the model; some servers put the current time in "created". */
const IDENTITY_FIELDS = ["id", "meta", "context_length", "max_model_len", "loaded_context_length", "max_context_length", "owned_by"];
/** Models that turn text into numbers and cannot chat. */
export const EMBEDDING_ID = /(?:^|[-_/:])embed(?:ding)?(?:[-_/:]|$)/i;
const MODELS_TTL_MS = 10_000;
const CONTEXT_PATTERNS = [
  /maximum context length is (\d{3,8})/i,
  /maximum number of tokens\D{0,20}(\d{3,8})/i,
  /exceeding (?:the )?limit of (\d{3,8})/i,
  /n_ctx\D{0,20}(\d{3,8})/i,
  /context \((\d{3,8})\)/i,
  /context[ _](?:size|length|window)\D{0,30}(\d{3,8})/i,
];
const JSON_PROMPT = "Is water wet? Answer with the field yes.";
const JSON_SCHEMA = { type: "object", properties: { yes: { type: "boolean" } }, required: ["yes"], additionalProperties: false };
const TOOL = {
  type: "function",
  function: { name: "record_value", description: "Record a number.", parameters: { type: "object", properties: { value: { type: "integer" } }, required: ["value"] } },
};
const COLOURS = ["red", "orange", "yellow", "green", "blue", "purple", "black", "white"];
const IMAGE_PROMPT = "Which one colour fills this picture? Answer with one word: red, orange, yellow, green, blue, purple, black or white.";
/** Two pictures of one colour each. A server that ignores pictures, or a model that guesses, does not name both. */
export const IMAGES: readonly (readonly [string, string])[] = [
  ["yellow", "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATklEQVR42u3PQQkAAAgEsOsf1BpeBN/CYAWWnbwWAQEBAQEBAQEB" +
    "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYFLAfz8UcNcZvE9AAAAAElFTkSuQmCC"],
  ["green", "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATUlEQVR42u3PQQkAAAgEsItjYvNeBN/CYAWW7PwmICAgICAgICAg" +
    "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIHApelbgphNCpX0AAAAASUVORK5CYII="],
];
const FILLER = "The quick brown fox jumps over the lazy dog near the quiet river bank. ";
const COUNT_PROMPT = "Count from 1 to 30, separated by single spaces. Reply with only the numbers.";
const COUNT_START = "1 2 3 4 5 6 7 8 9 10 11 12";

/** @returns the Authorization header when the profile names a key variable that is set */
export function authHeaders(profile: Pick<Profile, "apiKeyEnv">, env: Readonly<Partial<Env>>): Record<string, string> {
  const key = profile.apiKeyEnv === null ? undefined : env[profile.apiKeyEnv];
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/** @returns e.g. "16K context, JSON mode: yes, tools: no, thinking can be turned off" */
export function describeCapabilities(c: Capabilities): string {
  const context = c.contextTokens >= 1024 ? `${Math.round(c.contextTokens / 1024)}K` : String(c.contextTokens);
  return [
    `${context} context`,
    `JSON mode: ${c.structuredOutput === "prompt" ? "no (JSON by instruction)" : "yes"}`,
    `tools: ${c.toolCalls === "native" ? "yes" : "no"}`,
    c.thinkingControl === "none" ? "no thinking control found" : "thinking can be turned off",
    ...(c.continuation === "none" ? [] : ["long replies can be continued"]),
    ...(c.images === "native" ? ["can see images"] : []),
  ].join(", ");
}

/**
 * Capability probe (DESIGN.md 4.3): finds what a model can do with tiny requests and caches it in
 * .cache/probe/<sha256>.json. Profile values other than "probe" override the result.
 */
export class Probe {
  readonly #http: HttpLike;
  readonly #cacheDir: string;
  readonly #env: Readonly<Partial<Env>>;
  readonly #timeoutSec: number;
  readonly #clock: () => number;
  readonly #listings = new Map<string, { until: number; models: Json[] }>();

  constructor(options: ProbeOptions) {
    this.#http = options.http;
    this.#cacheDir = join(options.cacheDir, "probe");
    this.#env = options.env;
    this.#timeoutSec = options.timeoutSec ?? 120;
    this.#clock = options.clock ?? (() => performance.now());
  }

  /**
   * @param refresh ignore the cache
   * @throws ModelUnavailableError when the server cannot be reached or does not list the configured model
   */
  async call(profile: Profile, refresh = false): Promise<Capabilities> {
    const known = await this.#http.capabilities?.(profile);
    if (known) return known;
    const entry = await this.#entry(profile, refresh);
    const identity = canonical(Object.fromEntries(Object.entries(entry).filter(([k]) => IDENTITY_FIELDS.includes(k))));
    const file = join(this.#cacheDir, `${createHash("sha256").update(JSON.stringify([profile.baseUrl, identity])).digest("hex")}.json`);
    const cached = refresh ? null : readCache(file);
    if (cached !== null && !cached.skipped.some((f) => configured(profile, f) === "probe")) return override(profile, cached.result);
    const { result, skipped } = await this.#probe(profile, entry);
    writeJson(file, skipped.length === 0 ? result : { ...result, skipped });
    return override(profile, result);
  }

  // The /models entry for the profile's model.
  async #entry(profile: Profile, refresh: boolean): Promise<Json> {
    const headers = authHeaders(profile, this.#env);
    const key = createHash("sha256").update(JSON.stringify([profile.baseUrl, headers])).digest("hex");
    const known = this.#listings.get(key);
    let models = known && !refresh && this.#clock() < known.until ? known.models : null;
    if (models === null) {
      const res = await this.#http.get(`${profile.baseUrl}/models`, { headers, timeoutSec: Math.min(this.#timeoutSec, 30) });
      const list = isObject(res.json) ? res.json["data"] : null;
      models = Array.isArray(list) ? list.filter((m): m is Json => isObject(m) && typeof m["id"] === "string") : [];
      if (!isOk(res) || !Array.isArray(list) || (list.length > 0 && models.length === 0)) {
        throw new ModelUnavailableError(`GET /models returned HTTP ${res.status} without a model list`);
      }
      this.#listings.set(key, { until: this.#clock() + MODELS_TTL_MS, models });
    }
    if (models.length === 0) throw new ModelUnavailableError("the server lists no models");
    const found = profile.model === "auto"
      ? (models.find((m) => m["type"] !== "embedding" && !EMBEDDING_ID.test(String(m["id"]))) ?? models[0])
      : models.find((m) => m["id"] === profile.model);
    if (found === undefined) throw new ModelUnavailableError(`model ${JSON.stringify(profile.model)} is not listed by the server`);
    return found;
  }

  // Fields the profile sets itself are not probed, only noted as skipped.
  async #probe(profile: Profile, entry: Json): Promise<{ result: Capabilities; skipped: Field[] }> {
    const chat = new ProbeChat(this.#http, profile, String(entry["id"]), authHeaders(profile, this.#env), this.#timeoutSec);
    const skipped: Field[] = [];
    const wanted = async <T>(field: Field, fallback: T, find: () => Promise<T>): Promise<T> => {
      if (configured(profile, field) === "probe") return find();
      skipped.push(field);
      return fallback;
    };
    const [contextTokens, contextSource] = await wanted("contextTokens", [DEFAULT_CONTEXT, "default"] as const, () => this.#context(chat, entry));
    const own = profile.thinking.control;
    const thinking = await wanted("thinkingControl", { control: own === "probe" ? "none" : own, reasoning: "none" } as const, () => thinkingOf(chat));
    chat.extra = THINKING_OFF[thinking.control];
    const speed = await this.#speed(chat);
    const result: Capabilities = {
      modelId: chat.model, contextTokens, contextSource, thinkingControl: thinking.control, reasoning: thinking.reasoning, ...speed,
      structuredOutput: await wanted("structuredOutput", "prompt" as const, () => structuredOf(chat)),
      toolCalls: await wanted("toolCalls", "none" as const, () => toolsOf(chat)),
      continuation: await wanted("continuation", "none" as const, () => continuationOf(chat)),
      images: await imagesOf(chat),
      streamUsage: await streamUsageOf(chat),
    };
    if (!chat.answered) throw new ModelUnavailableError(`all chat probes to ${profile.baseUrl} failed (server unreachable)`);
    return { result, skipped };
  }

  async #context(chat: ProbeChat, entry: Json): Promise<readonly [number, Capabilities["contextSource"]]> {
    const meta = isObject(entry["meta"]) ? entry["meta"]["n_ctx"] : null;
    const listed = [meta, entry["context_length"], entry["max_model_len"], entry["loaded_context_length"], entry["max_context_length"]].find(isCount);
    if (listed !== undefined) return [listed, "models"];
    const url = new URL(chat.profile.baseUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return [DEFAULT_CONTEXT, "default"];
    const local = await this.#localContext(chat, url);
    if (local !== null) return [local, "models"];
    const res = await chat.send("x ".repeat(400_000), {}, 1);
    const text = res !== null && !isOk(res) ? errorText(res) : "";
    const found = CONTEXT_PATTERNS.map((re) => re.exec(text)?.[1]).find((n) => n !== undefined);
    return found === undefined ? [DEFAULT_CONTEXT, "default"] : [Number(found), "overflow"];
  }

  // Lightweight metadata of local servers, before an 800 KB overflow request.
  async #localContext(chat: ProbeChat, url: URL): Promise<number | null> {
    const root = chat.profile.baseUrl.replace(/\/v1$/, "");
    const options = { headers: chat.headers, timeoutSec: Math.min(this.#timeoutSec, 2) };
    const ask = async (request: () => Promise<HttpResponse>): Promise<Json> => {
      try {
        const res = await request();
        return isOk(res) && isObject(res.json) ? res.json : {};
      } catch (error) {
        if (error instanceof ModelUnavailableError) return {};
        throw error;
      }
    };
    const settings = (await ask(() => this.#http.get(`${root}/props`, options)))["default_generation_settings"];
    if (isObject(settings) && isCount(settings["n_ctx"])) return settings["n_ctx"];
    if (url.port !== "11434") return null;
    const info = (await ask(() => this.#http.post(`${root}/api/show`, { name: chat.model }, options)))["model_info"];
    return isObject(info) ? (Object.entries(info).filter(([k]) => k.endsWith(".context_length")).map(([, v]) => v).find(isCount) ?? null) : null;
  }

  async #speed(chat: ProbeChat): Promise<{ promptTps: number | null; genTps: number | null }> {
    const started = this.#clock();
    const res = await chat.send(`${FILLER.repeat(55)}\nCount from 1 to 40, separated by spaces.`, {}, 160);
    const seconds = (this.#clock() - started) / 1000;
    if (messageOf(res) === null || !isObject(res?.json)) return { promptTps: null, genTps: null };
    const timings = isObject(res.json["timings"]) ? res.json["timings"] : {};
    const out = completionTokens(res);
    return { promptTps: tenth(timings["prompt_per_second"]), genTps: tenth(timings["predicted_per_second"] ?? (out !== null && seconds > 0 ? out / seconds : null)) };
  }
}

/** Sends the probe's small chat requests; null stands for a server that could not be reached. */
class ProbeChat {
  /** fields merged into every request (thinking off, once known) */
  extra: Json = {};
  answered = false;
  readonly profile: Profile;
  readonly model: string;
  readonly headers: Record<string, string>;
  readonly #http: HttpLike;
  readonly #timeoutSec: number;

  constructor(http: HttpLike, profile: Profile, model: string, headers: Record<string, string>, timeoutSec: number) {
    this.#http = http;
    this.profile = profile;
    this.model = model;
    this.headers = headers;
    this.#timeoutSec = timeoutSec;
  }

  async send(prompt: unknown, fields: Json, maxTokens: number, prefill?: string): Promise<HttpResponse | null> {
    const messages: ChatMessage[] = [{ role: "user", content: prompt }];
    if (prefill !== undefined) messages.push({ role: "assistant", content: prefill });
    try {
      const res = await this.#http.post(`${this.profile.baseUrl}/chat/completions`,
        { model: this.model, messages, max_tokens: maxTokens, stream: false, ...this.extra, ...fields }, { headers: this.headers, timeoutSec: this.#timeoutSec });
      this.answered = true;
      return res;
    } catch (error) {
      if (error instanceof ModelUnavailableError) return null;
      throw error;
    }
  }
}

// "Reply with OK" once plainly and once per control set to off; the shortest non-empty answer wins.
async function thinkingOf(chat: ProbeChat): Promise<{ control: ThinkingControl; reasoning: Capabilities["reasoning"] }> {
  const base = await chat.send("Reply with OK", { temperature: 0 }, 400);
  const message = messageOf(base);
  const length = answerLength(base);
  const reasoning = message === null ? "none" : reasoningField(message) !== null ? "separate" : /<\/?think>/i.test(String(message["content"] ?? "")) ? "inline" : "none";
  const wordy = reasoning !== "none" || firstChoice(base?.json)?.["finish_reason"] === "length";
  if (length !== null && !wordy && length < 10) return { control: "none", reasoning: "none" };
  let best: { control: ThinkingControl; length: number } | null = null;
  for (const control of THINKING_CONTROLS.filter((c) => c !== "none")) {
    const n = answerLength(await chat.send("Reply with OK", { ...THINKING_OFF[control], temperature: 0 }, 400));
    if (n !== null && (best === null || n < best.length)) best = { control, length: n };
  }
  const helps = best !== null && (length === null || ((length >= 10 || wordy) && best.length < length * 0.8));
  return { control: helps && best !== null ? best.control : "none", reasoning };
}

// Completion tokens of a usable answer, null when there is none.
function answerLength(res: HttpResponse | null): number | null {
  const message = messageOf(res);
  if (message === null || res === null || splitThinking(message["content"]).answer === "") return null;
  return completionTokens(res) ?? estimate(String(message["content"]) + (reasoningField(message) ?? ""));
}

async function structuredOf(chat: ProbeChat): Promise<Capabilities["structuredOutput"]> {
  const isReply = (res: HttpResponse | null): boolean => {
    const message = messageOf(res);
    const value = message === null ? null : tryJson(splitThinking(message["content"]).answer);
    return isObject(value) && typeof value["yes"] === "boolean";
  };
  const schema = { type: "json_schema", json_schema: { name: "probe", strict: true, schema: JSON_SCHEMA } };
  if (isReply(await chat.send(JSON_PROMPT, { response_format: schema }, 200))) return "json_schema";
  const prompt = `${JSON_PROMPT} Reply in JSON with a boolean field named yes.`;
  return isReply(await chat.send(prompt, { response_format: { type: "json_object" } }, 200)) ? "json_object" : "prompt";
}

async function toolsOf(chat: ProbeChat): Promise<Capabilities["toolCalls"]> {
  const calls = messageOf(await chat.send("Call the record_value tool with value 42.", { tools: [TOOL] }, 200))?.["tool_calls"];
  const good = Array.isArray(calls) && calls.some((c: unknown) => {
    const fn = isObject(c) && isObject(c["function"]) ? c["function"] : {};
    const args = typeof fn["arguments"] === "string" ? tryJson(fn["arguments"]) : fn["arguments"];
    return fn["name"] === "record_value" && isObject(args) && args["value"] === 42;
  });
  return good ? "native" : "none";
}

// Whether the server goes on with a started reply: the start of a count is sent as the assistant's message, and the
// reply must carry on from the next number rather than start again.
async function continuationOf(chat: ProbeChat): Promise<Continuation> {
  for (const mode of ["prefill", "continue_final_message"] as const) {
    const message = messageOf(await chat.send(COUNT_PROMPT, CONTINUE[mode], 60, COUNT_START));
    if (message !== null && /^13\b/.test(splitThinking(message["content"]).answer)) return mode;
  }
  return "none";
}

// Whether the model sees pictures: it names the colour of both, and no other colour.
async function imagesOf(chat: ProbeChat): Promise<Capabilities["images"]> {
  for (const [colour, data] of IMAGES) {
    const content = [{ type: "text", text: IMAGE_PROMPT }, { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }];
    const message = messageOf(await chat.send(content, {}, 60));
    if (message === null) return "none";
    const named = new Set((splitThinking(message["content"]).answer.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => COLOURS.includes(w)));
    if (named.size !== 1 || !named.has(colour)) return "none";
  }
  return "native";
}

// Whether a streamed reply ends with the server's token counts when they are asked for. A strict server refuses the field.
async function streamUsageOf(chat: ProbeChat): Promise<Capabilities["streamUsage"]> {
  const res = await chat.send("Say OK", { stream: true, stream_options: { include_usage: true } }, 16);
  const events = res !== null && isOk(res) ? res.body.split("\n").flatMap((line) => (line.startsWith("data:") ? [tryJson(line.slice(5).trim())] : [])) : [];
  return events.some((e) => isObject(e) && isObject(e["usage"]) && isCount(e["usage"]["prompt_tokens"])) ? "native" : "none";
}

function messageOf(res: HttpResponse | null): Json | null {
  return res !== null && isOk(res) ? firstMessage(res.json) : null;
}

function completionTokens(res: HttpResponse): number | null {
  const usage = isObject(res.json) ? res.json["usage"] : null;
  const n = isObject(usage) ? usage["completion_tokens"] : null;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
}

function configured(profile: Profile, field: Field): unknown {
  return field === "thinkingControl" ? profile.thinking.control : profile[field];
}

function override(p: Profile, r: Capabilities): Capabilities {
  return {
    ...r,
    ...(p.contextTokens === "probe" ? {} : { contextTokens: p.contextTokens, contextSource: "profile" as const }),
    ...(p.structuredOutput === "probe" ? {} : { structuredOutput: p.structuredOutput }),
    ...(p.toolCalls === "probe" ? {} : { toolCalls: p.toolCalls }),
    ...(p.thinking.control === "probe" ? {} : { thinkingControl: p.thinking.control }),
    ...(p.continuation === "probe" ? {} : { continuation: p.continuation }),
  };
}

function readCache(file: string): { result: Capabilities; skipped: Field[] } | null {
  try {
    const h = parse.object(readJson(file), "probe");
    const tps = (k: string): number | null => (h[k] == null ? null : typeof h[k] === "number" ? h[k] : parse.fail(`probe.${k}`, "number", h[k]));
    const one = <T extends string>(k: string, allowed: readonly T[]): T => parse.oneOf(h[k], `probe.${k}`, allowed);
    return {
      skipped: Array.isArray(h["skipped"]) ? (h["skipped"] as Field[]) : [],
      result: {
        modelId: parse.str(h["modelId"], "probe.modelId"),
        contextTokens: parse.int(h["contextTokens"], "probe.contextTokens", 1),
        contextSource: one("contextSource", ["models", "overflow", "default", "profile"]),
        structuredOutput: one("structuredOutput", ["json_schema", "json_object", "prompt"]),
        toolCalls: one("toolCalls", ["native", "none"]),
        thinkingControl: one("thinkingControl", THINKING_CONTROLS),
        reasoning: one("reasoning", ["separate", "inline", "none"]),
        promptTps: tps("promptTps"), genTps: tps("genTps"),
        // A cache written before one of these fields existed fails here and is probed again.
        continuation: one("continuation", ["prefill", "continue_final_message", "none"]),
        images: one("images", ["native", "none"]),
        streamUsage: one("streamUsage", ["native", "none"]),
      },
    };
  } catch (error) {
    if (error instanceof ParseError || error instanceof SyntaxError || (error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function tenth(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}
