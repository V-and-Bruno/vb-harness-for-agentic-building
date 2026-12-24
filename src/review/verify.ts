// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { type DiffFile, type DiffLine, codeLines } from "../repo/diff.ts";
import { clip } from "../text.ts";
import { renderLine } from "./chunks.ts";
import { LEVELS, type Level } from "./findings.ts";

const EXCERPT_RADIUS = 14;
export const MIN_TRIGGER = 15;
const CLAIM_TYPES = ["framework-api", "language", "repository-logic", "security", "other"] as const;
const VERDICTS = ["accept", "reject", "abstain"] as const;
const RELATIONS = ["supports", "contradicts"] as const;

export interface VerdictCitation { evidenceId: string; quote: string; relation: string }

/** What the verifier said about one claim. The gate, not the verifier, decides. */
export interface Verdict {
  verdict: (typeof VERDICTS)[number];
  claimType: (typeof CLAIM_TYPES)[number];
  framework: string;
  codeQuote: string;
  /** null when the verifier gave no list */
  falseStatements: string[] | null;
  preconditions: string;
  trigger: string;
  refutationQuote: string;
  citations: VerdictCitation[];
  impact: Level | null;
  dependsOnUnseen: boolean;
  unseen: string;
  requiresTypeViolation: boolean;
  reason: string;
}

const TEXT = { type: "string" };
const BOOL = { type: "boolean" };
const all = (properties: Json): Json => ({ type: "object", required: Object.keys(properties), properties });
export const VERDICT_SCHEMA: Json = all({ verdicts: { type: "array", items: all({
  id: { type: "integer" }, claim_type: { ...TEXT, enum: CLAIM_TYPES }, framework: TEXT, code_does: TEXT, code_quote: TEXT,
  false_statements: { type: "array", items: TEXT }, preconditions: TEXT, trigger: TEXT, refutation: TEXT, refutation_quote: TEXT,
  citations: { type: "array", items: all({ evidence_id: TEXT, quote: TEXT, relation: { ...TEXT, enum: RELATIONS } }) },
  impact: { ...TEXT, enum: LEVELS }, depends_on_unseen: BOOL, unseen: TEXT, requires_type_violation: BOOL, verdict: { ...TEXT, enum: VERDICTS }, reason: TEXT,
}) } });
export const CHALLENGE_SCHEMA: Json = all({ defence: TEXT, defence_holds: BOOL, concede_reason: TEXT, unseen: TEXT });
export const SUPPORT_SCHEMA: Json = all({ establishes: { ...TEXT, enum: ["yes", "no", "partly"] }, reason: TEXT });
const NOTHING = /^(?:none|n\/a|na|nothing|no|empty|null|nil|-|\.)$/i;

const text = (value: unknown, max: number): string => (typeof value === "string" ? clip(value.trim(), max) : "");

/** @returns the numbered window around a cited line, as the verifier sees it */
export function excerpt(file: DiffFile, line: number): string {
  const { lines, cited } = around(file, line);
  return lines.map((l) => `${renderLine(l)}${l === cited ? "   <-- cited line" : ""}`).join("\n");
}

/** @returns the same window as plain code: what quotes are checked against */
export function excerptCode(file: DiffFile, line: number): string {
  return around(file, line).lines.map((l) => l.text).join("\n");
}

function around(file: DiffFile, line: number): { lines: DiffLine[]; cited: DiffLine | undefined } {
  const code = codeLines(file);
  const exact = code.findIndex((l) => l.newLine === line);
  const at = exact >= 0 ? exact : Math.max(code.findIndex((l) => l.kind === "-" && l.oldLine === line), 0);
  return { lines: code.slice(Math.max(at - EXCERPT_RADIUS, 0), at + EXCERPT_RADIUS + 1), cited: code[at] };
}

/**
 * Parse the verifier's final reply. Ids are remapped by position when the count matches but the numbering does not.
 * @param expected number of claims
 * @returns verdicts by claim number
 * @throws ParseError when there is no verdicts list, or ids repeat
 */
export function parseVerdicts(raw: unknown, expected: number): Map<number, Verdict> {
  const list = isObject(raw) ? raw["verdicts"] : null;
  if (!Array.isArray(list)) throw new ParseError("the verifier reply has no verdicts list");
  const given = list.filter(isObject).map((v) => ({ id: Number(typeof v["id"] === "string" ? v["id"].trim() || NaN : v["id"]), verdict: toVerdict(v) }));
  const isId = (id: number): boolean => Number.isInteger(id) && id >= 1 && id <= expected;
  const twice = [...new Set(given.map((v) => v.id).filter((id, i, ids) => Number.isInteger(id) && ids.indexOf(id) < i))];
  if (given.length === expected && (twice.length > 0 || !given.every((v) => isId(v.id)))) return new Map(given.map((v, i) => [i + 1, v.verdict]));
  if (twice.length > 0) throw new ParseError(`the verifier reply has duplicate verdict id(s): ${twice.join(", ")}`);
  return new Map(given.filter((v) => isId(v.id)).map((v) => [v.id, v.verdict]));
}

function toVerdict(v: Json): Verdict {
  const statements = v["false_statements"];
  return {
    verdict: VERDICTS.find((x) => x === v["verdict"]) ?? "abstain", claimType: CLAIM_TYPES.find((x) => x === v["claim_type"]) ?? "other",
    framework: text(v["framework"], 40), codeQuote: text(v["code_quote"], 600), refutationQuote: text(v["refutation_quote"], 600),
    falseStatements: Array.isArray(statements) ? statements.map((s) => text(s, 200)).filter((s) => s !== "") : null,
    preconditions: text(v["preconditions"], 300), trigger: text(v["trigger"], 300), unseen: text(v["unseen"], 300), reason: text(v["reason"], 300),
    citations: (Array.isArray(v["citations"]) ? v["citations"] : []).slice(0, 6).filter(isObject)
      .map((c) => ({ evidenceId: text(c["evidence_id"], 10), quote: text(c["quote"], 600), relation: text(c["relation"], 12) })),
    impact: LEVELS.find((x) => x === v["impact"]) ?? null, dependsOnUnseen: v["depends_on_unseen"] === true, requiresTypeViolation: v["requires_type_violation"] === true,
  };
}

/**
 * A claim survives its challenge only when the defence explicitly does not hold and a concrete failing scenario is given.
 * An answer that rests on code the challenger could not see abstains.
 */
export function parseChallenge(raw: unknown): { result: "survives" | "holds" | "abstain"; why: string } {
  if (!isObject(raw)) return { result: "holds", why: "challenge output unusable" };
  const unseen = text(raw["unseen"], 200);
  if (unseen !== "" && !NOTHING.test(unseen)) return { result: "abstain", why: `depends on code not shown: ${unseen}` };
  const concede = text(raw["concede_reason"], 300);
  if (raw["defence_holds"] === false && concede.length >= MIN_TRIGGER) return { result: "survives", why: concede };
  return { result: "holds", why: text(raw["defence"], 300) || "defence holds" };
}

/** @returns whether the cited passage establishes the claim, and why */
export function parseSupport(raw: unknown): { ok: boolean; why: string } {
  if (!isObject(raw)) return { ok: false, why: "support check output unusable" };
  const why = text(raw["reason"], 200);
  return { ok: raw["establishes"] === "yes" && why.length >= MIN_TRIGGER, why };
}
