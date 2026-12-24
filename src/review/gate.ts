// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { EvidenceRecord } from "../evidence/retrieve.ts";
import { clip } from "../text.ts";
import { type Finding, LEVELS, type Level, withoutMarker } from "./findings.ts";
import { MIN_TRIGGER, type Verdict } from "./verify.ts";

/** A docs citation that passed the verbatim check. */
export interface Citation { evidence: EvidenceRecord; quote: string; relation: "supports" | "contradicts" }

export interface Decision {
  outcome: "accept" | "reject" | "abstain";
  /** a reason code (DESIGN.md 10.3) for reject and abstain */
  reason: string | null;
  reasons: string[];
  citations: Citation[];
}

const MIN_QUOTE = 12;
/** Claim markers per framework, by lower-case name. A marked claim needs docs to be accepted. */
const MARKERS: Record<string, RegExp> = {
  astro: new RegExp(["\\bAstro\\.[a-z]", "astro:[a-z]", "\\b(?:client|server|is|set|transition|define):[a-z]", "getStaticPaths", "getCollection", "getEntry",
    "defineCollection", "defineConfig", "defineMiddleware", "defineAction", "content\\.config", "import\\.meta\\.glob", "\\bprerender\\b", "<slot\\b", "\\bslot=", "\\bastro\\b"].join("|"), "i"),
};
const LANGUAGE = /^(?:none|language|javascript|typescript|js|ts|ruby|rb|python|py|go|golang|rust|rs|java|kotlin|kt|sql|bash|sh|shell|css|scss|html|php|c|cpp|csharp|cs)?$/i;

/** @returns whether the claim is about the stack's framework */
export function isFrameworkClaim(finding: Finding, verdict: Verdict | null, framework: string): boolean {
  const name = framework.toLowerCase();
  const markers = Object.hasOwn(MARKERS, name) ? MARKERS[name] : undefined;
  if (markers?.test(finding.problem)) return true;
  if (markers !== undefined && finding.file.endsWith(`.${name}`) && markers.test(finding.evidence)) return true;
  return verdict?.claimType === "framework-api" && name !== "" && verdict.framework.toLowerCase().includes(name);
}

export function abstained(why: string): Decision {
  return { outcome: "abstain", reason: "verify.abstained", reasons: [why], citations: [] };
}

export interface GateInput {
  finding: Finding;
  verdict: Verdict | null;
  /** the code the verifier saw, by file, so a quote of several lines never spans files */
  seen: ReadonlyMap<string, string>;
  evidence: (id: string) => EvidenceRecord | null;
  framework: string;
  typecheckPassed: boolean;
}

/**
 * The evidence gate: code, not a model, decides whether a claim survives verification.
 * - accept needs a verifier "accept", no contradicted statement, a code quote verbatim in the code the verifier saw, a
 *   concrete trigger, and for a framework claim a verbatim, version-matched docs citation that supports it;
 * - reject needs checkable evidence: a verbatim refutation quote or a contradicting docs citation;
 * - a verdict that depends on code neither shown nor fetched abstains (verify.unseen_code);
 * - a claim that needs a value outside its declared type is rejected when the typecheck gate passed
 *   (verify.requires_type_violation).
 * Model confidence and agreement between runs never count.
 */
export function decide({ finding, verdict: v, seen, evidence, framework, typecheckPassed }: GateInput): Decision {
  if (v === null) return abstained("verification did not produce a usable verdict");
  const notes: string[] = [];
  const citations = cite(v, evidence, notes);
  const matched = (relation: Citation["relation"]): Citation[] =>
    citations.filter((c) => c.relation === relation && c.evidence.sourceType === "official-docs" && c.evidence.versionMatched);
  const contradicts = matched("contradicts");
  const inSeen = (quote: string): boolean => [...seen.values()].some((code) => isQuoteIn(quote, code, true));
  const quoted = inSeen(v.codeQuote);
  const make = (outcome: Decision["outcome"], reason: string | null, ...reasons: string[]): Decision => ({ outcome, reason, reasons: [...reasons, ...notes], citations });

  if (v.requiresTypeViolation && typecheckPassed) {
    return quoted ? make("reject", "verify.requires_type_violation", "the failure needs a value outside its declared type, and the typecheck gate passed")
      : make("abstain", "verify.no_evidence", "verifier claimed requires_type_violation without a verbatim code quote from the seen code");
  }
  if (v.verdict === "abstain") return make("abstain", v.dependsOnUnseen ? "verify.unseen_code" : "verify.abstained", `verifier abstained${v.reason === "" ? "" : `: ${clip(v.reason, 200)}`}`);
  if (v.dependsOnUnseen) return make("abstain", "verify.unseen_code", `depends on code not shown or fetched: ${clip(v.unseen, 200)}`);
  if (v.verdict === "reject") {
    if (contradicts.length > 0) return make("reject", "verify.contradicted_by_docs", `contradicted by version-matched docs (${idsOf(contradicts)})`);
    if (inSeen(v.refutationQuote)) return make("reject", "verify.refuted_by_code", "refuted by code the verifier saw");
    const wrong = v.falseStatements ?? [];
    return make("abstain", "verify.no_evidence", wrong.length === 0 ? "the verifier rejected the claim without grounded evidence"
      : `the verifier says the claim is false (${clip(wrong.join("; "), 200)}) but gave no checkable evidence`);
  }
  const problems = acceptProblems(v, quoted, matched("supports"), contradicts, isFrameworkClaim(finding, v, framework));
  if (problems.length === 0) return make("accept", null, "all evidence requirements met");
  return make("abstain", contradicts.length === 0 ? "verify.no_evidence" : "verify.contradicted_by_docs", ...problems);
}

function acceptProblems(v: Verdict, quoted: boolean, supports: Citation[], contradicts: Citation[], aboutFramework: boolean): string[] {
  const triggered = v.trigger.length >= MIN_TRIGGER || (supports.length > 0 && v.preconditions.length >= MIN_TRIGGER);
  // A claim about another library, for which there is no docs source.
  const otherLibrary = v.claimType === "framework-api" && !aboutFramework && !LANGUAGE.test(v.framework);
  const checks: [boolean, string][] = [
    [v.falseStatements === null, "no false_statements list"],
    [(v.falseStatements ?? []).length > 0, `verifier lists contradicted statements: ${clip((v.falseStatements ?? []).join("; "), 200)}`],
    [!quoted, "code_quote is not verbatim in the code the verifier saw"],
    [!triggered, "no concrete trigger"],
    [aboutFramework && supports.length === 0, "framework claim without a verbatim, version-matched docs citation that supports it"],
    [contradicts.length > 0, `version-matched docs contradict it (${idsOf(contradicts)})`],
    [otherLibrary, `claim depends on ${v.framework} behaviour; no documentation source is available for it`],
  ];
  return checks.filter(([bad]) => bad).map(([, why]) => why);
}

const idsOf = (citations: readonly Citation[]): string => citations.map((c) => c.evidence.id).join(", ");

// Citations whose quote is verbatim in the cited record; the others are noted and ignored.
function cite(v: Verdict, evidence: GateInput["evidence"], notes: string[]): Citation[] {
  return v.citations.flatMap(({ evidenceId, quote, relation }) => {
    const record = evidence(evidenceId);
    if (record === null) notes.push(`citation ${evidenceId} does not exist (ignored)`);
    else if (relation !== "supports" && relation !== "contradicts") notes.push(`citation ${record.id} has no supports/contradicts relation (ignored)`);
    else if (!isQuoteIn(quote, record.excerpt)) notes.push(`citation ${record.id}: quoted text is not in the retrieved passage (ignored)`);
    else return [{ evidence: record, quote: clip(squash(quote), 300), relation }];
    return [];
  });
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * Whether quote is verbatim, apart from white space, inside text. A quote of code may skip lines when every quoted line
 * appears in order; one of prose is compared without Markdown marks.
 */
export function isQuoteIn(quote: string, text: string, code = false): boolean {
  const plain = (s: string): string => squash(code ? s : s.replace(/[`*_]+/g, ""));
  const lines = quote.split(/\r?\n/).map((l) => (code ? withoutMarker(l) : l));
  const wanted = plain(lines.join("\n"));
  if (wanted.length < MIN_QUOTE) return false;
  if (plain(text).includes(wanted)) return true;
  const quoted = lines.map(squash).filter((l) => l !== "");
  if (!code || quoted.length < 2) return false;
  const hay = text.split(/\r?\n/).map(squash);
  let at = 0;
  return quoted.every((line) => {
    const found = hay.findIndex((l, i) => i >= at && l.includes(line));
    at = found + 1;
    return found >= 0;
  });
}

/** Published severity never exceeds the impact the verifier demonstrated. */
export function demonstratedSeverity(finding: Finding, verdict: Verdict | null): Level {
  return LEVELS[Math.min(LEVELS.indexOf(finding.severity), LEVELS.indexOf(verdict?.impact ?? "low"))] ?? "low";
}
