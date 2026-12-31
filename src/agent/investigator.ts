// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ConfigError, ContextOverflowError, ModelOutputError, ModelUnavailableError } from "../errors.ts";
import { join, readTextOrNull, writeAtomic } from "../fsx.ts";
import type { Stack } from "../gates/gate.ts";
import type { Runner } from "../gates/runner.ts";
import type { Client } from "../model/client.ts";
import { estimate } from "../model/tokens.ts";
import { renderPrompt } from "../prompts.ts";
import type { Worktree } from "../repo/worktree.ts";
import type { Events } from "../state/events.ts";
import type { RunStore } from "../state/run-store.ts";
import { clip } from "../text.ts";
import { TAG, fence } from "../untrusted.ts";
import { News } from "./news.ts";
import { seedSearch } from "./seed-search.ts";
import { Session } from "./session.ts";
import { CHECK_TOOLS, Toolbox } from "./toolbox.ts";

export interface InvestigateOptions {
  client: Client;
  config: Config;
  store: RunStore;
  worktree: Worktree;
  stack: Stack;
  runner: Runner;
  events: Events;
  request: string;
}

/** One tool call captured directly by the harness during investigation. */
export interface EvidenceCall {
  tool: string;
  args: Record<string, unknown>;
  output: string;
}

/** Of the planner's prompt room. Code takes more tokens than the estimate says, and the reply needs its room too. */
const EVIDENCE_SHARE = 0.2;
const DEFAULT_EVIDENCE_TOKENS = 2400;
const MIN_EVIDENCE_TOKENS = 200;
const MAX_EXCERPT_LINES_PER_FILE = 14;
const MAX_SEARCH_LINES_PER_CALL = 8;
const MAX_LINE_CHARS = 180;
const CONTEXT_RADIUS = 1;

const ANNOUNCEMENT_START = /^(?:i(?:'ll| will| am going to|'m going to)|let me|now (?:i(?:'ll| will)|let me)|first,? (?:i(?:'ll| will)|let me)|next,? (?:i(?:'ll| will)|let me)|starting by|i need to)\b/i;
const FILE_OR_CODE_REF = /(?:^|[\s(`"'\[])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+|`[^`]{3,}`|\bline\s+\d+\b|\b[a-z][A-Za-z0-9_]*\(\)/i;
const STOP_WORDS = new Set((
  "the and for with that this from into have make add show use when what which while will should would could need want " +
  "change update create remove delete file files code page pages feature build like also only each all not are but can our your them they their " +
  "been more some than then just after before about here there where does done both very onto over under again please existing task still even " +
  "same other work works keep keeps must never without instead rather"
).split(" "));

/**
 * Detect short intention-only text ("I'll start by exploring the repository...") that carries no concrete finding.
 */
export function isAnnouncementOnly(text: string): boolean {
  const clean = text.trim();
  if (clean === "") return true;
  if (FILE_OR_CODE_REF.test(clean)) return false;
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 2 && clean.length <= 260 && ANNOUNCEMENT_START.test(clean)) return true;
  return clean.length < 24;
}

// Merge overlapping/adjacent [from, to] line ranges for readable summaries.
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

function unwrapFence(text: string): string {
  if (!text.startsWith(`<${TAG}`)) return text;
  const lines = text.split(/\r?\n/);
  return lines.length >= 2 ? lines.slice(1, -1).join("\n") : text;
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
  // Propagate 1-2 lines of context around matching lines (never dragging in imports unless adjacent and empty of better options).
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

/**
 * Build deterministic investigation findings directly from the request and recorded tool calls (no model involvement).
 * Never uses any external primary-file list or scenario id.
 * - Skips import lines when picking key lines.
 * - Keeps best-scoring lines across ALL reads of each file (with 1-line context around matches, then definitions).
 * - Orders files with the most matching lines first, then most recently read.
 */
export function buildFindingsFromEvidence(
  calls: readonly EvidenceCall[],
  summary: string | null,
  budgetTokens: number = DEFAULT_EVIDENCE_TOKENS,
  request: string = "",
): string {
  const cap = Math.max(MIN_EVIDENCE_TOKENS, budgetTokens);
  const cleanSummary = summary !== null && !isAnnouncementOnly(summary) ? summary.trim() : null;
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
      const file = (m?.[1] ?? String(call.args["path"] ?? "")).trim();
      if (file === "") continue;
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

  const headParts: string[] = [];
  if (cleanSummary !== null) {
    headParts.push(`Summary:\n${clip(cleanSummary, Math.max(400, Math.floor(cap * 2)))}`);
  }
  const indexParts: string[] = [];
  if (rankedFiles.length > 0) {
    const lines = rankedFiles.map(({ file, entry }) => {
      const range = entry.ranges.length > 0 ? ` (lines ${formatRanges(entry.ranges)}${entry.total !== null ? ` of ${entry.total}` : ""})` : "";
      return `- ${file}${range}`;
    });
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
 * Before planning in agent mode: an agent that can read, search and run the project's checks, but not change files,
 * explores the repository for the request. Its findings go to the planner as model output (fenced, I9), so plans start
 * from the code as it is. They are kept in the run's investigation.md, which a resumed run reuses.
 * It ends by itself when several calls in a row show nothing new (News). When it stops without calling finish, the harness asks once without tools for a short summary and always builds
 * deterministic findings from the recorded tool calls (never handing on only a last chat announcement).
 * @returns the findings, or null when nothing was recorded or summarized
 */
export async function investigate({ client, config, store, worktree, stack, runner, events, request }: InvestigateOptions): Promise<string | null> {
  const file = join(store.dir, "investigation.md");
  const saved = readTextOrNull(file);
  if (saved !== null) return saved;
  const subject = "investigation";
  const evidence: EvidenceCall[] = [];
  const news = new News();
  const toolbox = new Toolbox({ root: worktree.root, stack, settings: config.agent, runner, worktree });
  const origCall = toolbox.call.bind(toolbox);
  toolbox.call = async (name, args) => {
    const out = await origCall(name, args);
    if (name !== "finish") {
      const call = { tool: name, args: typeof args === "object" && args !== null && !Array.isArray(args) ? { ...args } : {}, output: out };
      evidence.push(call);
      news.add(name, call.args, unwrapFence(out));
    }
    return out;
  };
  const checks = [...stack.gates.values()].filter((g) => g.scope !== "touched").map((g) => g.name).join(", ");
  events.emit("map", "stage_started", { subject });
  const session = new Session({
    client, role: "planner", system: renderPrompt("agent_investigate_system", { checks }), toolbox, label: "investigate", isEnough: () => news.isOver,
    onStep: (s) => {
      if (s.kind !== "tool") return;
      if (s.ok) events.emit("map", "accepted", { subject: `${s.tool}: ${s.outcome}`.slice(0, 160) });
      else events.emit("map", "rejected", { subject: s.tool.slice(0, 40), reason: "agent.tool_error", detail: clip(s.outcome, 300) });
    },
  });
  const roomBudget = async (): Promise<number> => {
    try {
      const room = await client.promptRoom("planner");
      return Math.max(MIN_EVIDENCE_TOKENS, Math.floor(room * EVIDENCE_SHARE));
    } catch (err) {
      if (err instanceof ModelUnavailableError || err instanceof ConfigError || err instanceof ContextOverflowError) {
        return DEFAULT_EVIDENCE_TOKENS;
      }
      throw err;
    }
  };
  try {
    const basePrompt = renderPrompt("agent_investigate_user", { request });
    const seedHits = await seedSearch(toolbox.texts(), request);
    const startPrompt = seedHits.length === 0
      ? basePrompt
      : `${basePrompt}\n\nMatches from the repository for distinctive words in the request:\n${fence(seedHits.join("\n"))}`;
    const { finished, stopped } = await session.run(startPrompt, config.agent.maxInvestigateSteps);
    events.emit("map", "stage_finished", { subject, detail: `${session.steps} tool calls${finished !== null ? "" : stopped === "enough" ? ", nothing new came up any more" : ", stopped without finishing"}` });
    if (finished !== null && finished.trim() !== "") {
      writeAtomic(file, finished);
      return finished;
    }
    let summary: string | null = null;
    if (evidence.length > 0) {
      try {
        summary = await session.summarize(renderPrompt("agent_investigate_summary", { request }));
      } catch (err) {
        if (!(err instanceof ModelOutputError || err instanceof ContextOverflowError)) throw err;
      }
    }
    const usable = summary !== null && !isAnnouncementOnly(summary) ? summary : null;
    const findings = buildFindingsFromEvidence(evidence, usable, await roomBudget(), request);
    if (findings === "") return null;
    writeAtomic(file, findings);
    return findings;
  } catch (error) {
    if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
    events.emit("map", "rejected", { subject, reason: error instanceof ModelOutputError ? error.reason : "model.context_overflow", detail: clip(error.message, 300) });
    if (evidence.length > 0) {
      const findings = buildFindingsFromEvidence(evidence, null, await roomBudget(), request);
      if (findings !== "") {
        writeAtomic(file, findings);
        return findings;
      }
    }
    return null;
  }
}
