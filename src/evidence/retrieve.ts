// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Framework } from "./version.ts";
import { DOCS_CONTENT, type DocSection, type LocalDocs } from "./local-docs.ts";
import { type Hit, tokenize } from "./text-index.ts";

/** One retrieved passage, with where it comes from. id is its ledger id (E1, E2, ...). */
export interface EvidenceRecord {
  id: string;
  sourceType: string;
  ref: string;
  url: string | null;
  section: string;
  excerpt: string;
  docsVersion: string;
  major: number;
  versionMatched: boolean;
  label: string;
  query: string;
}

/** The answer to one lookup: what was found, and notes on what was not. */
export interface Lookup { query: string; evidence: EvidenceRecord[]; notes: string[] }

const MIN_MATCHED = 0.5;
const EXCERPT = 1400;

/**
 * One lookup entry point with a fixed order of sources and an evidence ledger (local checkout only):
 * 1. version-matched official docs, when the checkout documents the code's major version;
 * 2. with latest, the checkout as a comparison when it documents another major;
 * 3. otherwise other-version docs, labelled versionMatched false.
 * Nothing is invented and no other version is silently substituted.
 */
export class Retriever {
  readonly #framework: Framework;
  readonly #docs: LocalDocs | null;
  readonly #siteUrl: string | null;
  #ledger: EvidenceRecord[] = [];

  /** @param siteUrl base of the published docs, for links in the report */
  constructor(framework: Framework, docs: LocalDocs | null, siteUrl: string | null = null) {
    this.#framework = framework;
    this.#docs = docs;
    this.#siteUrl = siteUrl?.replace(/\/$/, "") ?? null;
  }

  get ledger(): readonly EvidenceRecord[] { return this.#ledger; }

  /** @param query a short query from a model: an API name or topic, never a URL */
  lookup(query: string, latest = false): Lookup {
    const q = cleanQuery(query);
    if (q === null) return { query: query.slice(0, 200), evidence: [], notes: ["rejected query: too short"] };
    const notes: string[] = [];
    const evidence: EvidenceRecord[] = [];
    const { known, name, major: declaredMajor } = this.#framework;
    const major = known ? declaredMajor : null;
    const documented = this.#docs?.major ?? null;
    const hits = this.#docs?.search(q, 6, MIN_MATCHED) ?? [];
    const take = (n: number, matched: boolean, label: string): void => {
      if (this.#docs) for (const h of hits.slice(0, n)) evidence.push(this.#add(this.#docs, h, q, matched, label));
    };
    if (this.#docs === null) notes.push("local docs checkout unavailable");
    if (major === null) notes.push(`${name} version unknown: no passage can be version-matched`);
    else if (major === documented) take(3, true, "version-matched");
    else notes.push(`version-matched docs for ${name} ${major} unavailable`);
    if (latest && major !== null && documented !== null && major !== documented) {
      take(2, false, "latest (comparison only)");
    } else if (hits.length > 0 && !evidence.some((e) => e.versionMatched)) {
      take(2, false, `other version (docs are for ${name} ${documented})`);
      if (major !== null) notes.push(`only ${documented} docs matched; they are not evidence for ${major} behaviour`);
    }
    if (evidence.length === 0) notes.push("no relevant evidence found");
    return { query: q, evidence, notes };
  }

  get(id: string): EvidenceRecord | null {
    return this.#ledger.find((r) => r.id === id) ?? null;
  }

  /** @returns a retriever with an empty ledger that shares the docs index */
  fresh(): Retriever {
    return new Retriever(this.#framework, this.#docs, this.#siteUrl);
  }

  #add(docs: LocalDocs, hit: Hit<DocSection>, query: string, versionMatched: boolean, label: string): EvidenceRecord {
    const d = hit.doc;
    const record: EvidenceRecord = {
      id: `E${this.#ledger.length + 1}`, sourceType: "official-docs", ref: `${DOCS_CONTENT}/${d.path}#L${d.lineStart}-L${d.lineEnd}`,
      url: this.#siteUrl === null ? null : `${this.#siteUrl}/${d.slug}/${d.anchor === "" ? "" : `#${d.anchor}`}`,
      section: d.heading, excerpt: excerptFor(d.text, query), docsVersion: `${docs.documentsUpTo} (checkout ${docs.commit.slice(0, 9)})`,
      major: docs.major, versionMatched, label, query,
    };
    this.#ledger.push(record);
    return record;
  }
}

/** @returns the query without URLs and control characters, or null when too little is left */
export function cleanQuery(query: string): string | null {
  const s = query.replace(/https?:\/\/\S+/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/ +/g, " ").trim();
  return s.length < 3 ? null : s.slice(0, 200);
}

/** @returns how a lookup is shown to a model: data, to be fenced by the caller */
export function formatLookup(result: Lookup): string {
  return [
    `Results for "${result.query}":`,
    ...result.evidence.flatMap((e) => [`[${e.id}] ${e.label} | ${e.sourceType} | docs ${e.docsVersion} | ${e.url ?? e.ref}`, e.excerpt, ""]),
    ...(result.evidence.length === 0 ? ["(no relevant evidence found)"] : []),
    ...(result.notes.length === 0 ? [] : [`Notes: ${result.notes.join("; ")}`]),
  ].join("\n");
}

// The part of the text around the first query term, rather than always its start.
function excerptFor(text: string, query: string): string {
  if (text.length <= EXCERPT) return text;
  const lower = text.toLowerCase();
  const found = tokenize(query).filter((t) => t.length >= 3).map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  if (found.length === 0) return text.slice(0, EXCERPT);
  const best = Math.min(...found);
  let start = Math.max(best - Math.floor(EXCERPT / 4), 0);
  const line = start > 0 ? text.indexOf("\n", start) : -1;
  if (line >= 0 && line < best) start = line + 1;
  start = Math.min(start, text.length - EXCERPT);
  return text.slice(start, start + EXCERPT);
}
