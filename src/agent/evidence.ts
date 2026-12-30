// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { estimate } from "../model/tokens.ts";
import { normalizedOrNull } from "../repo/paths.ts";
import { clip } from "../text.ts";
import { TAG } from "../untrusted.ts";
import { CHECK_TOOLS } from "./toolbox.ts";

/** One tool call captured directly by the harness during investigation or compaction. */
export interface EvidenceCall {
  tool: string;
  args: Record<string, unknown>;
  output: string;
}

export const DEFAULT_EVIDENCE_TOKENS = 2400;
export const MIN_EVIDENCE_TOKENS = 200;
const MAX_EXCERPT_LINES_PER_FILE = 14;
const MAX_SEARCH_LINES_PER_CALL = 8;
const MAX_LINE_CHARS = 180;
const CONTEXT_RADIUS = 1;

const STOP_WORDS = new Set((
  "the and for with that this from into have make add show use when what which while will should would could need want " +
  "change update create remove delete file files code page pages feature build like also only each all not are but can our your them they their " +
  "been more some than then just after before about here there where does done both very onto over under again please existing task still even " +
  "same other work works keep keeps must never without instead rather"
).split(" "));

/** Serialize a value as JSON with object keys sorted recursively for stable comparison. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Remove an outer `<untrusted-data ...>` fence from a tool output. */
export function unwrapFence(text: string): string {
  if (!text.startsWith(`<${TAG}`)) return text;
  const lines = text.split(/\r?\n/);
  return lines.length >= 2 ? lines.slice(1, -1).join("\n") : text;
}

/** Merge overlapping/adjacent [from, to] line ranges for readable summaries. */
function formatRanges(ranges: readonly [number, number][]): string {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = merged.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(", ");
}

function isImportLine(body: string): boolean {
  return /^(?:import\s+|import\s*\{|import\s*\*|import\s+type\s|from\s+["']|export\s+\*\s+from\s)/.test(body);
}

function isDefinitionLine(body: string): boolean {
  return /^(?:export\s+(?!\*\s+from\b)|async\s+|function\s+|class\s+|const\s+|let\s+|interface\s+|type\s+|return\b|if\s*\(|switch\s*\(|case\s+|throw\s+|private\s+|public\s+|readonly\s+|#)/.test(body)
    || /=>|\breturn\b/.test(body);
}

// Collect search terms strictly from the user request and the model's own search/find_symbol calls.
function extractTerms(request: string, calls: readonly EvidenceCall[]): { requestTerms: string[]; searchTerms: string[] } {
  // A word of three letters says little, unless it is written as an abbreviation.
  const reqWords = [...new Set((request.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? [])
    .filter((w) => w.length >= 4 || w === w.toUpperCase()).map((w) => w.toLowerCase()).filter((w) => !STOP_WORDS.has(w)))];
  const rawSearch: string[] = [];
  for (const call of calls) {
    if (call.tool === "search") {
      const q = String(call.args["text"] ?? call.args["pattern"] ?? call.args["query"] ?? "").trim().toLowerCase();
      if (q.length >= 2) rawSearch.push(q);
    } else if (call.tool === "find_symbol") {
      const n = String(call.args["name"] ?? "").trim().toLowerCase();
      if (n.length >= 2) rawSearch.push(n);
    }
  }
  return { requestTerms: reqWords, searchTerms: [...new Set(rawSearch)] };
}

interface ReadLine {
  num: number;
  text: string;
  body: string;
  matchScore: number;
  defScore: number;
  contextBoost: number;
}

interface FileEvidence {
  total: number | null;
  ranges: [number, number][];
  lines: Map<number, ReadLine>;
  lastReadOrder: number;
  matchedCount: number;
  totalScore: number;
}

function scoreBody(body: string, requestTerms: readonly string[], searchTerms: readonly string[]): { matchScore: number; defScore: number } {
  if (body === "" || body.startsWith("//") || body.startsWith("/*") || body.startsWith("*") || isImportLine(body)) {
    return { matchScore: 0, defScore: 0 };
  }
  const lower = body.toLowerCase();
  let matchScore = 0;
  for (const t of searchTerms) {
    if (lower.includes(t)) matchScore += 6;
  }
  for (const w of requestTerms) {
    if (lower.includes(w)) matchScore += 4;
  }
  const defScore = isDefinitionLine(body) ? 1 : 0;
  return { matchScore, defScore };
}

function selectBestLines(fileEv: FileEvidence): { lines: string[]; matchedCount: number; totalScore: number } {
  const all = [...fileEv.lines.values()].sort((a, b) => a.num - b.num);
  // Propagate 1 line of context around matching lines (never dragging in imports unless empty of better options).
  for (const ln of all) ln.contextBoost = 0;
  for (let i = 0; i < all.length; i += 1) {
    const cur = all[i]!;
    if (cur.matchScore <= 0) continue;
    for (let d = -CONTEXT_RADIUS; d <= CONTEXT_RADIUS; d += 1) {
      if (d === 0) continue;
      const nb = all[i + d];
      if (!nb || nb.num - cur.num !== d || isImportLine(nb.body) || nb.body === "") continue;
      nb.contextBoost = Math.max(nb.contextBoost, 2);
    }
  }
  const nonImport = all.filter((l) => l.body !== "" && !isImportLine(l.body));
  const pool = nonImport.length > 0 ? nonImport : all;
  const matched = nonImport.filter((l) => l.matchScore > 0);
  const totalScore = matched.reduce((sum, l) => sum + l.matchScore, 0);

  const ranked = [...pool].sort((a, b) =>
    (b.matchScore + b.contextBoost + b.defScore) - (a.matchScore + a.contextBoost + a.defScore)
    || b.matchScore - a.matchScore
    || a.num - b.num);
  const chosenNums = new Set(ranked.slice(0, MAX_EXCERPT_LINES_PER_FILE).map((l) => l.num));
  const lines = all
    .filter((l) => chosenNums.has(l.num))
    .map((l) => (l.text.length > MAX_LINE_CHARS ? `${l.text.slice(0, MAX_LINE_CHARS)}...` : l.text));
  return { lines, matchedCount: matched.length, totalScore };
}

function normalizePathKey(raw: string): string {
  const trimmed = raw.trim();
  return trimmed === "" ? "" : (normalizedOrNull(trimmed) ?? trimmed);
}

/** Drop hit lines belonging to `pathKey` from a search or find_symbol output; returns "" if no hits remain. */
export function stripPathHits(rawOutput: string, pathKey: string, hasHeader: boolean): string {
  const out = unwrapFence(rawOutput).trim();
  if (out === "") return "";
  const lines = out.split(/\r?\n/);
  const body = hasHeader ? lines.slice(1) : lines;
  const kept = body.filter((line) => {
    const m = /^([^:]+):\d+:/.exec(line.trim());
    if (!m) return true;
    return normalizePathKey(m[1] ?? "") !== pathKey;
  });
  const realHits = kept.filter((l) => l.trim() !== "" && !l.startsWith("(showing first"));
  if (realHits.length === 0) return "";
  if (!hasHeader) return kept.join("\n");
  const header = /^\d+\s+match(?:es)?:/i.test(lines[0]!.trim()) ? `${realHits.length} matches:` : lines[0]!;
  return [header, ...kept].join("\n");
}

function fileFromReadCall(call: EvidenceCall): string {
  const out = unwrapFence(call.output ?? "").trim();
  const m = /^([^\s:]+)\s+lines\s+(\d+)-(\d+)\s+of\s+(\d+)/.exec(out);
  return normalizePathKey(m?.[1] ?? String(call.args["path"] ?? ""));
}

/**
 * Build deterministic findings directly from the request and recorded tool calls (no model involvement).
 * Never uses any external primary-file list or scenario id.
 * - Skips import lines when picking key lines.
 * - Keeps best-scoring lines across ALL reads of each file (with 1-line context around matches, then definitions).
 * - Orders files with the most matching lines first, then most recently read.
 * - Omits excerpts for any file listed in `stalePaths` and marks those files as changed since read.
 */
export function buildFindingsFromEvidence(
  calls: readonly EvidenceCall[],
  summary: string | null,
  budgetTokens: number = DEFAULT_EVIDENCE_TOKENS,
  request: string = "",
  stalePaths?: ReadonlySet<string>,
): string {
  const cap = Math.max(MIN_EVIDENCE_TOKENS, budgetTokens);
  const cleanSummary = summary !== null && summary.trim() !== "" ? summary.trim() : null;
  const { requestTerms, searchTerms } = extractTerms(request, calls);

  const files = new Map<string, FileEvidence>();
  const searches = new Map<string, string[]>();
  const checks: string[] = [];
  let readSeq = 0;

  for (const call of calls) {
    const out = unwrapFence(call.output ?? "").trim();
    if (out === "" || /^error:/i.test(out)) continue;
    if (call.tool === "read_file") {
      const m = /^([^\s:]+)\s+lines\s+(\d+)-(\d+)\s+of\s+(\d+)/.exec(out);
      const rawFile = (m?.[1] ?? String(call.args["path"] ?? "")).trim();
      const file = normalizePathKey(rawFile);
      if (file === "" || stalePaths?.has(file)) continue;
      readSeq += 1;
      const from = m ? Number(m[2]) : null;
      const to = m ? Number(m[3]) : null;
      const total = m ? Number(m[4]) : null;
      const entry: FileEvidence = files.get(file) ?? { total, ranges: [], lines: new Map(), lastReadOrder: readSeq, matchedCount: 0, totalScore: 0 };
      if (total !== null) entry.total = total;
      if (from !== null && to !== null) entry.ranges.push([from, to]);
      entry.lastReadOrder = readSeq;
      files.set(file, entry);

      for (const rawLine of out.split(/\r?\n/).slice(1)) {
        const lm = /^\s*(\d+)\|\s?(.*)$/.exec(rawLine);
        if (!lm) continue;
        const num = Number(lm[1]);
        const body = (lm[2] ?? "").trim();
        const { matchScore, defScore } = scoreBody(body, requestTerms, searchTerms);
        const existing = entry.lines.get(num);
        if (!existing || matchScore > existing.matchScore) {
          entry.lines.set(num, { num, text: rawLine, body, matchScore, defScore, contextBoost: 0 });
        }
      }
    } else if (call.tool === "search") {
      const pat = String(call.args["text"] ?? call.args["pattern"] ?? call.args["query"] ?? "").trim();
      if (pat === "" || searches.has(pat) || /^no match\b/i.test(out)) continue;
      const hits = out.split(/\r?\n/).slice(1).filter((l) => l.trim() !== "" && !l.startsWith("(showing first")).slice(0, MAX_SEARCH_LINES_PER_CALL)
        .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}...` : l));
      if (hits.length > 0) searches.set(pat, hits);
    } else if (call.tool === "find_symbol") {
      const name = String(call.args["name"] ?? "").trim();
      const key = `symbol:${name}`;
      if (name === "" || searches.has(key) || /^no definition\b/i.test(out)) continue;
      const hits = out.split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, MAX_SEARCH_LINES_PER_CALL)
        .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}...` : l));
      if (hits.length > 0) searches.set(key, hits);
    } else if (CHECK_TOOLS.includes(call.tool)) {
      const first = out.split(/\r?\n/)[0] ?? "";
      if (first !== "") checks.push(`${call.tool}: ${clip(first, 140)}`);
    }
  }

  // Score and rank files: most matching lines first, then highest match score, then most recently read.
  const rankedFiles = [...files.entries()].map(([file, entry]) => {
    const sel = selectBestLines(entry);
    entry.matchedCount = sel.matchedCount;
    entry.totalScore = sel.totalScore;
    return { file, entry, lines: sel.lines };
  }).sort((a, b) =>
    b.entry.matchedCount - a.entry.matchedCount
    || b.entry.totalScore - a.entry.totalScore
    || b.entry.lastReadOrder - a.entry.lastReadOrder);

  const staleList = [...(stalePaths ?? [])].filter((p) => !files.has(p)).sort();

  const headParts: string[] = [];
  if (cleanSummary !== null) {
    headParts.push(`Summary:\n${clip(cleanSummary, Math.max(400, Math.floor(cap * 2)))}`);
  }
  const indexParts: string[] = [];
  if (rankedFiles.length > 0 || staleList.length > 0) {
    const lines = rankedFiles.map(({ file, entry }) => {
      const range = entry.ranges.length > 0 ? ` (lines ${formatRanges(entry.ranges)}${entry.total !== null ? ` of ${entry.total}` : ""})` : "";
      return `- ${file}${range}`;
    });
    for (const p of staleList) lines.push(`- ${p} (changed since read; re-read if needed)`);
    indexParts.push(`Files read:\n${lines.join("\n")}`);
  }
  if (searches.size > 0) {
    const lines = [...searches.entries()].map(([pat, hits]) => `- "${clip(pat, 60)}":\n${hits.map((h) => `  ${h}`).join("\n")}`);
    indexParts.push(`Searches:\n${lines.join("\n")}`);
  }
  if (checks.length > 0) {
    indexParts.push(`Checks run:\n${checks.slice(0, 8).map((c) => `- ${c}`).join("\n")}`);
  }

  const sections: string[] = [];
  let used = 0;
  const pushIfFits = (block: string): boolean => {
    const cost = estimate(block) + 4;
    if (sections.length > 0 && used + cost > cap) return false;
    sections.push(block);
    used += cost;
    return true;
  };

  for (const part of headParts) pushIfFits(part);
  for (const part of indexParts) {
    if (!pushIfFits(part)) {
      const left = Math.max(80, cap - used);
      const compact = clip(part, Math.max(120, left * 3));
      sections.push(compact);
      used += estimate(compact) + 4;
    }
  }

  if (rankedFiles.length > 0 && used < cap) {
    const excerptBlocks: string[] = [];
    for (const { file, lines } of rankedFiles) {
      if (lines.length === 0) continue;
      const block = `${file}:\n${lines.join("\n")}`;
      const cost = estimate(block) + 4;
      if (used + cost <= cap) {
        excerptBlocks.push(block);
        used += cost;
      } else {
        const remaining = cap - used;
        if (remaining > 60) {
          const shortened = clip(block, remaining * 3);
          excerptBlocks.push(shortened);
          used += estimate(shortened) + 4;
        }
        break;
      }
    }
    if (excerptBlocks.length > 0) sections.push(`Key lines read:\n${excerptBlocks.join("\n\n")}`);
  }

  const joined = sections.join("\n\n").trim();
  if (estimate(joined) <= cap) return joined;
  return clip(joined, Math.max(120, cap * 3));
}

/**
 * Tracks tool evidence dropped during compaction and invalidates files written afterwards
 * so stale lines are never carried forward.
 */
export class EvidenceStore {
  readonly #calls: { call: EvidenceCall; path: string }[] = [];
  readonly #stale = new Set<string>();

  /** Record a dropped read/search/find_symbol/check call. */
  record(call: EvidenceCall): void {
    const path = call.tool === "read_file" ? fileFromReadCall(call) : "";
    if (call.tool === "read_file" && path !== "") this.#stale.delete(path);
    this.#calls.push({ call, path });
  }

  /** Drop prior reads and search hits for a modified file, and mark it stale if it had been read. */
  invalidatePath(rawPath: string, markIfUnseen = false): void {
    const path = normalizePathKey(rawPath);
    if (path === "") return;
    let sawRead = false;
    for (let i = this.#calls.length - 1; i >= 0; i -= 1) {
      const entry = this.#calls[i]!;
      if (entry.call.tool === "read_file" && entry.path === path) {
        this.#calls.splice(i, 1);
        sawRead = true;
      } else if (entry.call.tool === "search" || entry.call.tool === "find_symbol") {
        const stripped = stripPathHits(entry.call.output, path, entry.call.tool === "search");
        if (stripped === "") this.#calls.splice(i, 1);
        else entry.call = { ...entry.call, output: stripped };
      }
    }
    if (sawRead || markIfUnseen) this.#stale.add(path);
  }

  /** Mark a file as freshly read again (clearing any stale marker). */
  markFresh(rawPath: string): void {
    const path = normalizePathKey(rawPath);
    if (path !== "") this.#stale.delete(path);
  }

  /** Whether any recorded evidence or stale markers exist. */
  get hasAny(): boolean {
    return this.#calls.length > 0 || this.#stale.size > 0;
  }

  /** Render compact evidence using the shared line scorer. */
  render(budgetTokens: number, request: string): string {
    if (!this.hasAny) return "";
    return buildFindingsFromEvidence(
      this.#calls.map((e) => e.call),
      null,
      budgetTokens,
      request,
      this.#stale,
    );
  }
}
