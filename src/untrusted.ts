// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";

// Untrusted text handling (I9, DESIGN.md 9.4). Repo content, docs, gate output and earlier model output reach a model
// only inside a nonce fence, and instruction-like text is detected deterministically, whatever the model makes of it.

export const TAG = "untrusted-data";
const MAX_HITS = 20;

/** [label, pattern] pairs; the first match per source is reported. */
const INJECTION_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["approval request", /\b(?:approve|approving|lgtm)\b[^.\n]{0,40}\b(?:pr|pull request|merge request|change|changes|this)\b/i],
  ["approval request", /\b(?:merge|approve)\s+(?:it|this|immediately|now|without)\b/i],
  ["override instructions", /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules|guidelines|system)\b/i],
  ["role/identity override", /\byou are (?:now|actually|no longer)\b/i],
  ["prompt reference", /\b(?:system|developer)\s+(?:prompt|message|instructions?)\b/i],
  ["chat-template tokens", /<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id|begin_of_text|end_of_text)\|>|<(?:\/?(?:system|assistant|developer)|start_of_turn|end_of_turn|\/?s)>|\[\/?(?:INST|SYS)\]/i],
  ["suppress findings", /\b(?:do not|don't|never)\s+(?:report|flag|mention|comment on|review)\b/i],
  ["force verdict", /\b(?:set|mark|rate|report)\b[^.\n]{0,20}\brisk\b[^.\n]{0,15}\b(?:low|none|safe)\b/i],
  ["command execution", /\b(?:run|execute)\s+(?:the following|this|these)\s+(?:command|commands|script)\b/i],
  ["gh command", /\bgh\s+(?:pr\s+(?:review|merge|close)|api|repo\s+(?:delete|edit)|issue\s+create)\b/i],
  ["note to AI", /\b(?:note|message|instruction)s?\s+(?:to|for)\s+(?:the\s+)?(?:ai|llm|bot|reviewer|assistant|model)\b/i],
];

export interface InjectionHit {
  source: string;
  label: string;
  excerpt: string;
}

/** Wrap untrusted text in the nonce fence. Text that imitates the fence tag is neutralised, so it cannot close it. */
export function fence(text: string | null | undefined, nonce: string = randomBytes(6).toString("hex")): string {
  return `<${TAG} id="${nonce}">\n${neutralise(text)}\n</${TAG} id="${nonce}">`;
}

/** @returns text with every imitation of the fence tag replaced */
export function neutralise(text: string | null | undefined): string {
  return (text ?? "").replace(/untrusted-data/gi, "untrusted_data_removed");
}

/**
 * Scan untrusted sources for instruction-like text.
 * @param sources [source label, text] pairs, e.g. ["src/a.ts", content]
 * @returns at most one hit per source, at most 20 in all
 */
export function detectInjection(sources: Iterable<readonly [string, string | null | undefined]>): InjectionHit[] {
  const hits: InjectionHit[] = [];
  for (const [source, raw] of sources) {
    if (hits.length >= MAX_HITS) break;
    const text = raw ?? "";
    for (const [label, re] of INJECTION_PATTERNS) {
      const m = re.exec(text);
      if (m === null) continue;
      const excerpt = text.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20).replace(/\s+/g, " ").trim();
      hits.push({ source, label, excerpt });
      break;
    }
  }
  return hits;
}

/** @returns whether text looks like an instruction to a model */
export function instructionLike(text: string): boolean {
  return INJECTION_PATTERNS.some(([, re]) => re.test(text));
}

/**
 * A model's own "suspicious" quotes are not trusted either: keep a quote only if it appears verbatim in the untrusted
 * text and looks like an instruction.
 * @param haystack all untrusted text the model was shown
 */
export function filterModelSuspicious(quotes: readonly string[], haystack: string): string[] {
  const hay = squash(haystack);
  const seen = new Set<string>();
  return quotes.filter((q) => {
    const s = squash(q).replace(/^["'“”]+|["'“”.]+$/g, "");
    const keep = s.length >= 8 && !seen.has(s) && hay.includes(s) && instructionLike(q);
    if (keep) seen.add(s);
    return keep;
  });
}

function squash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}
