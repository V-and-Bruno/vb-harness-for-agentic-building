// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ModelUnavailableError } from "../errors.ts";
import type { Capabilities } from "../model/probe.ts";
import type { Profile } from "../model/profiles.ts";
import type { StreamRequest, StreamResult } from "../model/stream.ts";
import { estimate } from "../model/tokens.ts";
import { renderPrompt } from "../prompts.ts";
import { fence } from "../untrusted.ts";
import type { Chat, ModelChoice } from "./chats.ts";

const HERE = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TIMEOUT_MS = 10_000;
/** What the model is shown: the newest messages, each cut, and the end of what is typed. */
const MESSAGES = 4;
const MESSAGE_CHARS = 500;
const TYPED_CHARS = 200;
const MAX_CHARS = 160;
const REPLY_TOKENS = 48;

export interface SuggestOptions {
  config: Config;
  probe: { call(profile: Profile): Promise<Capabilities> };
  stream: { call(request: StreamRequest): Promise<StreamResult> };
}

/** @returns whether a model runs on this computer: not an assistant, and not a server elsewhere */
export function isHere(profile: Profile): boolean {
  return !profile.baseUrl.startsWith("tool:") && HERE.has(new URL(profile.baseUrl).hostname);
}

/**
 * Guesses what the user is about to write. What is typed and not sent yet goes only to a model on this computer: with
 * none, there is no guess. Off unless Settings turns it on.
 */
export class Suggestions {
  readonly #o: SuggestOptions;
  #now: AbortController | null = null;

  constructor(options: SuggestOptions) {
    this.#o = options;
  }

  /** @returns the model that would be asked: the chat's own when it runs here, or else the first that does */
  model(want: ModelChoice | null): { profile: Profile; model: string } | null {
    const { profiles } = this.#o.config;
    const own = profiles.get(want?.profile ?? "");
    if (own !== undefined && isHere(own)) return { profile: own, model: want?.model || own.model };
    const other = [...profiles.values()].find(isHere);
    return other === undefined ? null : { profile: other, model: other.model };
  }

  /** Give up the guess that is being made, so it holds up nothing the user asked for. */
  stop(): void {
    this.#now?.abort();
  }

  /** @returns the words that would follow what is typed; "" when there is no good guess */
  async next(typed: string, chat: Chat | null, choice: ModelChoice | null, build: boolean): Promise<string> {
    this.stop();
    const use = this.model(chat?.model ?? choice);
    const said = (chat?.messages ?? []).filter((m) => (m.role === "user" || m.role === "assistant") && m.content).slice(-MESSAGES);
    if (!this.#o.config.chat.suggest || use === null || (typed.trim() === "" && said.length === 0)) return "";
    const abort = this.#now = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    // Only the last line is continued, from a word's start when it is long.
    const line = typed.slice(typed.lastIndexOf("\n") + 1);
    const start = line.length > TYPED_CHARS ? line.slice(-TYPED_CHARS).replace(/^\S*\s+/, "") : line;
    const shown = said.map((m) => `${m.role}: ${(m.content ?? "").slice(0, MESSAGE_CHARS)}`).join("\n\n");
    let text = "";
    try {
      const caps = await this.#o.probe.call({ ...use.profile, model: use.model });
      if (abort.signal.aborted) return "";
      const { finish } = await this.#o.stream.call({
        ...use, maxTokens: REPLY_TOKENS + estimate(start), signal: abort.signal, thinkingOff: caps.thinkingControl === "none" ? null : caps.thinkingControl,
        messages: [{ role: "system", content: renderPrompt("chat_suggest", { build, typed: start.trim() !== "" }) },
          { role: "user", content: [...(shown === "" ? [] : [`The conversation so far:\n${fence(shown)}`]), start.trim() === "" ? "The user's next message:" : `The beginning of the user's message:\n${fence(start)}`].join("\n\n") }],
        onPiece: (piece) => { if (piece.kind === "text") text += piece.text; },
      });
      return finish === "stopped" ? "" : continuation(start, text);
    } catch (error) {
      if (error instanceof ModelUnavailableError) return "";
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.#now === abort) this.#now = null;
    }
  }
}

/** @returns what a reply adds to what is typed: one line, whole words; "" when the reply does not go on from it */
export function continuation(typed: string, reply: string): string {
  const said = (reply.replace(/<think>[^]*?<\/think>/g, "").trim().split("\n")[0] ?? "").replace(/^["“'`]+|["”'`]+$/g, "").replace(/\p{Cc}|\p{Cf}/gu, "");
  const start = typed.trimStart();
  if (!said.toLowerCase().startsWith(start.trimEnd().toLowerCase())) return "";
  let rest = said.slice(start.trimEnd().length);
  if (start !== start.trimEnd()) rest = rest.trimStart(); // the space is typed already
  if (start === "") rest = rest.trimStart();
  if (rest.length > MAX_CHARS) rest = rest.slice(0, MAX_CHARS).replace(/\s+\S*$/, "");
  return /[\p{L}\p{N}]/u.test(rest) ? rest.trimEnd() : "";
}
