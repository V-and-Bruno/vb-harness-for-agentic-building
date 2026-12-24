// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { type DiffFile, type DiffLine, codeLines, lineNumber } from "../repo/diff.ts";
import { clip } from "../text.ts";

export const LEVELS = ["low", "medium", "high"] as const;
export type Level = (typeof LEVELS)[number];

/** A claim from discovery. */
export interface Finding {
  file: string;
  line: number;
  severity: Level;
  confidence: Level;
  problem: string;
  evidence: string;
  mechanism: string;
  preconditions: string;
  /** the discovery runs that proposed it; agreement is recorded and is never evidence */
  foundBy: string[];
}

/** A finding as a model gave it: the line may be missing. */
export type RawFinding = Omit<Finding, "line"> & { line: number | null };
export interface Discovery { summary: string; findings: RawFinding[]; suspicious: string[] }

const LINE_TOLERANCE = 3;
const MIN_EVIDENCE = 6;
const MIN_PARTIAL_EVIDENCE = 20;
const MAX_FINDINGS = 8;
const FIELDS = ["file", "line", "severity", "confidence", "problem", "evidence", "mechanism", "preconditions", "expected_actual", "unverified"];
export const FINDINGS_SCHEMA: Json = {
  type: "object", required: ["summary", "findings", "suspicious"],
  properties: {
    summary: { type: "string" },
    findings: { type: "array", maxItems: MAX_FINDINGS, items: { type: "object", required: FIELDS,
      properties: { ...Object.fromEntries(FIELDS.map((f) => [f, { type: f === "line" ? "integer" : "string" }])), severity: { type: "string", enum: LEVELS }, confidence: { type: "string", enum: LEVELS } } } },
    suspicious: { type: "array", items: { type: "string" } },
  },
};

const text = (value: unknown, max: number): string => (typeof value === "string" ? clip(value.trim(), max) : "");
const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
const plainPath = (p: string): string => p.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/^[ab]\//, "").trim().toLowerCase();
/** A quoted diff line without its number and its +/- marker. */
export const withoutMarker = (line: string): string => line.replace(/^\s*\d+\s+(?=[+\- ])/, "").replace(/^[+\- ]/, "");

/**
 * Parse discovery output. Fields are typed leniently here; validateFindings checks them against the diff.
 * @throws ParseError when it is not an object
 */
export function parseDiscovery(raw: unknown): Discovery {
  if (!isObject(raw)) throw new ParseError("the review reply is not a JSON object");
  const list = (key: string): unknown[] => (Array.isArray(raw[key]) ? raw[key] : []);
  const level = (value: unknown): Level => LEVELS.find((l) => l === text(value, 20).toLowerCase()) ?? "low";
  const findings = list("findings").filter(isObject).map((f): RawFinding => {
    const line = typeof f["line"] === "string" && /^\s*\d+\s*$/.test(f["line"]) ? Number(f["line"]) : f["line"];
    return { file: text(f["file"], 300), line: typeof line === "number" && Number.isInteger(line) && line > 0 ? line : null, severity: level(f["severity"]),
      confidence: level(f["confidence"]), problem: text(f["problem"], 600), evidence: text(f["evidence"], 400), mechanism: text(f["mechanism"], 400),
      preconditions: text(f["preconditions"], 300), foundBy: [] };
  });
  return { summary: text(raw["summary"], 800), findings, suspicious: list("suspicious").map((s) => text(s, 200)).filter((s) => s !== "").slice(0, 10) };
}

/**
 * Deterministic checks of every claim, on the assumption that the model makes things up. A claim is kept only if it
 * names a shown file, its evidence is verbatim in that file's diff lines, and its line is near the evidence (it is then
 * moved onto it).
 * @returns the claims kept, and for each other one the fact fed back to the model
 */
export function validateFindings(findings: readonly RawFinding[], files: readonly DiffFile[]): { kept: Finding[]; facts: string[] } {
  const kept: Finding[] = [];
  const facts: string[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (kept.length >= MAX_FINDINGS) break;
    const checked = check(f, files);
    const key = typeof checked === "string" ? "" : `${checked.file}:${checked.line}:${collapse(checked.problem).toLowerCase()}`;
    if (typeof checked === "string" || seen.has(key)) {
      facts.push(`${f.file === "" ? "(no file)" : f.file} line ${f.line ?? "(none)"}: ${typeof checked === "string" ? checked : "duplicate of another finding"}`);
      continue;
    }
    seen.add(key);
    kept.push(checked);
  }
  return { kept, facts };
}

function check(f: RawFinding, files: readonly DiffFile[]): Finding | string {
  if (f.file === "") return 'no "file" given';
  if (f.line === null) return 'no valid positive integer "line" given';
  if (f.problem === "") return 'no "problem" given';
  const { line } = f;
  const short = (s: string): string => (collapse(s).length > 80 ? `${clip(collapse(s), 80)}…` : collapse(s));
  const file = files.find((d) => plainPath(d.path) === plainPath(f.file));
  if (file === undefined) return `"${short(f.file)}" is not one of the files you were shown (${files.map((d) => d.path).join(", ")})`;
  const wanted = evidenceForms(f.evidence);
  if (wanted.length === 0) return `evidence must be one full line of code copied verbatim from ${file.path}`;
  const matches = linesWith(file, f.evidence, wanted);
  const best = matches.toSorted((a, b) => Math.abs(lineNumber(a) - line) - Math.abs(lineNumber(b) - line))[0];
  if (best === undefined) return `the evidence "${short(f.evidence)}" does not appear anywhere in the diff of ${file.path}`;
  if (Math.abs(lineNumber(best) - line) > LINE_TOLERANCE) {
    const deleted = best.kind === "-" ? `; deleted lines shown: ${ranges(file.lines.filter((l) => l.kind === "-").map((l) => l.oldLine))}` : "";
    return `you cited line ${line}, but the diff of ${file.path} only shows lines ${ranges(file.lines.map((l) => l.newLine))}, and your evidence is on line ` +
      `${matches.slice(0, 3).map(lineNumber).join(", ")}${deleted}`;
  }
  return { ...f, file: file.path, line: lineNumber(best) };
}

// The evidence as given, without line numbers, and without diff markers.
function evidenceForms(evidence: string): string[] {
  const lines = evidence.split(/\r?\n/);
  const unnumbered = lines.map((l) => l.replace(/^\s*\d+\s+(?=[+\- ])/, ""));
  return [...new Set([lines, unnumbered, lines.map(withoutMarker)].map((ls) => collapse(ls.join("\n"))))].filter((c) => c.length >= MIN_EVIDENCE);
}

// Lines that hold the evidence. Evidence of several lines is searched for per hunk, and stands on its longest line.
function linesWith(file: DiffFile, evidence: string, wanted: readonly string[]): DiffLine[] {
  const holds = (hay: string, form: string): boolean => collapse(hay) === form || (form.length >= MIN_PARTIAL_EVIDENCE && collapse(hay).includes(form));
  const direct = codeLines(file).filter((l) => wanted.some((form) => holds(l.text, form)));
  if (direct.length > 0) return direct;
  const hunks: DiffLine[][] = [];
  for (const l of file.lines) {
    if (l.kind === "@") hunks.push([]);
    else hunks.at(-1)?.push(l);
  }
  const hunk = hunks.find((h) => wanted.some((form) => holds(h.map((l) => l.text).join("\n"), form)));
  const longest = evidence.split(/\r?\n/).map((l) => collapse(withoutMarker(l))).reduce((a, b) => (b.length > a.length ? b : a), "");
  return hunk === undefined || longest === "" ? [] : hunk.filter((l) => holds(l.text, longest));
}

/** @returns line numbers as ranges, e.g. "1-12, 40-55" */
export function ranges(numbers: readonly (number | null)[]): string {
  const sorted = numbers.filter((n) => n !== null).sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const n of sorted) {
    const last = runs.at(-1);
    if (last !== undefined && n <= last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs.length === 0 ? "none" : runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

/**
 * Merge duplicates across discovery runs: same file, line within 3, and the same evidence or similar problem words. The
 * more severe, then the more detailed claim stays.
 */
export function reconcile(first: readonly Finding[], second: readonly Finding[]): Finding[] {
  const out = [...first];
  const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []);
  const rank = (f: Finding): number => LEVELS.indexOf(f.severity) * 1e6 + f.mechanism.length + f.preconditions.length + f.evidence.length;
  for (const f of second) {
    const at = out.findIndex((g) => {
      if (g.file !== f.file || Math.abs(g.line - f.line) > LINE_TOLERANCE) return false;
      const [a, b] = [words(g.problem), words(f.problem)];
      return g.evidence === f.evidence || a.intersection(b).size / Math.max(a.union(b).size, 1) >= 0.5;
    });
    const same = out[at];
    if (same === undefined) out.push(f);
    else out[at] = { ...(rank(f) > rank(same) ? f : same), foundBy: [...new Set([...same.foundBy, ...f.foundBy])] };
  }
  return out;
}
