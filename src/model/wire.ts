// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { type Json, isObject } from "../parse.ts";
import type { Thinking } from "./profiles.ts";

// Request and reply details shared by the probe and the client. Nothing here depends on which model answers: each
// thinking control is a generic request parameter, chosen by the probe or the profile.

/** One message in the OpenAI chat format (server field names). */
export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
}

/** Request fields that turn thinking off, per control. */
export const THINKING_OFF = {
  chat_template_kwargs: { chat_template_kwargs: { enable_thinking: false } },
  reasoning_effort: { reasoning_effort: "none" },
  budget: { thinking_budget_tokens: 0 },
  none: {},
} as const;
export type ThinkingControl = keyof typeof THINKING_OFF;
export const THINKING_CONTROLS = Object.keys(THINKING_OFF) as ThinkingControl[];

/**
 * Request fields that make a server continue a final assistant message instead of starting a new reply. "prefill"
 * servers do it when the last message is the assistant's; "none" cannot.
 */
export const CONTINUE = {
  prefill: {},
  continue_final_message: { continue_final_message: true, add_generation_prompt: false },
  none: null,
} as const;
export type Continuation = keyof typeof CONTINUE;

const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
const THINK_OPEN = /<think>/i;
const THINK_CLOSE = /<\/think>/i;
const CODE_FENCE = /```([^\r\n]*)\r?\n([\s\S]*?)\r?\n?```/g;

/** @returns fields for a normal request: thinking as the profile configures it, through the effective control */
export function thinkingOn(thinking: Thinking, control: ThinkingControl): Json {
  if (control === "reasoning_effort") return { reasoning_effort: thinking.effort };
  if (control === "budget" && thinking.budgetTokens !== null) return { thinking_budget_tokens: thinking.budgetTokens };
  return {};
}

/** @returns the request body with thinking turned off through control */
export function thinkingOff(body: Json, control: ThinkingControl): Json {
  return { ...without(body, "chat_template_kwargs", "reasoning_effort", "thinking_budget_tokens"), ...THINKING_OFF[control] };
}

/**
 * A request that asks the model to go on with a reply it started: the partial reply becomes the last message, as the
 * assistant's, and thinking is off, since the model had finished thinking before it began answering. The response
 * format is dropped: a grammar would start again at its root instead of mid-answer.
 */
export function continuation(body: Json, partial: string, mode: Continuation, control: ThinkingControl): Json {
  const messages = [...(body["messages"] as ChatMessage[]), { role: "assistant", content: partial }];
  return { ...thinkingOff(without(body, "response_format", "tools", "tool_choice"), control), messages, ...CONTINUE[mode] };
}

/**
 * @returns the answer part of a reply, think blocks removed and its end kept exactly as sent, so a continuation joins it
 *   without losing or adding a space
 */
export function rawAnswer(content: string): string {
  const { rest } = stripClosedThinking(content);
  const open = THINK_OPEN.exec(rest);
  return (open ? rest.slice(0, open.index) : rest).trimStart();
}

export interface SplitReply {
  answer: string;
  reasoning: string;
  /** a think block never closed */
  open: boolean;
}

/** Separate inline reasoning from the answer. A reply that is valid JSON is left alone, with any "<think>" inside its strings. */
export function splitThinking(content: unknown): SplitReply {
  const text = typeof content === "string" ? content : contentText(content);
  const trimmed = text.trim();
  if ((!THINK_OPEN.test(text) && !THINK_CLOSE.test(text)) || tryJson(trimmed) !== undefined) return { answer: trimmed, reasoning: "", open: false };
  const { rest, reasoning } = stripClosedThinking(text);
  const open = THINK_OPEN.exec(rest);
  if (open) return { answer: rest.slice(0, open.index).trim(), reasoning: [...reasoning, rest.slice(open.index)].join("\n"), open: true };
  return { answer: rest.trim(), reasoning: reasoning.join("\n"), open: false };
}

/** Remove closed <think> blocks, and text before an unmatched </think> (a template that opens the block itself). */
export function stripClosedThinking(text: string): { rest: string; reasoning: string[] } {
  const reasoning: string[] = [...(text.match(THINK_BLOCK) ?? [])];
  let rest = text.replace(THINK_BLOCK, "");
  for (let close = THINK_CLOSE.exec(rest); close !== null; close = THINK_CLOSE.exec(rest)) {
    const open = THINK_OPEN.exec(rest);
    if (open !== null && open.index < close.index) break;
    const end = close.index + close[0].length;
    reasoning.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return { rest, reasoning };
}

/** @returns the separately sent reasoning of a reply message or delta, or null */
export function reasoningField(message: Json): string | null {
  const found = [message["reasoning_content"], message["reasoning"]].find((r) => typeof r === "string" && r !== "");
  return (found as string | undefined) ?? null;
}

/**
 * Parse JSON from a reply that may be wrapped in a code fence or surrounded by prose.
 * @throws SyntaxError when there is none
 */
export function extractJson(text: string): unknown {
  const whole = text.trim();
  const direct = tryJson(whole);
  if (direct !== undefined) return direct;
  const fences = [...whole.matchAll(CODE_FENCE)].map((m) => ({ json: /^json\b/i.test((m[1] ?? "").trim()), body: (m[2] ?? "").trim() })).filter((f) => f.body !== "");
  const bodies = [...fences.filter((f) => f.json), ...fences.filter((f) => !f.json)].map((f) => f.body);
  for (const attempt of [(s: string) => tryJson(s), (s: string) => tryJson(repairJson(s))]) {
    for (const body of bodies) {
      const value = attempt(body);
      if (value !== undefined) return value;
    }
  }
  for (const span of balancedSpans(whole)) {
    const value = tryJson(span) ?? tryJson(repairJson(span));
    if (value !== undefined) return value;
  }
  throw new SyntaxError("no JSON value found");
}

/** @returns the parsed value, or undefined when text is not JSON */
export function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Each balanced {...} or [...] span in text, respecting JSON strings and escapes. */
function* balancedSpans(text: string): Generator<string> {
  for (let start = text.search(/[{[]/); start !== -1 && start < text.length; start += 1) {
    if (text[start] !== "{" && text[start] !== "[") continue;
    const stack: string[] = [];
    let inString = false;
    for (let j = start; j < text.length; j += 1) {
      const c = text[j];
      if (inString) {
        if (c === "\\") j += 1;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === "{" || c === "[") {
        stack.push(c === "{" ? "}" : "]");
      } else if (c === "}" || c === "]") {
        if (stack.pop() !== c) break;
        if (stack.length === 0) {
          yield text.slice(start, j + 1);
          break;
        }
      }
    }
  }
}

/**
 * Repairs that cannot change what a reply means: a comma before a closing bracket, a doubled comma, and a line break or
 * tab written as itself inside a string. A cut-off reply is not completed and a missing quote is not guessed, since
 * either could turn half an edit into an accepted one.
 */
export function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let comma = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (inString) {
      if (c === "\\") {
        out += c + text.charAt(i + 1);
        i += 1;
        continue;
      }
      if (c === '"') inString = false;
      out += c < " " ? JSON.stringify(c).slice(1, -1) : c;
      continue;
    }
    if (c === ",") {
      comma = true; // held back until the next character shows whether it belongs
      continue;
    }
    if (comma && !/\s/.test(c)) {
      if (c !== "}" && c !== "]") out += ",";
      comma = false;
    }
    if (c === '"') inString = true;
    out += c;
  }
  return comma ? `${out},` : out;
}

/**
 * Rewrite tool use as plain text. A JSON-only request must not invite another tool call, and models without tool
 * support must never see "tool" messages.
 */
export function flattenToolHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  const names = new Map<string, string>();
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      const asked = m.tool_calls.map((raw) => {
        const call = isObject(raw) ? raw : {};
        const id = text(call["id"]);
        const name = isObject(call["function"]) ? text(call["function"]["name"]) : null;
        if (id && name) names.set(id, name);
        return describeCall(raw) + (id ? ` [id=${id}]` : "");
      });
      return { role: "assistant", content: [contentText(m.content), `I called: ${asked.join(", ")}`].filter(Boolean).join("\n") };
    }
    if (m.role === "tool") {
      const id = text(m.tool_call_id);
      const meta = [text(m.name) ?? names.get(id ?? ""), id ? `id=${id}` : null].filter(Boolean).join(", ");
      return { role: "user", content: `Tool result${meta === "" ? "" : ` (${meta})`}:\n${contentText(m.content)}` };
    }
    return m;
  });
}

/** @returns message content (text, a list of parts, or nothing) as plain text */
export function contentText(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content.map((part: unknown) => {
    if (typeof part === "string") return part;
    if (isObject(part) && part["type"] === "text") return String(part["text"] ?? "");
    return isObject(part) && part["type"] === "image_url" ? "[image]" : JSON.stringify(part);
  }).join("\n");
}

/** @returns an OpenAI tool call in short, e.g. read_file({"path":"src/a.ts"}) */
export function describeCall(call: unknown): string {
  const fn = isObject(call) && isObject(call["function"]) ? call["function"] : {};
  const args = fn["arguments"];
  return `${String(fn["name"] ?? "").slice(0, 40)}(${(typeof args === "string" ? args : JSON.stringify(args ?? "")).slice(0, 160)})`;
}

/** @returns choices[0] of a chat reply, or null */
export function firstChoice(json: unknown): Json | null {
  const choices = isObject(json) ? json["choices"] : null;
  const first: unknown = Array.isArray(choices) ? choices[0] : null;
  return isObject(first) ? first : null;
}

/** @returns choices[0].message of a chat reply, or null */
export function firstMessage(json: unknown): Json | null {
  const message = firstChoice(json)?.["message"];
  return isObject(message) ? message : null;
}

export function without(body: Json, ...keys: string[]): Json {
  return Object.fromEntries(Object.entries(body).filter(([k]) => !keys.includes(k)));
}
