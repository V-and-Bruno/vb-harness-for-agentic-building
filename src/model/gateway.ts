// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ModelUnavailableError, messageOf } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { type AskOptions, type Assistants, TOOL_URL } from "../providers/assistants.ts";
import type { HttpLike, HttpResponse, RequestOptions } from "./http.ts";
import type { Capabilities } from "./probe.ts";
import type { Profile } from "./profiles.ts";
import type { Stream, StreamRequest, StreamResult } from "./stream.ts";
import type { TokenUse } from "./usage.ts";
import type { ChatMessage } from "./wire.ts";

const PATH = /^(tool:[a-z][a-z0-9-]*)\/(models|chat\/completions)$/;

/**
 * Lets a signed-in assistant stand where a model server does. Requests to "tool:<id>" are answered by the tool in the
 * same shape a server uses, so the model client, the roles and the chat need not know the difference; everything else goes
 * to the real HTTP client.
 */
export class Gateway implements HttpLike {
  readonly #http: HttpLike;
  readonly #assistants: Assistants;

  constructor(http: HttpLike, assistants: Assistants) {
    this.#http = http;
    this.#assistants = assistants;
  }

  async get(url: string, options?: RequestOptions): Promise<HttpResponse> {
    const [, base] = PATH.exec(url) ?? [];
    if (base === undefined) return this.#http.get(url, options);
    const { id, label } = this.#assistants.get(TOOL_URL.exec(base)?.[1] ?? "");
    if (!this.#assistants.installed(id)) throw new ModelUnavailableError(`${label} is not installed on this computer`);
    const models = await this.#assistants.modelsOf(id);
    return reply(200, { data: models.map((m) => ({ id: m.id })) });
  }

  async post(url: string, payload: unknown, options: RequestOptions = {}): Promise<HttpResponse> {
    const [, base] = PATH.exec(url) ?? [];
    if (base === undefined) return this.#http.post(url, payload, options);
    const body = isObject(payload) ? payload : {};
    try {
      let usage = null as TokenUse | null;
      const text = await this.#assistants.ask({ onUsage: (u) => { usage = u; }, id: TOOL_URL.exec(base)?.[1] ?? "", model: String(body["model"] ?? "default"), prompt: promptOf(messagesOf(body)), images: picturesOf(messagesOf(body)), timeoutSec: options.timeoutSec ?? 900, signal: options.signal });
      options.signal?.throwIfAborted();
      return reply(200, { choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], ...usageJson(usage) });
    } catch (error) {
      // Not a 429 or 503: those are asked again at once, and a tool at its limit would only say no again.
      if (error instanceof ModelUnavailableError) return reply(502, { error: { message: messageOf(error) } });
      throw error;
    }
  }

  /** @returns what a tool can do, without asking it anything; null for a server, which is probed */
  async capabilities(profile: Profile): Promise<Capabilities | null> {
    const id = TOOL_URL.exec(profile.baseUrl)?.[1];
    if (id === undefined) return null;
    const { contextTokens } = this.#assistants.get(id);
    const model = profile.model === "auto" ? "default" : profile.model;
    const images = await this.#assistants.seesImages(id, model) ? "native" : "none";
    return { modelId: model, contextTokens: profile.contextTokens === "probe" ? contextTokens : profile.contextTokens, contextSource: "profile", structuredOutput: "prompt",
      toolCalls: "none", thinkingControl: "none", reasoning: "none", promptTps: null, genTps: null, continuation: "none", images, streamUsage: "none" };
  }
}

/** What an answer from a tool may use besides the conversation. */
export type AssistantExtras = Pick<AskOptions, "readFrom" | "mcp" | "onRead">;

/** Streams a chat reply from a server or an assistant, whichever the profile names. */
export class AnyStream {
  readonly #stream: Pick<Stream, "call">;
  readonly #assistants: Assistants;

  constructor(stream: Pick<Stream, "call">, assistants: Assistants) {
    this.#stream = stream;
    this.#assistants = assistants;
  }

  /** @throws ModelUnavailableError */
  async call(request: StreamRequest & { assistant?: AssistantExtras }): Promise<StreamResult> {
    const id = TOOL_URL.exec(request.profile.baseUrl)?.[1];
    if (id === undefined) return this.#stream.call(request);
    let usage = null as TokenUse | null;
    await this.#assistants.ask({ id, model: request.model === "auto" ? "default" : request.model, thinking: request.thinking?.level ?? null, prompt: promptOf(request.messages), images: picturesOf(request.messages), timeoutSec: request.profile.timeoutSec, signal: request.signal, ...request.assistant,
      onText: (text) => request.onPiece({ kind: "text", text }), onThinking: (text) => request.onPiece({ kind: "thinking", text }), onUsage: (u) => { usage = u; } });
    return { finish: request.signal?.aborted ? "stopped" : "stop", calls: [], ...(usage === null ? {} : { usage }) };
  }
}

/** @returns a conversation's pictures as data URLs, in order: the text of the conversation speaks of them by number */
export function picturesOf(messages: readonly ChatMessage[]): string[] { return messages.flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap(pictureIn) : [])); }

const pictureIn = (part: unknown): string[] => (isObject(part) && isObject(part["image_url"]) && typeof part["image_url"]["url"] === "string" ? [part["image_url"]["url"]] : []);

/** @returns a conversation as one text: a tool takes a single request, on its standard input */
export function promptOf(messages: readonly ChatMessage[]): string {
  let pictures = 0;
  const textOf = (m: ChatMessage): string => {
    if (typeof m.content === "string") return m.content;
    if (!Array.isArray(m.content)) return "";
    return m.content.map((p: unknown) => (pictureIn(p).length > 0 ? `[Picture ${pictures += 1}]` : isObject(p) && typeof p["text"] === "string" ? p["text"] : "")).filter((t) => t !== "").join("\n\n");
  };
  const system = messages.filter((m) => m.role === "system").map(textOf);
  const turns = messages.filter((m) => m.role !== "system");
  const [only] = turns;
  if (turns.length === 1 && only?.role === "user") return [...system, textOf(only)].join("\n\n");
  const said = turns.map((m) => `## ${m.role === "assistant" ? "Assistant" : m.role === "user" ? "User" : "Result"}\n${textOf(m)}`);
  return [...system, "The conversation so far, oldest first. Write only the assistant's next message.", ...said].join("\n\n");
}

// In the words a server uses; nothing when the tool did not count.
const usageJson = (u: TokenUse | null): Json => (u === null ? {} : { usage: { prompt_tokens: u.in, completion_tokens: u.out, prompt_tokens_details: { cached_tokens: u.cached } } });

const messagesOf = (body: Json): ChatMessage[] => (Array.isArray(body["messages"]) ? (body["messages"] as ChatMessage[]) : []);

function reply(status: number, json: Json): HttpResponse { return { status, body: JSON.stringify(json), json, retryAfter: null }; }
