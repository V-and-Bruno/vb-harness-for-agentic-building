// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError, codeOf } from "../errors.ts";
import { frameworkLine } from "../evidence/version.ts";
import { isFile } from "../fsx.ts";
import { estimate } from "../model/tokens.ts";
import { type Json, isObject } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import { type DiffFile, codeLines } from "../repo/diff.ts";
import { resolveInWorktree } from "../repo/paths.ts";
import { clip, linesOf, sameName } from "../text.ts";
import { fence } from "../untrusted.ts";
import type { Prepared } from "./chunks.ts";
import { type Claim, type ReviewContext, emit, replyFailure } from "./context.ts";
import { promptProblems } from "./prompt-check.ts";

/** What a change was asked to do. */
export interface Scope {
  request: string;
  /** this task's plan text, null for the whole run */
  task: string | null;
  /** the plan's other tasks, which own the rest of the request */
  others: readonly string[];
}

/** One thing the request asks for. elsewhere: another task owns it. */
interface RequestItem { requirement: string; status: (typeof STATUSES)[number]; file: string; why: string }

const STATUSES = ["met", "missing", "elsewhere"] as const;
const MAX_ITEMS = 20;
const RUN = "request-check";
const FULL_FILE_MAX_BYTES = 16 * 1024;
const FULL_FILE_MAX_LINES = 400;
const MAX_READ_BYTES = 512 * 1024;
const CONTEXT_RADIUS = 30;
const COMPACT_RADIUS = 10;
const FILES_SHARE = 0.35;
const ROOM_MARGIN = 200;
const TEXT = { type: "string" };
const SCHEMA: Json = {
  type: "object", required: ["items"],
  properties: { items: { type: "array", maxItems: MAX_ITEMS, items: { type: "object", required: ["requirement", "status", "file", "why"],
    properties: { requirement: TEXT, status: { ...TEXT, enum: STATUSES }, file: TEXT, why: TEXT } } } },
};

function parseItems(raw: unknown): RequestItem[] {
  if (!isObject(raw) || !Array.isArray(raw["items"])) throw new ParseError("the request check reply is not a JSON object with items");
  return raw["items"].slice(0, MAX_ITEMS).map((item: unknown) => {
    if (!isObject(item)) throw new ParseError("each item must be an object");
    const status = STATUSES.find((s) => s === item["status"]);
    if (status === undefined) throw new ParseError(`status must be one of ${STATUSES.join(", ")}`);
    const text = (key: string): string => (typeof item[key] === "string" ? clip(item[key], 300) : "");
    return { status, requirement: text("requirement"), file: text("file"), why: text("why") };
  });
}

/**
 * The check against the request: one reply that goes through the request item by item. Discovery never sees the request,
 * and in a field eval four changes that left out something the request asked for got empty reviews. A gap goes straight
 * to the confirming test, without the verifier: a test that fails is its proof (I8), and a gap is often code that isn't
 * there, which has no line for the verifier to check.
 * @param failures gets a line when the check could not run
 * @returns accepted claims, one for each gap
 * @throws ModelUnavailableError
 */
export async function checkRequest(ctx: ReviewContext, scope: Scope, { chunks, skipped, omitted }: Prepared, subject: string, failures: string[]): Promise<Claim[]> {
  const notRun = (kind: "skipped" | "rejected", message: string, reason?: string): Claim[] => {
    failures.push(`${RUN}: ${message}`);
    emit(ctx, "review.discover", kind, { subject: RUN, detail: message, ...(reason === undefined ? {} : { reason }) });
    return [];
  };
  const left = [...skipped, ...omitted].map(([path]) => path);
  const [chunk] = chunks;
  // An empty change does nothing the request asks for, and a change whose every file was left out of review cannot be
  // compared with it. Either way the record says so rather than skipping quietly.
  if (chunk === undefined) {
    const why = left.length === 0 ? "the change is empty" : `every changed file was left out of review (${left.slice(0, 5).join(", ")})`;
    return notRun("skipped", `not run: ${why}, so nothing could be compared with the request`, "request.nothing_to_check");
  }
  // A gap read from part of a diff could be in the part not shown.
  if (chunks.length > 1) return notRun("skipped", `not run: the diff is in ${chunks.length} parts, so the check would not see all of it`);
  const system = renderPrompt("review_request_system");
  const baseFields = {
    framework: frameworkLine(ctx.framework),
    request: fence(scope.request),
    subject,
    notes: ctx.notes,
    diff: fence(chunk.text),
    task: scope.task === null ? null : fence(scope.task),
    others: scope.others.length === 0 ? null : fence(scope.others.join("\n")),
  };
  const baseUser = renderPrompt("review_request_user", { ...baseFields, fileContext: null });
  const totalRoom = await ctx.client.promptRoom("reviewer");
  const remaining = totalRoom - estimate(system) - estimate(baseUser) - ROOM_MARGIN;
  const budget = Math.min(remaining, Math.floor(totalRoom * FILES_SHARE));
  const rawContext = buildRequestFileContext(ctx, chunk.files, budget);
  const user = rawContext === "" ? baseUser : renderPrompt("review_request_user", { ...baseFields, fileContext: fence(rawContext) });
  const problems = promptProblems({ stage: "request", system, user, files: chunk.files.map((f) => f.path) });
  if (problems.length > 0) return notRun("rejected", `prompt check failed: ${problems.join("; ")}`, "claim.failed_checks");
  emit(ctx, "review.discover", "stage_started", { subject: RUN });
  try {
    const items = (await ctx.client.complete("reviewer", { system, user }, { label: `${ctx.label}.request`, schema: SCHEMA, parser: parseItems })).value;
    const gaps = items.filter((i) => i.status === "missing");
    emit(ctx, "review.discover", "stage_finished", { subject: RUN, detail: `${items.length} items, ${gaps.length} missing` });
    return gaps.map((gap, i) => toClaim(`G${i + 1}`, gap, chunk.files));
  } catch (error) {
    const { reason, message } = replyFailure(error);
    return notRun("rejected", message, reason);
  }
}

// The file the model named is kept even when the change does not touch it: a gap is often in a file that is missing.
function toClaim(id: string, gap: RequestItem, files: readonly DiffFile[]): Claim {
  const named = gap.file.trim().replaceAll("\\", "/").replace(/^\.?\//, "").replace(/^[ab]\//, "");
  const file = named === "" ? files[0]?.path ?? "" : named;
  const shown = files.find((f) => sameName(f.path, file));
  const added = shown === undefined ? undefined : codeLines(shown).find((l) => l.kind === "+");
  return {
    id, outcome: "accept", reason: "request.gap", reasons: [gap.why], severity: "high", verdict: null, citations: [],
    finding: { file, line: added?.newLine ?? 1, severity: "high", confidence: "medium", problem: `The request asks for this and the change does not do it: ${gap.requirement} ${gap.why}`.trim(),
      evidence: added?.text ?? "", mechanism: gap.why, preconditions: "", foundBy: [RUN] },
  };
}

function mergeRanges(ranges: readonly [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function formatSlice(path: string, lines: readonly string[], ranges: readonly [number, number][]): string {
  const head = `### FILE: ${path} (lines ${ranges.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(", ")} of ${lines.length})`;
  const body: string[] = [];
  for (let r = 0; r < ranges.length; r += 1) {
    const [s, e] = ranges[r]!;
    if (r > 0) body.push("...");
    for (let ln = s; ln <= e; ln += 1) body.push(`${String(ln).padStart(5)}| ${lines[ln - 1] ?? ""}`);
  }
  return `${head}\n${body.join("\n")}`;
}

function renderFileContext(file: DiffFile, lines: readonly string[], bytes: number, radius: number): string {
  if (radius === CONTEXT_RADIUS && bytes <= FULL_FILE_MAX_BYTES && lines.length <= FULL_FILE_MAX_LINES) {
    return `### FILE: ${file.path} (full file, ${lines.length} lines)\n${lines.map((l, i) => `${String(i + 1).padStart(5)}| ${l}`).join("\n")}`;
  }
  const changed = file.lines.filter((l) => l.kind === "+" && l.newLine !== null).map((l) => l.newLine as number);
  const anchors = changed.length > 0 ? changed : [1];
  const ranges = mergeRanges(anchors.map((ln) => [Math.max(1, ln - radius), Math.min(lines.length, ln + radius)]));
  return formatSlice(file.path, lines, ranges);
}

/**
 * Load changed files for request-check: whole file up to FULL_FILE_MAX_BYTES/LINES, else expanded lines around edits.
 * Stays within budgetTokens and skips deleted, binary, protected, and oversized files.
 */
export function buildRequestFileContext(ctx: Pick<ReviewContext, "root" | "protectedPaths">, files: readonly DiffFile[], budgetTokens: number): string {
  if (budgetTokens < 80) return "";
  const blocks: string[] = [];
  let used = 0;
  for (const file of files) {
    if (file.deleted || file.binary) continue;
    let raw: Buffer;
    try {
      const full = resolveInWorktree(ctx.root, file.path, ctx.protectedPaths);
      if (!isFile(full) || fs.statSync(full).size > MAX_READ_BYTES) continue;
      raw = fs.readFileSync(full);
    } catch (error) {
      if (error instanceof PathError || codeOf(error) === "ENOENT") continue;
      throw error;
    }
    if (raw.includes(0)) continue;
    const lines = linesOf(raw.toString("utf8"));
    if (lines.length === 0) continue;
    let block = renderFileContext(file, lines, raw.length, CONTEXT_RADIUS);
    if (used + estimate(block) + 4 > budgetTokens) {
      block = renderFileContext(file, lines, raw.length, COMPACT_RADIUS);
    }
    if (used + estimate(block) + 4 > budgetTokens) continue;
    blocks.push(block);
    used += estimate(block) + 4;
  }
  return blocks.join("\n\n");
}
