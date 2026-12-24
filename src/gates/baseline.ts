// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { readJson, slash, writeJson } from "../fsx.ts";
import * as parse from "../parse.ts";
import { skipReason } from "../repo/filters.ts";
import type { Diagnostic, Gate } from "./gate.ts";
import { type GateResult, type Runner, parseGateResult } from "./runner.ts";

export type Results = ReadonlyMap<string, GateResult>;

/** How a gate compares with its run before any change. */
export interface Comparison {
  gate: string;
  verdict: "pass" | "baseline_same" | "regressed" | "timeout" | "skipped";
  newDiagnostics: Diagnostic[];
  current: GateResult;
}

/** @returns whether this gate does not stop the task: it passed, or fails exactly as at baseline */
export function isOkComparison(c: Comparison): boolean {
  return c.verdict === "pass" || c.verdict === "baseline_same";
}

const byCost = (a: Gate, b: Gate): number => a.costRank - b.costRank;

/**
 * Baseline run at intake (DESIGN.md 5.1): every gate that does not need touched files, at the same time.
 * @returns results in order of cost
 */
export async function runBaseline(runner: Runner, gates: ReadonlyMap<string, Gate>): Promise<Map<string, GateResult>> {
  const list = [...gates.values()].filter((g) => g.scope !== "touched").sort(byCost);
  return new Map(await Promise.all(list.map(async (g) => [g.name, await runner.run(g)] as const)));
}

/** Source files a trial run of a touched-files gate may check, most common kinds first. */
const PROBE_GLOBS = ["src/**/*.ts", "src/**/*.tsx", "src/**/*.js", "src/**/*.jsx", "src/**/*.mjs", "src/**/*.cjs", "src/**/*.astro",
  "src/**/*.vue", "src/**/*.svelte", "lib/**/*.rb", "app/**/*.rb", "**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.rb",
  "**/*.py", "**/*.go", "**/*.rs", "**/*.java"];
const GATE_FILES: readonly (readonly [RegExp, RegExp])[] = [
  [/\b(?:eslint|prettier|tsc|biome|oxlint)\b|\.tsx?\b/i, /\.(?:[cm]?[jt]sx?|astro|vue|svelte)$/i],
  [/\bastro\b/i, /\.astro$/i],
  [/\brubocop|standardrb|ruby\b/i, /\.rb$/i],
  [/\bruff|flake8|black|mypy|pyright|python\b/i, /\.py$/i],
  [/\bgolangci|gofmt|go\b/i, /\.go$/i],
  [/\brustfmt|clippy|cargo\b/i, /\.rs$/i],
];

/**
 * Gates that check touched files never run at baseline, so a tool that cannot run here was found out only when a task
 * ran it: an eval run had every task sent back to fix a lint gate without a configuration. Each such gate gets one trial
 * run on one existing source file. Only a gate that could not run is returned, recorded like a skipped baseline gate
 * (I6): the planner is told, the plan check refuses it, and a task that does not name it is not blocked by it.
 */
export async function probeTouched(runner: Runner, gates: ReadonlyMap<string, Gate>, root: string): Promise<Map<string, GateResult>> {
  const out = new Map<string, GateResult>();
  const touched = [...gates.values()].filter((g) => g.scope === "touched").sort(byCost);
  const files = touched.length === 0 ? [] : probeFiles(root);
  for (const gate of touched) {
    const sample = pickFile(gate, files);
    if (sample === undefined) break;
    const r = await runner.run(gate, { files: [sample] });
    if (r.status === "skipped") out.set(gate.name, { ...r, reason: `${r.reason} (trial run at intake on ${sample})` });
  }
  return out;
}

function probeFiles(root: string): string[] {
  const exclude = (name: string): boolean => name === "node_modules" || name === ".git";
  const found = PROBE_GLOBS.flatMap((glob) => fs.globSync(glob, { cwd: root, exclude }).map(slash).sort());
  return [...new Set(found)].filter((p) => skipReason(p) === null);
}

function pickFile(gate: Gate, files: readonly string[]): string | undefined {
  const text = `${gate.name} ${gate.argv.join(" ")}`;
  for (const [tool, kind] of GATE_FILES) {
    const match = tool.test(text) ? files.find((p) => kind.test(p)) : undefined;
    if (match !== undefined) return match;
  }
  return files[0];
}

/** @param file runs/<runId>/baseline.json */
export function saveBaseline(file: string, results: Results): void {
  writeJson(file, Object.fromEntries(results));
}

/** @throws ParseError */
export function loadBaseline(file: string): Map<string, GateResult> {
  try {
    return parse.mapOf(readJson(file), "baseline", (_, raw) => parseGateResult(raw));
  } catch (error) {
    throw error instanceof SyntaxError ? new ParseError(`baseline: not valid JSON (${error.message})`) : error;
  }
}

/**
 * Compare a gate with its baseline (DESIGN.md 5.4 step 4). A check that already failed is compared, not blocking: only
 * new diagnostics block (I7).
 * @param baseline the same gate at baseline, absent when it was not run then
 * @param requirePass a failing gate then never counts as "same as before", e.g. a task's named acceptance test
 */
export function compareGate(current: GateResult, baseline: GateResult | null | undefined, requirePass = false): Comparison {
  const make = (verdict: Comparison["verdict"], added: Diagnostic[] = []): Comparison => ({ gate: current.gate, verdict, newDiagnostics: added, current });
  if (current.status === "skipped") return make("skipped");
  if (current.status === "passed") return make("pass");
  if (current.status === "timeout") return make("timeout", current.diagnostics);
  if (requirePass || baseline?.status !== "failed") return make("regressed", current.diagnostics);
  if (isUnparsed(current) && isUnparsed(baseline)) {
    const text = (r: GateResult): string => normalizeOutput(r.diagnostics.map((d) => d.message).join("\n"));
    const same = current.exitCode === baseline.exitCode && text(current) === text(baseline);
    return same ? make("baseline_same") : make("regressed", current.diagnostics);
  }
  const added = newDiagnostics(current.diagnostics, baseline.diagnostics);
  return make(added.length === 0 ? "baseline_same" : "regressed", added);
}

/** @returns diagnostics in current that baseline does not have, counted: a second copy of a known one is new */
export function newDiagnostics(current: readonly Diagnostic[], baseline: readonly Diagnostic[]): Diagnostic[] {
  const key = (d: Diagnostic): string => JSON.stringify([d.file, d.code, normalizeOutput(d.message)]);
  const left = new Map<string, number>();
  for (const d of baseline) left.set(key(d), (left.get(key(d)) ?? 0) + 1);
  return current.filter((d) => {
    const n = left.get(key(d)) ?? 0;
    left.set(key(d), n - 1);
    return n <= 0;
  });
}

const VOLATILE: readonly (readonly [RegExp, string])[] = [
  [/\u001b\[[0-9;]*[A-Za-z]/g, ""],
  [/\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>"],
  [/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>"],
  [/\b\d+(?:\.\d+)?\s?(?:ms|sec|seconds|min)\b|\b\d+(?:\.\d+)?s\b/g, "<duration>"],
  [/\b\d+(?:\.\d+)?\s?(?:B|kB|KB|KiB|MB|MiB)\b/g, "<size>"],
  [/\br\d{8}-\d{6}-[0-9a-f]{4}\b/gi, "<run>"],
  [/\b0x[0-9a-f]+\b/gi, "<addr>"],
  [/--seed[= ]\d+\b/g, "--seed <seed>"],
  [/\bpid[=: ]\d+\b/gi, "pid <pid>"],
  [/\blocalhost:\d+\b/gi, "localhost:<port>"],
  [/(?:[A-Za-z]:)?[\\/][^\s:"'()]*(?:\.harness-worktrees|workspaces)[\\/][^\s:"'()]+/g, "<worktree>"],
  [/(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\/(?:tmp|var|private|Users|home|opt|srv|root|app|workspace)\/)[^\s:"'()]+/g, "<path>"],
  [/\.[A-Za-z0-9_-]{6,12}(?=\.(?:m?js|css|map)\b)/g, ".<hash>"], // index.BkZ3c9aQ.js
  [/\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<hash>"], // never a plain decimal number
];

/** @returns text with times, sizes, run ids, paths and hashes replaced, so two runs of a failing tool compare equal */
export function normalizeOutput(text: string): string {
  return VOLATILE.reduce((s, [re, to]) => s.replace(re, to), text).replace(/[ \t]+/g, " ").trim();
}

// Output no parser understood.
function isUnparsed(result: GateResult): boolean {
  return result.diagnostics.length > 0 && result.diagnostics.every((d) => d.code === "output" && d.file === null);
}
