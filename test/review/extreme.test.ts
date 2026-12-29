// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { REVIEW_MODES, parseConfig } from "../../src/config.ts";
import { MODES, currentMode } from "../../src/modes.ts";
import { findCanaryLeaks, makeCanary } from "../../src/review/canary-check.ts";
import { adjudicateAnomaly, anomalyFingerprint, isFullReview, verifyIntentionalQuote } from "../../src/review/extreme.ts";
import { computeContrastRatio, evaluateContrast, evaluateUiActionDelta, evaluateViewportGeometry } from "../../src/review/ui-probe.ts";

test("extreme review mode is registered in config, modes, and UI icons", () => {
  assert.ok(REVIEW_MODES.includes("extreme"));
  assert.ok(isFullReview("extreme"));
  assert.ok(isFullReview("full"));
  assert.equal(isFullReview("light"), false);

  const cfg = parseConfig({
    profiles: { default: { baseUrl: "http://127.0.0.1:8082/v1", model: "auto" } },
    roles: { planner: "default", implementer: "default", fixer: "default", reviewer: "default", verifier: "default", summarizer: "default", rescuer: "default", tester: "default" },
    review: "extreme",
  });
  assert.equal(cfg.review, "extreme");

  assert.equal([...MODES.keys()][0], "extreme", "Extreme should appear above Careful");
  assert.equal(MODES.get("extreme")?.experimental, true, "Extreme should be flagged as experimental");
  assert.equal(MODES.get("extreme")?.hidden, true, "Extreme stays hidden until checks are wired into runs");
  assert.doesNotMatch(MODES.get("extreme")?.text ?? "", /race/i, "do not describe race checks that do not exist");
  assert.equal(currentMode({ review: "extreme", requireGreenBaseline: true, maxFixRounds: 3 }), "extreme");

  const icons = fs.readFileSync(new URL("../../src/ui/public/js/icons.js", import.meta.url), "utf8");
  assert.match(icons, /extreme:\s*"careExtreme"/);
  const composer = fs.readFileSync(new URL("../../src/ui/public/js/composer.js", import.meta.url), "utf8");
  assert.match(composer, /badge:\s*m\.experimental\s*\?\s*\{\s*text:\s*"Experimental",\s*warn:\s*true\s*\}/);
  const buildJs = fs.readFileSync(new URL("../../src/ui/public/js/build.js", import.meta.url), "utf8");
  assert.match(buildJs, /m\.experimental\s*\?\s*\{\s*text:\s*"Experimental",\s*warn:\s*true\s*\}/);
  const css = fs.readFileSync(new URL("../../src/ui/public/app.css", import.meta.url), "utf8");
  assert.match(css, /\.tag\.warn-tag/);
});

test("canary leak detection flags forbidden role exposure and allows authorized roles", () => {
  const c1 = makeCanary("TEST", "private_notes", "title", ["admin"]);
  const c2 = makeCanary("TEST", "questions", "email", ["admin"], true);
  assert.match(c2.marker, /@canary\.invalid$/);

  const body = JSON.stringify({ rows: [{ id: 1 }], names: { private_note_id: { "1": c1.marker } } });
  const guestLeaks = findCanaryLeaks([c1, c2], "guest", "/api/praises", 200, body);
  assert.equal(guestLeaks.length, 1);
  assert.equal(guestLeaks[0]?.table, "private_notes");
  assert.equal(guestLeaks[0]?.role, "guest");

  assert.deepEqual(findCanaryLeaks([c1, c2], "admin", "/api/praises", 200, body), []);
  assert.deepEqual(findCanaryLeaks([c1, c2], "guest", "/api/praises", 403, body), []);
});

test("extractive quote gate blocks unverified INTENTIONAL dismissals and enforces deterministic DEFECTs", () => {
  const hardCard = { probe: "canary" as const, rule: "role-leak", target: "/api/praises", evidenceA: "closed", evidenceB: "leaked", reproHint: "GET /api/praises", deterministic: true };
  assert.equal(adjudicateAnomaly(hardCard, { verdict: "INTENTIONAL", evidenceQuote: "allow public access to private notes" }, ["allow public access to private notes"]), "DEFECT");

  const softCard = { ...hardCard, probe: "metamorphic" as const, deterministic: false };
  assert.equal(verifyIntentionalQuote("too short", "too short"), true);
  assert.equal(verifyIntentionalQuote("short", "short"), false);
  assert.equal(adjudicateAnomaly(softCard, { verdict: "INTENTIONAL", evidenceQuote: "hallucinated excuse" }, ["Trim trailing whitespace from title"]), "NEED_CONTEXT");
  assert.equal(adjudicateAnomaly(softCard, { verdict: "INTENTIONAL", evidenceQuote: "Trim trailing whitespace" }, ["Trim trailing whitespace from title"]), "INTENTIONAL");

  assert.equal(anomalyFingerprint(hardCard), anomalyFingerprint({ ...hardCard }));
  assert.notEqual(anomalyFingerprint(hardCard), anomalyFingerprint({ ...hardCard, target: "/api/other" }));
});

test("hardened UI physics evaluators avoid gradient and current-route false positives", () => {
  // Flat white on white fails contrast.
  assert.ok(evaluateContrast({ text: "Build", fg: [255, 255, 255, 1], bg: [255, 255, 255, 1], fontSizePx: 14, hasBackgroundImage: false, hasPseudoBackground: false }));
  // Pseudo-element or gradient background is skipped instead of false-flagging 1:1.
  assert.equal(evaluateContrast({ text: "Build", fg: [255, 255, 255, 1], bg: [255, 255, 255, 1], fontSizePx: 14, hasBackgroundImage: false, hasPseudoBackground: true }), null);
  assert.equal(evaluateContrast({ text: "Build", fg: [20, 22, 26, 1], bg: [20, 22, 26, 1], fontSizePx: 14, hasBackgroundImage: true, hasPseudoBackground: false }), null);
  assert.ok(computeContrastRatio([0, 0, 0, 1], [255, 255, 255, 1]) > 20);

  // Clicking New chat on empty Home is ignored when flagged as current-view nav.
  assert.deepEqual(evaluateUiActionDelta({ label: "New chat", isCurrentViewNav: true, visibleDelta: 0, srOnlyDelta: false, focusBefore: "TEXTAREA", focusAfter: "TEXTAREA" }), []);
  // Real sr-only trap and focus loss are caught.
  const traps = evaluateUiActionDelta({ label: "SVG", isCurrentViewNav: false, visibleDelta: 0, srOnlyDelta: true, focusBefore: "BUTTON", focusAfter: "BODY" });
  assert.deepEqual(traps.map((x) => x.kind), ["sr-only-trap", "focus-loss"]);

  const geom = evaluateViewportGeometry({ viewport: "375x812", overflowPx: 24, occludedLabels: ["Save"] });
  assert.deepEqual(geom.map((x) => x.kind), ["overflow", "occlusion"]);
});
