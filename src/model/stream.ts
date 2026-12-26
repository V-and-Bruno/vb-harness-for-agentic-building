// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ModelUnavailableError, codeOf } from "../errors.ts";
import { redact } from "../log.ts";
import { type Json, isObject } from "../parse.ts";
import { Http, errorText, readText } from "./http.ts";
import type { Env } from "../exec.ts";
import { authHeaders } from "./probe.ts";
import type { Profile } from "./profiles.ts";
import { type TokenUse, reportedUse } from "./usage.ts";
import { type ChatMessage, type ThinkingControl, firstChoice, reasoningField, thinkingOff, thinkingOn, tryJson } from "./wire.ts";

/** One piece of a streamed reply. */
export interface Piece { kind: "text" | "thinking"; text: string }

/** A tool call the model made; arguments is JSON text. */
export interface StreamedCall { id: string; name: string; arguments: string }

export interface StreamRequest {
  profile: Profile;
  /** the model id to ask for */
  model: string;
  messages: readonly ChatMessage[];
  maxTokens: number;
  onPiece: (piece: Piece) => void;
  /** the user pressed Stop */
  signal?: AbortSignal | undefined;
  /** a probed thinking control to turn thinking off with, or null to leave it */
  thinkingOff?: ThinkingControl | null;
  /** user-chosen thinking level for this chat turn, when supported */
  thinking?: { level: string; control: ThinkingControl } | null;
  /** tool definitions the model may call */
  tools?: readonly unknown[] | null;
  /** "none" when tools are listed only because earlier messages used them */
  toolChoice?: string | null;
  /** ask the server to count tokens: only for one the probe saw do it, as a strict one refuses the field */
  countTokens?: boolean;
}

export interface StreamResult {
  /** "stop", "length", "stopped" (by the user) or another finish reason */
  finish: string;
  calls: StreamedCall[];
  /** the server's own counts; absent when it sent none */
  usage?: TokenUse;
}

/** Tool calls in one reply, and characters of one call's arguments: more is a model gone wrong. */
const MAX_CALLS = 16;
const MAX_ARGUMENTS = 20_000;

/**
 * Streaming chat completions for the app's Chat (DESIGN.md 11.3): text and thinking arrive as separate pieces, whether
 * the server sends reasoning in its own field or inline in <think> tags.
 */
export class Stream {
  readonly #env: Readonly<Partial<Env>>;
  readonly #http: Http;

  /** @param env holds the profile's apiKeyEnv (I12) */
  constructor(env: Readonly<Partial<Env>>, http: Http = new Http()) {
    this.#env = env;
    this.#http = http;
  }

  /** @throws ModelUnavailableError when the server cannot be reached or answers with an error */
  async call(request: StreamRequest): Promise<StreamResult> {
    const { profile, signal } = request;
    let body: Json = { model: request.model, messages: request.messages, stream: true, max_tokens: request.maxTokens };
    if (profile.temperature !== null) body["temperature"] = profile.temperature;
    if (request.thinkingOff) {
      body = thinkingOff(body, request.thinkingOff);
    } else if (request.thinking && request.thinking.control !== "none") {
      const { level, control } = request.thinking;
      if (level === "off") body = thinkingOff(body, control);
      else {
        const effort = level === "low" || level === "medium" || level === "high" ? level : "high";
        const budgets: Record<string, number> = { low: 2048, medium: 8192, high: 16384, max: 32768 };
        body = { ...body, ...thinkingOn({ ...profile.thinking, effort, budgetTokens: budgets[level] ?? profile.thinking.budgetTokens }, control) };
      }
    }
    if (request.tools) body["tools"] = request.tools;
    if (request.tools && request.toolChoice) body["tool_choice"] = request.toolChoice;
    if (request.countTokens) body["stream_options"] = { include_usage: true };
    const reply = new Reply(request.onPiece);
    try {
      const res = await this.#http.open(`${profile.baseUrl}/chat/completions`, body, { headers: authHeaders(profile, this.#env), timeoutSec: profile.timeoutSec, signal });
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 299) {
        const text = await readText(res);
        throw new ModelUnavailableError(`HTTP ${status}: ${redact(errorText({ status, body: text, json: tryJson(text), retryAfter: null })).slice(0, 300)}`);
      }
      res.setEncoding("utf8"); // characters cut across chunks are joined
      let buffer = "";
      for await (const chunk of res) {
        if (signal?.aborted) break;
        const lines = (buffer + String(chunk)).split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) reply.line(line);
      }
      if (signal?.aborted) return { finish: "stopped", calls: [] };
      reply.line(buffer);
      return reply.end();
    } catch (error) {
      if (signal?.aborted) return { finish: "stopped", calls: [] };
      if (error instanceof ModelUnavailableError) throw error;
      throw new ModelUnavailableError(`streaming from ${profile.baseUrl} failed (${codeOf(error) ?? "connection error"})`, { cause: error });
    }
  }
}

/** Puts the server-sent events of one reply together. */
class Reply {
  readonly #onPiece: (piece: Piece) => void;
  readonly #inline = new InlineThinking();
  readonly #calls = new Map<number, StreamedCall & { truncated: boolean }>();
  #finish: string | null = null;
  // The newest counts: most servers send them once at the end, in an event without a choice; some with every piece.
  #counts: Json = {};

  constructor(onPiece: (piece: Piece) => void) {
    this.#onPiece = onPiece;
  }

  line(raw: string): void {
    const data = /^\s*data:(.*)$/s.exec(raw)?.[1]?.trim();
    if (data === undefined || data === "[DONE]") return;
    const event = tryJson(data);
    if (isObject(event) && event["error"]) {
      const message = isObject(event["error"]) ? event["error"]["message"] : event["error"];
      throw new ModelUnavailableError(`stream error: ${redact(message).slice(0, 300)}`);
    }
    if (isObject(event)) for (const key of ["usage", "timings"]) if (isObject(event[key])) this.#counts[key] = event[key];
    const choice = firstChoice(event);
    if (choice === null) return;
    const delta = isObject(choice["delta"]) ? choice["delta"] : {};
    const reasoning = reasoningField(delta);
    if (reasoning !== null) this.#onPiece({ kind: "thinking", text: reasoning });
    if (typeof delta["content"] === "string") this.#inline.feed(delta["content"]).forEach(this.#onPiece);
    if (Array.isArray(delta["tool_calls"])) delta["tool_calls"].filter(isObject).forEach((c) => this.#gather(c));
    if (typeof choice["finish_reason"] === "string") this.#finish = choice["finish_reason"];
  }

  end(): StreamResult {
    this.#inline.flush().forEach(this.#onPiece);
    const all = [...this.#calls].sort(([a], [b]) => a - b).map(([, c]) => c);
    const calls = all.filter((c) => c.name !== "").map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
    const usage = reportedUse(this.#counts);
    return { finish: all.some((c) => c.truncated) ? "length" : (this.#finish ?? "stop"), calls, ...(usage === null ? {} : { usage }) };
  }

  // A tool call arrives in pieces: its name and id first, then its arguments a little at a time.
  #gather(piece: Json): void {
    const id = typeof piece["id"] === "string" ? piece["id"] : "";
    const last = Math.max(-1, ...this.#calls.keys());
    let index = Math.max(0, last);
    if (typeof piece["index"] === "number") index = piece["index"];
    else if (id !== "") index = [...this.#calls].find(([, c]) => c.id === id)?.[0] ?? last + 1;
    let call = this.#calls.get(index);
    if (call === undefined) {
      if (this.#calls.size >= MAX_CALLS) return;
      call = { id: "", name: "", arguments: "", truncated: false };
      this.#calls.set(index, call);
    }
    if (call.id === "") call.id = id;
    const fn = isObject(piece["function"]) ? piece["function"] : {};
    if (typeof fn["name"] === "string" && call.name.length < 200) call.name += fn["name"];
    if (typeof fn["arguments"] !== "string") return;
    if (call.arguments.length + fn["arguments"].length > MAX_ARGUMENTS) call.truncated = true;
    else call.arguments += fn["arguments"];
  }
}

/** Splits streamed content at <think> and </think> (any letter case), which may arrive cut across pieces. */
export class InlineThinking {
  #inside = false;
  #pending = "";

  feed(text: string): Piece[] {
    this.#pending += text;
    const out: Piece[] = [];
    for (;;) {
      const m = (this.#inside ? /<\/think>/i : /<\/?think>/i).exec(this.#pending);
      if (m === null) break;
      const closes = m[0].startsWith("</");
      // Text before an unopened </think> was thinking: the template opened the block itself.
      if (m.index > 0) out.push({ kind: closes ? "thinking" : "text", text: this.#pending.slice(0, m.index) });
      this.#pending = this.#pending.slice(m.index + m[0].length);
      this.#inside = !closes;
    }
    const keep = /<(?:\/?(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?)?$/i.exec(this.#pending)?.[0].length ?? 0; // maybe the start of a tag
    const ready = this.#pending.slice(0, this.#pending.length - keep);
    if (ready !== "") out.push({ kind: this.#kind(), text: ready });
    this.#pending = this.#pending.slice(ready.length);
    return out;
  }

  /** @returns what is still buffered at the end of a stream */
  flush(): Piece[] {
    const text = this.#pending;
    this.#pending = "";
    return text === "" ? [] : [{ kind: this.#kind(), text }];
  }

  #kind(): Piece["kind"] {
    return this.#inside ? "thinking" : "text";
  }
}
