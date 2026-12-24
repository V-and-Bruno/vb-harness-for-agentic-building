// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

const STOP = new Set(("a an the and or of to in on for with is are be by as at it this that from into your you can use using when how what which not " +
  "no do does if then than its").split(" "));
const TOKEN = /[A-Za-z0-9_$@][A-Za-z0-9_$@:./-]*[A-Za-z0-9_$]|[A-Za-z0-9]/g;
const K1 = 1.2;
const B = 0.75;
const HEADING_BOOST = 1.5;

export interface IndexedText { text: string; title?: string; heading?: string }

/** score: BM25; matched: the share of the query's terms the passage contains. */
export interface Hit<D> { doc: D; score: number; matched: number }

/** @returns the terms of a text: identifiers stay whole (is:inline, Astro.props), and their parts are terms too */
export function tokenize(text: string): string[] {
  return tokenGroups(text).flat();
}

// One group per word, so a compound identifier and its parts count once towards how much of a query matched.
function tokenGroups(text: string): string[][] {
  const groups: string[][] = [];
  for (const [word] of text.matchAll(TOKEN)) {
    const whole = word.toLowerCase();
    const parts = /[:./_-]|[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(word)
      ? word.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[:./_\-\s]+/).filter((p) => p.length > 1)
      : [];
    const group = [...new Set([whole, ...parts])].filter((t) => !STOP.has(t));
    if (group.length > 0) groups.push(group);
  }
  return groups;
}

/**
 * A small BM25 index that proposes candidate passages. Keyword overlap is never proof: the review gate checks that a
 * cited quote is verbatim in a retrieved record.
 */
export class TextIndex<D extends IndexedText> {
  readonly docs: readonly D[];
  readonly #frequency = new Map<string, number>();
  readonly #entries: { terms: Map<string, number>; heading: Set<string>; length: number }[];
  readonly #average: number;

  constructor(docs: readonly D[]) {
    this.docs = docs;
    this.#entries = docs.map((d) => {
      const terms = new Map<string, number>();
      const all = tokenize(d.text);
      for (const t of all) terms.set(t, (terms.get(t) ?? 0) + 1);
      for (const t of terms.keys()) this.#frequency.set(t, (this.#frequency.get(t) ?? 0) + 1);
      return { terms, heading: new Set(tokenize(`${d.title ?? ""} ${d.heading ?? ""}`)), length: all.length };
    });
    this.#average = this.#entries.reduce((n, e) => n + e.length, 0) / Math.max(docs.length, 1);
  }

  /**
   * @param minMatched least share of the query's terms a passage must contain
   * @returns best first
   */
  search(query: string, k = 5, minMatched = 0): Hit<D>[] {
    const groups = [...new Map(tokenGroups(query).map((g) => [g.join(" "), g])).values()];
    const terms = [...new Set(groups.flat())];
    const hits: Hit<D>[] = [];
    this.docs.forEach((doc, i) => {
      const entry = this.#entries[i];
      if (entry === undefined || groups.length === 0) return;
      const matched = groups.filter((g) => g.some((t) => entry.terms.has(t))).length / groups.length;
      if (matched < minMatched) return;
      let score = 0;
      for (const t of terms) {
        const f = entry.terms.get(t);
        if (f === undefined) continue;
        const df = this.#frequency.get(t) ?? 0;
        const idf = Math.log(1 + (this.docs.length - df + 0.5) / (df + 0.5));
        const base = (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * entry.length) / this.#average));
        score += entry.heading.has(t) ? base * HEADING_BOOST : base;
      }
      if (score > 0) hits.push({ doc, score, matched });
    });
    return hits.sort((a, b) => b.score - a.score).slice(0, k);
  }
}
