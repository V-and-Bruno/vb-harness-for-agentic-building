// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { type Json, isObject } from "../parse.ts";

/** What a reply cost, as the server counted it. cached: how many of the `in` tokens it still had in memory; 0 when it does not say. */
export interface TokenUse {
  in: number;
  out: number;
  cached: number;
  /** about how long reading the cached tokens would have taken, at the speed measured on this model; absent when that is not known */
  savedMs?: number;
}

/** @returns value when it is a whole number of tokens, else null */
export function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

const objectAt = (value: unknown, key: string): Json => (isObject(value) && isObject(value[key]) ? value[key] : {});

/** @returns prompt tokens the server says it reused, in any of the places servers write it; 0 when it says nothing */
export function cachedOf(json: unknown): number {
  const usage = objectAt(json, "usage");
  return Math.max(...[objectAt(usage, "prompt_tokens_details")["cached_tokens"], usage["cached_tokens"], usage["cache_read_input_tokens"], objectAt(json, "timings")["cache_n"]].map((v) => tokenCount(v) ?? 0));
}

/** @returns the server's own counts, or null when it did not count the prompt: nothing is estimated here */
export function reportedUse(json: unknown): TokenUse | null {
  const [usage, timings] = [objectAt(json, "usage"), objectAt(json, "timings")];
  const cached = cachedOf(json);
  const read = tokenCount(timings["prompt_n"]); // only the part that was not reused
  const prompt = tokenCount(usage["prompt_tokens"]) ?? (read === null ? null : read + cached);
  if (prompt === null) return null;
  return { in: prompt, out: tokenCount(usage["completion_tokens"]) ?? tokenCount(timings["predicted_n"]) ?? 0, cached: Math.min(cached, prompt) };
}

/** @returns the sum of what several requests cost; null when none was counted */
export function sumUse(all: readonly (TokenUse | null | undefined)[]): TokenUse | null {
  return all.reduce<TokenUse | null>((sum, u) => (u ? { in: (sum?.in ?? 0) + u.in, out: (sum?.out ?? 0) + u.out, cached: (sum?.cached ?? 0) + u.cached,
    ...(sum?.savedMs === undefined && u.savedMs === undefined ? {} : { savedMs: (sum?.savedMs ?? 0) + (u.savedMs ?? 0) }) } : sum), null);
}

/** @param promptTps tokens a second the model reads, as the probe measured it; null when unknown @returns use, with the time it saved */
export function withTime<T extends TokenUse>(use: T, promptTps: number | null): T {
  return use.cached > 0 && promptTps !== null && promptTps > 0 ? { ...use, savedMs: Math.round((1000 * use.cached) / promptTps) } : use;
}

/** @returns the tokens for a log line; reuse is named only when there was some */
export function tokensOf(u: TokenUse): { in: number; out: number; cached?: number; savedMs?: number } {
  return { in: u.in, out: u.out, ...(u.cached > 0 ? { cached: u.cached } : {}), ...(u.savedMs === undefined ? {} : { savedMs: u.savedMs }) };
}
