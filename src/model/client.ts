// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import { type Config, profileFor } from "../config.ts";
import { ContextOverflowError, ModelOutputError, ModelUnavailableError, ParseError } from "../errors.ts";
import type { Env } from "../exec.ts";
import { type Log, redact } from "../log.ts";
import * as parse from "../parse.ts";
import { type Json, isObject } from "../parse.ts";
import type { Records } from "../state/records.ts";
import { type HttpLike, type HttpResponse, errorText, isOk } from "./http.ts";
import { type Capabilities, authHeaders } from "./probe.ts";
import type { Profile, Role } from "./profiles.ts";
import { BYTES_PER_TOKEN, estimate, estimateMessages } from "./tokens.ts";
import { cachedOf, tokenCount, withTime } from "./usage.ts";
import * as wire from "./wire.ts";
import type { ChatMessage } from "./wire.ts";

export interface Messages {
  system: string;
  user: string;
  history?: readonly ChatMessage[];
}

/** cached: prompt tokens (part of `in`) the server still had in memory; 0 when it does not say */
export interface Usage { in: number; out: number; thinking: number; cached: number; /** about how long reading those would have taken */ savedMs?: number }

export interface Completion<T> {
  text: string;
  /** the parser's result; undefined when no parser was given */
  value: T;
  /** summed over every request this call made */
  usage: Usage;
  ms: number;
  retriedWithoutThinking: boolean;
  model: string;
  profile: string;
  /** present only when tools were offered */
  toolCalls: Json[];
}

export interface CompleteOptions<T> {
  /** step name, used in records and logs */
  label: string;
  /** checks and types the JSON reply; required when one is expected */
  parser?: (value: unknown) => T;
  /** JSON schema sent to the server, or put into the prompt */
  schema?: Json;
  /** sent only when the profile has native tool calls */
  tools?: readonly unknown[];
  maxOutputTokens?: number;
}

export interface Discarded { role: Role; label: string; reason: string; message: string }

export interface ClientOptions {
  config: Config;
  /** @returns the capabilities of a profile's model */
  probe: (profile: Profile) => Promise<Capabilities>;
  http: HttpLike;
  records?: Records | null;
  log?: Log | null;
  /** where apiKeyEnv is looked up (I12) */
  env: Readonly<Partial<Env>>;
  /** waits between retries */
  sleep?: (ms: number) => Promise<void>;
  /** monotonic milliseconds */
  clock?: () => number;
  /** written into log lines */
  runId?: string | null;
  /** aborting it ends the current request and every later one */
  signal?: AbortSignal | undefined;
}

interface Call { role: Role; label: string; profile: Profile; caps: Capabilities }
interface Good { ok: true; text: string; value: unknown; toolCalls: Json[] }
interface Bad {
  ok: false;
  reason: string;
  message: string;
  /** the start of an answer cut off at the output limit, to continue it */
  answer: string | null;
  /** what the model thought before the reply ended, for the retry */
  reasoning: string | null;
  /** the server could not read what the model wrote, so nobody has seen it */
  unread: boolean;
}
type Outcome = Good | Bad;

/**
 * A server answers with an HTTP error for these, but the model's reply is at fault, not the server: a tool call cut off
 * by the output limit cannot be parsed. Treated as an outage, that stopped a whole eval run.
 */
const BAD_OUTPUT = /structured output was incomplete|did not return valid JSON|could not validate structured output|failed to parse (?:tool call|input at pos)|(?:produced|generated) output that does not match/i;
const OVERFLOW = /context (?:size|length|window)[^.]{0,40}exceed|exceed[^.]{0,40}context|too many tokens|n_ctx/i;
const AT_MOST = /(?:max[_ ]?tokens|completion|output|tokens?)[^.\n]{0,40}?\bat most (\d+)\b|\bat most (\d+)\s*(?:completion|output)?\s*tokens\b/i;
const CONTEXT_DETAIL = /maximum context length is (\d+) tokens?[\s\S]*?\((\d+) in the messages,\s*\d+ in the completion\)/i;
const STRICT_SCHEMA = /\bstrict\b|additionalProperties/i;
const SCHEMA_UNSUPPORTED = /(?:json_schema|response_format)[^.\n]{0,40}(?:not supported|unsupported|invalid)/i;
const CUT_OFF = /incomplete|finish_reason=length/i;
const BUSY = [429, 503];
const TRIES = 3;
const BACKOFF_MS = [1000, 2000];
/** How often a reply the server could not read is asked for again: the next one is often fine. */
const UNREAD_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 60_000;
const MIN_CONTINUE_TOKENS = 16;
/** A label that starts with a task id ("T1.implement", "T1R1.fix2") names that task in log lines. */
const TASK_LABEL = /^(T\d+(?:R\d+)?)\./;

/** @returns the task id a label starts with, or null */
export function taskOfLabel(label: string): string | null {
  return TASK_LABEL.exec(label)?.[1] ?? null;
}

/**
 * Replies that ran out of output room. After THINKING_STRIKES of them with thinking on, a role asks with thinking off
 * from the start: each one had cost a whole output allowance of thinking before the retry.
 */
/** Reasons that mean the reply did not fit. */
export const OUT_OF_ROOM: readonly string[] = ["model.thinking_exhausted", "model.truncated"];
const THINKING_STRIKES = 2;
/** A cut-off answer is continued at most this many times before the client asks again. */
const MAX_CONTINUATIONS = 3;
/** Reasoning shorter than this is not worth carrying into the retry. */
const MIN_CARRIED_BYTES = 600;
const CARRY_REST = "Your reasoning from it is below (its start may be left out). Do not start over: build on it and give your answer now.";
const CARRY_NOTE = `Your previous reply ran out of output room while you were still thinking, so it was not used. ${CARRY_REST}`;
const CARRY_NOTE_OTHER = `Your previous reply could not be used. ${CARRY_REST}`;

/**
 * The robust caller (DESIGN.md 4.4): fit the request, send, classify, retry once with thinking off (twice when the server
 * could not read the reply), and record every request.
 */
export class Client {
  /**
   * Called for every reply the client throws away and retries, so the run's event log counts it (DESIGN.md 10.3). Final
   * failures are raised and the caller records them.
   */
  onDiscard: ((discarded: Discarded) => void) | null = null;
  readonly #o: ClientOptions;
  readonly #clock: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #caps = new Map<string, Promise<Capabilities>>();
  readonly #strikes = new Map<Role, number>();
  readonly #calls = new Map<Role, number>();

  constructor(options: ClientOptions) {
    this.#o = options;
    this.#clock = options.clock ?? (() => performance.now());
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** @returns completions asked for so far, per role */
  get calls(): ReadonlyMap<Role, number> { return this.#calls; }

  /** @returns what the role's model can do (probed once per client). @throws ModelUnavailableError */
  capabilities(role: Role): Promise<Capabilities> {
    const profile = profileFor(this.#o.config, role);
    let caps = this.#caps.get(profile.name);
    if (caps === undefined) {
      caps = this.#o.probe(profile);
      this.#caps.set(profile.name, caps);
      caps.catch(() => this.#caps.delete(profile.name)); // asked again next time
    }
    return caps;
  }

  /** @returns tokens a request may hold once the room for the answer is set aside, at least 0 */
  async promptRoom(role: Role): Promise<number> {
    const { contextTokens } = await this.capabilities(role);
    const { maxOutputTokens } = profileFor(this.#o.config, role);
    if (contextTokens > maxOutputTokens) return contextTokens - maxOutputTokens;
    this.#log("model.prompt_room", "clamped", "-", `role=${role} context=${contextTokens} max_output=${maxOutputTokens} clamped to 0`);
    return 0;
  }

  /** @throws ModelOutputError, ModelUnavailableError, ContextOverflowError */
  async complete<T = undefined>(role: Role, messages: Messages, options: CompleteOptions<T>): Promise<Completion<T>> {
    const { label, parser, schema } = options;
    const profile = profileFor(this.#o.config, role);
    const caps = await this.capabilities(role);
    this.#calls.set(role, (this.#calls.get(role) ?? 0) + 1);
    const call: Call = { role, label, profile, caps };
    const json = parser !== undefined || schema !== undefined;
    const tools = options.tools && options.tools.length > 0 && caps.toolCalls === "native" ? options.tools : null;
    const thinking = caps.thinkingControl !== "none" && profile.thinking.effort !== "none" && profile.thinking.budgetTokens !== 0 &&
      (this.#strikes.get(role) ?? 0) < THINKING_STRIKES;
    let body = buildBody(call, messages, schema ?? null, json, tools, options.maxOutputTokens ?? profile.maxOutputTokens);
    if (!thinking) body = wire.thinkingOff(body, caps.thinkingControl);
    const started = this.#clock();
    const usage: Usage = { in: 0, out: 0, thinking: 0, cached: 0 };
    const once = (b: Json): Promise<[Outcome, Json]> => this.#attempt(call, b, usage, json, parser, tools !== null);
    let first: Outcome;
    [first, body] = await once(body);
    if (!first.ok && first.answer?.trim() && caps.continuation !== "none") first = await this.#continue(call, body, usage, parser, first);
    let outcome = first;
    let retried = false;
    let again = body;
    if (!first.ok) {
      const plain = wire.thinkingOff(body, caps.thinkingControl);
      const retry = withReasoning(call, plain, first);
      const carried = retry !== plain;
      again = retry;
      // The same request at temperature 0 would only give the same reply.
      if (thinking || carried || body["temperature"] !== 0) {
        retried = true;
        this.onDiscard?.({ role, label, reason: first.reason,
          message: `${first.message.slice(0, 200)}; ${thinking ? "retried with thinking off" : "retried"}${carried ? ", keeping its reasoning" : ""}` });
        [outcome] = await once(retry);
        // Thinking that ran out of room cost nothing extra when the retry built on it and answered.
        if (thinking && first.reason === "model.thinking_exhausted" && !(carried && outcome.ok)) this.#strike(call);
      }
    }
    for (let asked = retried ? 1 : 0; !outcome.ok && outcome.unread && asked < UNREAD_RETRIES; asked += 1) {
      // At temperature 0 the same request would only give the same reply, so the server's own setting is used.
      if (again["temperature"] === 0) again = wire.without(again, "temperature");
      retried = true;
      this.onDiscard?.({ role, label, reason: outcome.reason, message: `${outcome.message.slice(0, 200)}; asked again` });
      [outcome] = await once(again);
    }
    if (!outcome.ok) {
      if (first.ok || !OUT_OF_ROOM.includes(first.reason)) throw new ModelOutputError(`${label}: ${outcome.message}`, outcome.reason);
      // A field run's retry returned "no edits", which read as a shape problem; the cause is the size of the answer.
      throw new ModelOutputError(`${label}: the answer did not fit in maxOutputTokens: ${first.message}` +
        (retried ? `; the retry with thinking off then failed: ${outcome.message}` : ""), first.reason);
    }
    return { text: outcome.text, value: outcome.value as T, usage: withTime(usage, caps.promptTps), ms: this.#since(started), retriedWithoutThinking: retried && thinking,
      model: caps.modelId, profile: profile.name, toolCalls: outcome.toolCalls };
  }

  /**
   * Ask a profile's model one question for an agent of another. @returns its answer, which is untrusted text (I9)
   * @throws ModelOutputError, ModelUnavailableError, ContextOverflowError
   */
  async askProfile(name: string, messages: Messages, label: string): Promise<string> {
    const profile = this.#o.config.profiles.get(name);
    if (profile === undefined) throw new ModelUnavailableError(`no profile ${name}`);
    const call: Call = { role: "implementer", label, profile, caps: await this.#o.probe(profile) };
    const [outcome] = await this.#attempt(call, buildBody(call, messages, null, false, null, profile.maxOutputTokens), { in: 0, out: 0, thinking: 0, cached: 0 }, false, undefined, false);
    if (!outcome.ok) throw new ModelOutputError(`${label}: ${outcome.message}`, outcome.reason);
    return outcome.text;
  }

  /**
   * Split-and-retry over a batch: one call for all items, and after a bad reply or a context overflow one call per item.
   * @param build makes the prompt for some of the items
   * @returns a completion or the error, in item order
   * @throws ModelUnavailableError, ContextOverflowError when a single item cannot be sent
   */
  async completeEach<I, T>(role: Role, items: readonly I[], options: { label: string; parser: (value: unknown) => T; schema: Json },
    build: (batch: readonly I[]) => Messages): Promise<(Completion<T> | ModelOutputError)[]> {
    const { label, parser, schema } = options;
    if (items.length > 1) {
      try {
        const batch = await this.complete(role, build(items), { label: `${label}.batch`, parser: batchParser(parser, items.length), schema: batchSchema(schema, items.length) });
        return batch.value.map((value, i) => ({ ...batch, value, usage: i === 0 ? batch.usage : { in: 0, out: 0, thinking: 0, cached: 0 } }));
      } catch (error) {
        if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
      }
    }
    const out: (Completion<T> | ModelOutputError)[] = [];
    for (const [i, item] of items.entries()) {
      try {
        out.push(await this.complete(role, build([item]), { label: `${label}.${i + 1}`, parser, schema }));
      } catch (error) {
        if (!(error instanceof ModelOutputError)) throw error;
        out.push(error);
      }
    }
    return out;
  }

  // Send one request and classify the reply. The body comes back too, so a smaller max_tokens or a relaxed schema
  // carries into the continuation and the retry.
  async #attempt(call: Call, body: Json, usage: Usage, json: boolean, parser: ((v: unknown) => unknown) | undefined, toolsOffered: boolean): Promise<[Outcome, Json]> {
    let [res, started] = await this.#post(call, body, usage);
    const room = isOk(res) ? null : outputRoom(errorText(res));
    if (room !== null && room > 0 && room < Number(body["max_tokens"])) {
      this.#record(call, body, res, started, `shrink:${room}`, null);
      body = { ...body, max_tokens: room };
      [res, started] = await this.#post(call, body, usage);
    }
    const relaxed = res.status === 400 ? relaxSchema(body, errorText(res)) : null;
    if (relaxed !== null) {
      [, body] = relaxed;
      this.#record(call, body, res, started, relaxed[0], null);
      [res, started] = await this.#post(call, body, usage);
    }
    if (!isOk(res) && OVERFLOW.test(errorText(res))) {
      this.#record(call, body, res, started, "overflow", "ContextOverflowError");
      throw new ContextOverflowError(`${call.label}: the prompt exceeds the model's context window`);
    }
    let outcome: Outcome;
    try {
      outcome = classify(call, res, json, parser, toolsOffered);
    } catch (error) {
      this.#record(call, body, res, started, "unavailable", "ModelUnavailableError");
      throw error;
    }
    this.#record(call, body, res, started, outcome.ok ? "ok" : outcome.reason, outcome.ok ? null : "ModelOutputError");
    return [outcome, body];
  }

  // Connection refused, timeout, HTTP 429/503: retry with backoff, then ModelUnavailableError. A request that already
  // waited timeoutSec for its answer is not sent again.
  async #post(call: Call, body: Json, usage: Usage): Promise<[HttpResponse, number]> {
    const options = { headers: authHeaders(call.profile, this.#o.env), timeoutSec: call.profile.timeoutSec, signal: this.#o.signal };
    for (let attempt = 1; ; attempt += 1) {
      this.#o.signal?.throwIfAborted();
      const started = this.#clock();
      let wait: number | null = null;
      try {
        const res = await this.#o.http.post(`${call.profile.baseUrl}/chat/completions`, body, options);
        addUsage(usage, body, res);
        if (!BUSY.includes(res.status)) return [res, started];
        this.#record(call, body, res, started, `busy:${res.status}`, "ModelUnavailableError");
        if (attempt === TRIES) throw new BusyError(`${call.label}: server busy (HTTP ${res.status})`);
        wait = retryAfterMs(res.retryAfter);
      } catch (error) {
        if (error instanceof BusyError) throw new ModelUnavailableError(error.message);
        if (!(error instanceof ModelUnavailableError)) throw error;
        this.#record(call, body, null, started, "unavailable", "ModelUnavailableError");
        const waited = / timed out after /.test(error.message) && !error.message.includes("connection timed out after");
        if (attempt === TRIES || waited) throw new ModelUnavailableError(`${call.label}: ${error.message}`, { cause: error });
      }
      await this.#sleep(wait ?? BACKOFF_MS[attempt - 1] ?? 1000);
    }
  }

  // Ask the model to go on with an answer cut off at the output limit, and parse the joined answer: nothing it wrote is
  // lost or rewritten. Stops early when the joined reply would not fit the context or the server refuses.
  async #continue(call: Call, body: Json, usage: Usage, parser: ((v: unknown) => unknown) | undefined, cut: Bad): Promise<Outcome> {
    let text = cut.answer ?? "";
    for (let i = 0; i < MAX_CONTINUATIONS; i += 1) {
      const next = wire.continuation(body, text, call.caps.continuation, call.caps.thinkingControl);
      const remaining = call.caps.contextTokens - estimateMessages(next["messages"] as ChatMessage[]) - estimate(body["tools"]);
      if (remaining < MIN_CONTINUE_TOKENS) break;
      next["max_tokens"] = Math.min(Number(next["max_tokens"]), remaining);
      const [res, started] = await this.#post(call, next, usage);
      const message = isOk(res) ? firstText(res.json) : null;
      const piece = message === null || wire.splitThinking(message).open ? "" : wire.stripClosedThinking(message).rest;
      if (piece.trim() === "") {
        this.#record(call, next, res, started, "continue:refused", null);
        break;
      }
      text = piece.startsWith(text) ? piece : text + piece;
      const finish = wire.firstChoice(res.json)?.["finish_reason"];
      if (finish === "length") {
        this.#record(call, next, res, started, "continue:cut", null);
        continue;
      }
      const outcome = parseAnswer(text.trim(), finish, parser);
      this.#record(call, next, res, started, `continue:${outcome.ok ? "ok" : outcome.reason}`, null);
      return outcome.ok ? outcome : { ...outcome, reasoning: cut.reasoning };
    }
    return { ...cut, answer: null, message: `${cut.message}; continuing it did not finish the answer` };
  }

  // One record and one log line per request. Never includes headers or keys (I12).
  #record(call: Call, body: Json, res: HttpResponse | null, started: number, outcome: string, errorClass: string | null): void {
    const ms = this.#since(started);
    const finish = wire.firstChoice(res?.json)?.["finish_reason"];
    const error = res !== null && !isOk(res) ? redact(errorText(res)).replace(/\s+/g, " ").slice(0, 300) : null;
    const usage = res === null ? null : usageOf(body, res);
    this.#o.records?.write({
      role: call.role, label: call.label, profile: call.profile.name, model: call.caps.modelId,
      prompt_hash: createHash("sha256").update(JSON.stringify(body["messages"])).digest("hex"),
      usage, ms, finish_reason: typeof finish === "string" ? finish : null, outcome,
      error_class: errorClass, status: res?.status ?? null, error,
    });
    if (this.#o.records?.transcriptsEnabled) {
      const choice = res === null ? null : wire.firstChoice(res.json);
      const msg = choice !== null && isObject(choice["message"]) ? choice["message"] : null;
      this.#o.records.writeTranscript({
        role: call.role,
        label: call.label,
        model: call.caps.modelId,
        outcome,
        finish_reason: typeof finish === "string" ? finish : null,
        ms,
        usage,
        messages: body["messages"] ?? null,
        tools: body["tools"] ?? null,
        reply: typeof msg?.["content"] === "string" ? msg["content"] : null,
        tool_calls: Array.isArray(msg?.["tool_calls"]) ? msg["tool_calls"] : null,
      });
    }
    this.#log(`model.${call.label}`, outcome, taskOf(call), `role=${call.role} profile=${call.profile.name} model=${call.caps.modelId} ` +
      `status=${res?.status ?? "-"} ms=${ms}${error === null ? "" : ` error=${error.slice(0, 120)}`}`);
  }

  // Count a reply that ran out of room thinking; at THINKING_STRIKES the role stops thinking.
  #strike(call: Call): void {
    const count = (this.#strikes.get(call.role) ?? 0) + 1;
    this.#strikes.set(call.role, count);
    if (count === THINKING_STRIKES) {
      this.#log("model.thinking", "off", taskOf(call), `role=${call.role} asks with thinking off from now on: ${count} replies ran out of room thinking`);
    }
  }

  #log(action: string, outcome: string, task: string, detail: string): void {
    this.#o.log?.write({ action, outcome, task, detail, run: this.#o.runId ?? "-" });
  }

  #since(started: number): number {
    return Math.round(this.#clock() - started);
  }
}

class BusyError extends Error {}

function taskOf(call: Call): string {
  return taskOfLabel(call.label) ?? "-";
}

function bad(reason: string, message: string, extra: Partial<Bad> = {}): Bad {
  return { ok: false, reason, message, answer: null, reasoning: null, unread: false, ...extra };
}

function firstText(json: unknown): string | null {
  const content = wire.firstMessage(json)?.["content"];
  return typeof content === "string" ? content : null;
}

// Fit the request and build it for the probed modes.
function buildBody(call: Call, messages: Messages, schema: Json | null, json: boolean, tools: readonly unknown[] | null, reserved: number): Json {
  const { caps, profile } = call;
  const sent = wireMessages(messages, profile, caps, schema, json, tools === null);
  const prompt = estimateMessages(sent) + estimate(tools) + (caps.structuredOutput === "json_schema" ? estimate(schema) : 0);
  if (caps.contextTokens - prompt - reserved < 0) {
    throw new ContextOverflowError(`${call.label}: needs ~${prompt} prompt tokens + ${reserved} output tokens, the context is ${caps.contextTokens}`);
  }
  const body: Json = { model: caps.modelId, messages: sent, max_tokens: reserved, stream: false };
  if (profile.temperature !== null) body["temperature"] = profile.temperature;
  if (tools !== null) body["tools"] = tools;
  if (json && caps.structuredOutput === "json_schema" && schema !== null) {
    body["response_format"] = { type: "json_schema", json_schema: { name: "output", strict: true, schema } };
  } else if (json && caps.structuredOutput === "json_object") {
    body["response_format"] = { type: "json_object" };
  }
  return { ...body, ...wire.thinkingOn(profile.thinking, caps.thinkingControl) };
}

// The profile's fixed notes go before the per-call schema, so servers can reuse more of the prompt.
function wireMessages(messages: Messages, profile: Profile, caps: Capabilities, schema: Json | null, json: boolean, flatten: boolean): ChatMessage[] {
  const format = !json || caps.structuredOutput === "json_schema" ? ""
    : schema ? `Reply with only JSON matching this schema:\n${JSON.stringify(schema)}` : "Reply with only JSON.";
  const system = [messages.system, profile.promptNotes ?? "", format].filter((s) => s !== "").join("\n\n");
  const history = messages.history ?? [];
  return [
    ...(system === "" ? [] : [{ role: "system", content: system }]),
    ...(flatten ? wire.flattenToolHistory(history) : history),
    { role: "user", content: messages.user },
  ];
}

function outputRoom(text: string): number | null {
  const most = AT_MOST.exec(text);
  if (most) return Number(most[1] ?? most[2]);
  const detail = CONTEXT_DETAIL.exec(text);
  const room = detail ? Number(detail[1]) - Number(detail[2]) : 0;
  return room > 0 ? room : null;
}

// For servers that reject strict mode, or json_schema as a whole.
function relaxSchema(body: Json, text: string): [string, Json] | null {
  const format = body["response_format"];
  if (!isObject(format) || format["type"] !== "json_schema" || BAD_OUTPUT.test(text) || OVERFLOW.test(text)) return null;
  const inner = format["json_schema"];
  if (STRICT_SCHEMA.test(text) && isObject(inner) && inner["strict"]) {
    return ["schema:relaxed", { ...body, response_format: { ...format, json_schema: wire.without(inner, "strict") } }];
  }
  return SCHEMA_UNSUPPORTED.test(text) ? ["schema:json_object", { ...body, response_format: { type: "json_object" } }] : null;
}

function retryAfterMs(header: string | null): number | null {
  const text = header?.trim() ?? "";
  if (text === "") return null;
  const ms = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - Date.now();
  return Number.isNaN(ms) ? null : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** @throws ModelUnavailableError on an HTTP error that is not about the output */
function classify(call: Call, res: HttpResponse, json: boolean, parser: ((v: unknown) => unknown) | undefined, toolsOffered: boolean): Outcome {
  const text = redact(errorText(res)).slice(0, 200);
  if (!isOk(res)) {
    if (!BAD_OUTPUT.test(errorText(res))) throw new ModelUnavailableError(`${call.label}: HTTP ${res.status}: ${text}`);
    const cutOff = CUT_OFF.test(errorText(res));
    return bad(cutOff ? "model.truncated" : "model.invalid_json", `the server rejected the output: ${text}`, { unread: !cutOff });
  }
  if (isObject(res.json) && res.json["error"] && !("choices" in res.json)) throw new ModelUnavailableError(`${call.label}: HTTP ${res.status}: ${text}`);
  const message = wire.firstMessage(res.json);
  if (message === null) return bad("model.empty", "no message in the reply");
  return classifyMessage(message, wire.firstChoice(res.json)?.["finish_reason"], json, parser, toolsOffered);
}

function classifyMessage(message: Json, finish: unknown, json: boolean, parser: ((v: unknown) => unknown) | undefined, toolsOffered: boolean): Outcome {
  const calls = Array.isArray(message["tool_calls"]) ? message["tool_calls"].filter(isObject) : [];
  const split = wire.splitThinking(message["content"]);
  const separate = wire.reasoningField(message);
  const reasoning = (separate ?? split.reasoning.replace(/<\/?think>/gi, "").trim()) || null;
  const cut = finish === "length";
  if (calls.length > 0) {
    if (cut) return bad("model.truncated", 'tool call cut off at the output limit (finish_reason="length")', { reasoning });
    if (toolsOffered) return { ok: true, text: split.answer, value: undefined, toolCalls: calls };
    return bad("model.schema_mismatch", "a tool call where an answer was required");
  }
  if (split.answer === "") {
    const thought = split.open || split.reasoning !== "" || separate !== null;
    const reason = !cut ? "model.empty" : thought ? "model.thinking_exhausted" : "model.truncated";
    return bad(reason, `no answer (finish_reason=${JSON.stringify(finish ?? null)})`, { reasoning: cut ? reasoning : null });
  }
  if (!json) return { ok: true, text: split.answer, value: undefined, toolCalls: [] };
  const outcome = parseAnswer(split.answer, finish, parser);
  return outcome.ok || !cut ? outcome : { ...outcome, answer: wire.rawAnswer(wire.contentText(message["content"])), reasoning };
}

function parseAnswer(answer: string, finish: unknown, parser: ((v: unknown) => unknown) | undefined): Outcome {
  try {
    const value = wire.extractJson(answer);
    return { ok: true, text: answer, value: parser ? parser(value) : value, toolCalls: [] };
  } catch (error) {
    if (error instanceof ParseError) return bad("model.schema_mismatch", error.message);
    if (error instanceof SyntaxError) return bad(finish === "length" ? "model.truncated" : "model.invalid_json", "the reply is not valid JSON");
    throw error;
  }
}

// The retry's request with the reasoning of the unusable reply added to the last message, cut from its start to fit the
// context. The same object when there is no reasoning or too little room for it.
function withReasoning(call: Call, body: Json, cut: Bad): Json {
  if (cut.reasoning === null || Buffer.byteLength(cut.reasoning) < MIN_CARRIED_BYTES) return body;
  const note = cut.reason === "model.thinking_exhausted" ? CARRY_NOTE : CARRY_NOTE_OTHER;
  const messages = [...(body["messages"] as ChatMessage[])];
  const prompt = estimateMessages(messages) + estimate(note) + 16 + estimate(body["tools"]) + estimate(body["response_format"]);
  const keep = Math.floor((call.caps.contextTokens - prompt - Number(body["max_tokens"])) * BYTES_PER_TOKEN);
  if (keep < MIN_CARRIED_BYTES) return body;
  const bytes = Buffer.from(cut.reasoning);
  const notes = bytes.length > keep ? `...${bytes.subarray(bytes.length - (keep - 3)).toString("utf8").replace(/^\uFFFD+/, "")}` : cut.reasoning;
  const last = messages.pop() ?? { role: "user", content: "" };
  messages.push({ ...last, content: `${wire.contentText(last.content)}\n\n${note}\n<reasoning>\n${notes}\n</reasoning>` });
  return { ...body, messages };
}

// {"items": [...]} with exactly n entries, each through parser.
function batchParser<T>(parser: (value: unknown) => T, n: number): (value: unknown) => T[] {
  return (value) => {
    const list = isObject(value) ? value["items"] : value;
    if (!Array.isArray(list) || list.length !== n) return parse.fail("items", `array of ${n} entries`, list);
    return list.map((item, i) => {
      try {
        return parser(item);
      } catch (error) {
        throw error instanceof ParseError ? new ParseError(`items[${i}]: ${error.message}`) : error;
      }
    });
  };
}

function batchSchema(schema: Json, n: number): Json {
  return { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: schema, minItems: n, maxItems: n } } };
}

// A rejected request costs nothing unless the server reported usage or generated a reply it then cut.
function addUsage(total: Usage, body: Json, res: HttpResponse): void {
  const reported = isObject(res.json) && isObject(res.json["usage"]) && Object.keys(res.json["usage"]).length > 0;
  if (!isOk(res) && !reported && !CUT_OFF.test(errorText(res))) return;
  const u = usageOf(body, res);
  total.in += u.in;
  total.out += u.out;
  total.thinking += u.thinking;
  total.cached += u.cached;
}

/**
 * What one request cost: the server's own counts when it sends them, else estimates. A reply cut off at the length limit
 * generated its whole output allowance, so that is what it costs, even when the server sent no usage (a field report
 * showed 59 tokens out for two cut-off replies that took nearly five minutes).
 */
function usageOf(body: Json, res: HttpResponse): Usage {
  const reported = isObject(res.json) && isObject(res.json["usage"]) ? res.json["usage"] : {};
  const message = wire.firstMessage(res.json) ?? {};
  const reasoning = estimate(wire.reasoningField(message));
  const calls = Array.isArray(message["tool_calls"]) && message["tool_calls"].length > 0 ? message["tool_calls"] : null;
  const cut = wire.firstChoice(res.json)?.["finish_reason"] === "length" || (!isOk(res) && CUT_OFF.test(errorText(res)));
  const details = isObject(reported["completion_tokens_details"]) ? reported["completion_tokens_details"] : {};
  const prompt = tokenCount(reported["prompt_tokens"]) ?? estimateMessages(body["messages"] as ChatMessage[]);
  return {
    in: prompt,
    out: tokenCount(reported["completion_tokens"]) ?? (cut ? Number(body["max_tokens"]) : estimate(message["content"]) + reasoning + estimate(calls)),
    thinking: tokenCount(details["reasoning_tokens"]) ?? reasoning,
    cached: Math.min(cachedOf(res.json), prompt),
  };
}
