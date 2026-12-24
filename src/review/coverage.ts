// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { frameworkLine } from "../evidence/version.ts";
import { type Json, isObject } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import { type DiffFile, codeLines } from "../repo/diff.ts";
import { clip, sameName } from "../text.ts";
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
  const user = renderPrompt("review_request_user", { framework: frameworkLine(ctx.framework), request: fence(scope.request), subject, notes: ctx.notes, diff: fence(chunk.text),
    task: scope.task === null ? null : fence(scope.task), others: scope.others.length === 0 ? null : fence(scope.others.join("\n")) });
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
