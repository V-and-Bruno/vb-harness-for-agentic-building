// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "../../src/parse.ts";
import { type GateInput, decide, demonstratedSeverity, isFrameworkClaim, isQuoteIn } from "../../src/review/gate.ts";
import { promptProblems } from "../../src/review/prompt-check.ts";
import { type Verdict, parseChallenge, parseVerdicts } from "../../src/review/verify.ts";
import { fence } from "../../src/untrusted.ts";
import { finding, verdict as raw } from "../support/review-fixture.ts";

const CODE = "const { Icon, size } = ICONS[plan.icon];\nreturn <Icon size={size} />;";
const verdict = (over: Json = {}): Verdict => parseVerdicts({ verdicts: [raw(1, "const { Icon, size } = ICONS[plan.icon];",
  { trigger: "Render the card with a plan whose icon is not a key of ICONS.", impact: "medium", ...over })] }, 1).get(1)!;
const run = (v: Verdict | null, over: Partial<GateInput> = {}) => decide({ finding: finding({ file: "src/Card.tsx", problem: "An unknown icon crashes the render." }), verdict: v,
  seen: new Map([["src/Card.tsx", CODE]]), evidence: () => null, framework: "Astro", typecheckPassed: true, ...over });
const outcome = (over: Json, input: Partial<GateInput> = {}): unknown[] => {
  const d = run(verdict(over), input);
  return [d.outcome, d.reason];
};

test("a grounded accept is accepted; unseen code abstains", () => {
  assert.deepEqual(outcome({}), ["accept", null]);
  assert.deepEqual(outcome({ depends_on_unseen: true, unseen: "PricingPlanType" }), ["abstain", "verify.unseen_code"]);
  assert.match(run(verdict({ depends_on_unseen: true, unseen: "PricingPlanType" })).reasons[0] ?? "", /PricingPlanType/);
  assert.deepEqual(outcome({ verdict: "reject", depends_on_unseen: true, unseen: "helper" }), ["abstain", "verify.unseen_code"]);
});

test("a claim that breaks a declared type is rejected only when the type check passed", () => {
  assert.deepEqual(outcome({ requires_type_violation: true }), ["reject", "verify.requires_type_violation"]);
  assert.equal(outcome({ requires_type_violation: true }, { typecheckPassed: false })[0], "accept");
  assert.deepEqual(outcome({ requires_type_violation: true, code_quote: "missing quote here" }), ["abstain", "verify.no_evidence"]);
});

test("accepts need a verbatim quote and a concrete trigger; rejects need evidence", () => {
  assert.deepEqual(outcome({ code_quote: "ICONS.get(plan.icon) ?? crash()" }), ["abstain", "verify.no_evidence"]);
  assert.equal(outcome({ trigger: "sometimes" })[0], "abstain");
  assert.equal(outcome({ false_statements: ["it is not a crash"] })[0], "abstain");
  assert.deepEqual(outcome({ verdict: "reject" }), ["abstain", "verify.no_evidence"]);
  assert.deepEqual(outcome({ verdict: "reject", refutation_quote: "return <Icon size={size} />;" }), ["reject", "verify.refuted_by_code"]);
  assert.equal(run(null).reason, "verify.abstained");
  assert.deepEqual(outcome({ verdict: "abstain" }), ["abstain", "verify.abstained"]);
  const seen = new Map([["a.ts", "const firstValue = callOne(id);"], ["b.ts", "return secondValue.toUpperCase();"]]);
  assert.equal(outcome({ code_quote: "const firstValue = callOne(id);\nreturn secondValue.toUpperCase();" }, { seen })[0], "abstain", "a quote cannot span files");
});

test("framework claims need documentation; other libraries have none", () => {
  const astro = finding({ file: "src/A.astro", problem: "Astro.slots.has does not exist, so the build fails.", evidence: "Astro.slots.has" });
  assert.ok(isFrameworkClaim(astro, null, "Astro"));
  assert.match(run(verdict(), { finding: astro }).reasons.join(), /framework claim without/);
  assert.match(run(verdict({ claim_type: "framework-api", framework: "react" })).reasons.join(), /no documentation source/);
  assert.ok(!run(verdict({ claim_type: "framework-api", framework: "ruby" }), { finding: finding() }).reasons.join().includes("no documentation source"), "a language is not another framework");
});

test("quotes may skip lines but not reorder them, and severity never exceeds what was shown", () => {
  const text = "a = fetchUser(id);\nlog(a);\nrender(a.name.toUpperCase());";
  assert.ok(isQuoteIn("a = fetchUser(id);\nrender(a.name.toUpperCase());", text, true));
  assert.ok(!isQuoteIn("render(a.name.toUpperCase());\na = fetchUser(id);", text, true));
  assert.ok(!isQuoteIn("short", text, true));
  assert.ok(isQuoteIn("    3 +a = fetchUser(id);", text, true), "line numbers and markers are ignored");
  assert.equal(demonstratedSeverity(finding(), verdict()), "medium");
  assert.equal(demonstratedSeverity(finding(), null), "low");
});

test("verdicts are matched by position and normalised", () => {
  const v = parseVerdicts({ verdicts: [{ id: 7, verdict: "maybe" }, { id: 9, claim_type: "x" }] }, 2);
  assert.deepEqual([[...v.keys()], v.get(1)?.verdict, v.get(2)?.claimType, v.get(1)?.dependsOnUnseen], [[1, 2], "abstain", "other", false]);
  assert.throws(() => parseVerdicts({ nope: 1 }, 1), { name: "ParseError" });
  assert.throws(() => parseVerdicts({ verdicts: [{ id: 1 }, { id: "1" }, { id: 2 }] }, 2), { name: "ParseError" });
  assert.deepEqual([...parseVerdicts({ verdicts: [{ id: "1", verdict: "accept" }] }, 1).keys()], [1]);
});

test("a claim survives the challenge only on a concrete concession", () => {
  const c = (h: Json) => parseChallenge({ defence: "d", defence_holds: false, concede_reason: "", unseen: "", ...h }).result;
  const why = "an icon outside the map throws on destructuring";
  assert.deepEqual([c({ concede_reason: why }), c({ concede_reason: "short" }), c({ defence_holds: true })], ["survives", "holds", "holds"]);
  assert.equal(c({ concede_reason: "the type cannot be proven because PricingPlanType is not shown", unseen: "PricingPlanType" }), "abstain");
  assert.deepEqual([c({ concede_reason: why, unseen: "none" }), c({ concede_reason: why, unseen: "N/A" })], ["survives", "survives"]);
  assert.equal(parseChallenge("junk").result, "holds");
});

test("the prompt check ignores words inside fenced code", () => {
  assert.deepEqual(promptProblems({ stage: "verify", system: "untrusted", user: `Framework: Astro 1\n${fence("const severity: high = 1;")}\nclaim text`, claims: ["claim text"] }), []);
});
