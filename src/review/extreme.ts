// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Unified Anomaly Card model and extractive-quote adjudication gate for Extreme careful mode.
// Hard deterministic failures (role leaks, XSS, crashes, geometry/focus bugs) skip adjudication and go straight
// to confirm_test. Ambiguous differences must supply a real substring quote to be dismissed as intentional,
// preventing small-model rubber-stamping.

import { createHash } from "node:crypto";

export type ProbeKind = "canary" | "metamorphic" | "ui-physics";
export type AdjudicationVerdict = "INTENTIONAL" | "DEFECT" | "NEED_CONTEXT";

export interface AnomalyCard {
  probe: ProbeKind;
  rule: string;
  target: string;
  evidenceA: string;
  evidenceB: string;
  reproHint: string;
  deterministic: boolean;
}

export interface AdjudicationReply {
  verdict: AdjudicationVerdict;
  evidenceQuote: string;
}

/** Stable fingerprint for caching accepted exceptions without re-asking on future runs. */
export function anomalyFingerprint(card: Pick<AnomalyCard, "probe" | "rule" | "target">): string {
  return createHash("sha256").update(`${card.probe}:${card.rule}:${card.target}`).digest("hex").slice(0, 16);
}

/** Verify that a quoted justification literally appears in the user request or nearby source text. */
export function verifyIntentionalQuote(quote: string, ...sources: readonly string[]): boolean {
  const needle = quote.trim().replace(/\s+/g, " ");
  if (needle.length < 6) return false;
  return sources.some((src) => src.replace(/\s+/g, " ").includes(needle));
}

/**
 * Route an anomaly card to its effective verdict:
 * - Deterministic failures (role leaks, XSS, 500s, overflow, occlusion, focus loss) are always DEFECT.
 * - INTENTIONAL is accepted only when backed by a verified substring quote from the request or code comments.
 * - Hallucinated or empty quotes automatically downgrade INTENTIONAL to NEED_CONTEXT.
 */
export function adjudicateAnomaly(
  card: AnomalyCard,
  reply: AdjudicationReply | null,
  sources: readonly string[],
): AdjudicationVerdict {
  if (card.deterministic) return "DEFECT";
  if (reply === null) return "NEED_CONTEXT";
  if (reply.verdict === "INTENTIONAL") {
    return verifyIntentionalQuote(reply.evidenceQuote, ...sources) ? "INTENTIONAL" : "NEED_CONTEXT";
  }
  return reply.verdict;
}

/** True when a review mode runs the full per-task and final review passes. */
export function isFullReview(mode: string): boolean {
  return mode === "full" || mode === "extreme";
}
