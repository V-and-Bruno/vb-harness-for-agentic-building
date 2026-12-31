// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { clip } from "../text.ts";

// Before an investigation asks the model anything: where do the names, quotes and numbers of the request stand? A field
// run searched for the request's verb, which the code never uses, missed the file, and asked the user for it.

/** Maximum path:line hits handed to the investigation before its first turn. */
export const MAX_SEED_HITS = 10;
const MAX_HITS_PER_TERM_FIRST_PASS = 3;
const MAX_TERM_LENGTH = 80;
const MAX_LINE_CHARS = 180;
const COUNT_CAP = 500;
/** On a very large repository what was found until then is used. */
const MAX_MS = 5000;

const COMMON_WORDS = new Set((
  "the and for with that this from into have make add show use when what which while will should would could need want " +
  "not but are can all any our your them they their also only each both very onto over under must never without instead"
).split(" "));

export interface SeedTerm {
  text: string;
  kind: "quoted" | "identifier" | "number";
}

interface SeedHit {
  loc: string;
  text: string;
}

/**
 * Extract distinctive literal search terms from a user request:
 * - quoted phrases/words (`"..."`, `'...'` excluding contractions, `` `...` ``)
 * - identifiers (camelCase, PascalCase, snake_case, `#private`, or 3+ char ALL_CAPS names)
 * - numbers of two or more digits
 */
export function extractSeedTerms(request: string): SeedTerm[] {
  const seen = new Set<string>();
  const out: SeedTerm[] = [];
  const add = (raw: string, kind: SeedTerm["kind"]): void => {
    const text = raw.trim();
    if (text.length < 2 || text.length > MAX_TERM_LENGTH) return;
    if (kind === "identifier" && COMMON_WORDS.has(text.toLowerCase())) return;
    if (seen.has(text)) return;
    seen.add(text);
    out.push({ text, kind });
  };

  // Quoted text (double quotes, backticks, and single quotes that are not contractions).
  for (const m of request.matchAll(/"([^"\r\n]{2,80})"/g)) add(m[1] ?? "", "quoted");
  for (const m of request.matchAll(/`([^`\r\n]{2,80})`/g)) add(m[1] ?? "", "quoted");
  for (const m of request.matchAll(/(?:^|[^\p{L}\p{N}])'([^'\r\n]{2,80})'(?![\p{L}\p{N}])/gu)) add(m[1] ?? "", "quoted");

  // Identifiers: private fields, snake_case, camelCase/PascalCase, and ALL_CAPS names.
  for (const m of request.matchAll(/#[A-Za-z_][A-Za-z0-9_]*/g)) add(m[0], "identifier");
  for (const m of request.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*_[A-Za-z0-9_]*\b/g)) add(m[0], "identifier");
  for (const m of request.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b/g)) add(m[0], "identifier");
  for (const m of request.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)) add(m[0], "identifier");

  // Numbers of two or more digits (not glued to letters or other digits).
  for (const m of request.matchAll(/\b\d{2,}\b/g)) add(m[0], "number");

  return out;
}

const matcher = (term: SeedTerm): ((line: string) => boolean) => {
  if (term.kind !== "number") return (line) => line.includes(term.text);
  const whole = new RegExp(`(?<!\\d)${term.text}(?!\\d)`);
  return (line) => whole.test(line);
};

/**
 * Lines that hold distinctive words of the request, the rarest words first. No model is asked.
 * @param files the text files the model may read, with their lines (Toolbox.texts)
 * @returns at most maxHits entries "path:line: text"
 */
export async function seedSearch(files: AsyncIterable<readonly [string, readonly string[]]>, request: string, maxHits: number = MAX_SEED_HITS): Promise<string[]> {
  const terms = extractSeedTerms(request);
  if (terms.length === 0) return [];
  const until = Date.now() + MAX_MS;
  const buckets = terms.map((term, order) => ({ term, order, matches: matcher(term), totalHits: 0, hits: [] as SeedHit[] }));
  for await (const [rel, lines] of files) {
    if (Date.now() > until) break;
    for (const [i, line] of lines.entries()) {
      for (const bucket of buckets) {
        if (bucket.totalHits >= COUNT_CAP || !bucket.matches(line)) continue;
        bucket.totalHits += 1;
        const loc = `${rel}:${i + 1}`;
        if (bucket.hits.length < maxHits) bucket.hits.push({ loc, text: `${loc}: ${clip(line.trim(), MAX_LINE_CHARS)}` });
      }
    }
  }

  const ranked = buckets
    .filter((b) => b.totalHits > 0)
    .sort((a, b) => a.totalHits - b.totalHits || b.term.text.length - a.term.text.length || a.order - b.order);

  const chosen: string[] = [];
  const seenLocations = new Set<string>();
  const addHit = (hit: SeedHit): boolean => {
    if (seenLocations.has(hit.loc)) return false;
    seenLocations.add(hit.loc);
    chosen.push(hit.text);
    return true;
  };
  // First pass: at most MAX_HITS_PER_TERM_FIRST_PASS hits per term so one term cannot crowd out the others.
  const overflow: SeedHit[] = [];
  for (const bucket of ranked) {
    let taken = 0;
    for (const hit of bucket.hits) {
      if (taken < MAX_HITS_PER_TERM_FIRST_PASS && chosen.length < maxHits) {
        if (addHit(hit)) taken += 1;
      } else {
        overflow.push(hit);
      }
    }
  }
  // Second pass: fill remaining slots from overflow hits in rank order.
  for (const hit of overflow) {
    if (chosen.length >= maxHits) break;
    addHit(hit);
  }
  return chosen;
}
