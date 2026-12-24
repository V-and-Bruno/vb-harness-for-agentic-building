// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { ChatMessage } from "./wire.ts";
import { isObject } from "../parse.ts";

// Token estimates without a tokenizer. Deliberately pessimistic (about 3 bytes per token), so a request that fits by
// estimate also fits on the server; the server's "at most N" and overflow replies cover the rest.

export const BYTES_PER_TOKEN = 3;
export const MESSAGE_OVERHEAD = 4;
const IMAGE_ALLOWANCE = 1024;

/** @returns an estimate for text; other values are measured as JSON */
export function estimate(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return Math.ceil(Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value)) / BYTES_PER_TOKEN);
}

/** @returns an estimate for chat messages with their overhead, tool calls and pictures */
export function estimateMessages(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + MESSAGE_OVERHEAD + estimateContent(m.content) + estimate(m.name) + estimate(m.tool_call_id) +
    (m.tool_calls && m.tool_calls.length > 0 ? estimate(m.tool_calls) : 0), 0);
}

function estimateContent(content: unknown): number {
  if (!Array.isArray(content)) return estimate(content);
  return content.reduce((sum: number, part: unknown) => {
    if (isObject(part) && part["type"] === "text") return sum + estimate(part["text"]);
    if (isObject(part) && part["type"] === "image_url") return sum + IMAGE_ALLOWANCE;
    return sum + estimate(part);
  }, 0);
}
