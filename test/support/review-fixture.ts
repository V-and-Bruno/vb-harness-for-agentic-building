// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { prepareDiff } from "../../src/review/chunks.ts";
import type { RawFinding } from "../../src/review/findings.ts";
import type { Json } from "../../src/parse.ts";
import type { DiffFile } from "../../src/repo/diff.ts";
import { type Reply, ok } from "./fake-llm.ts";
import { NODE } from "./helpers.ts";
import type { FixtureOptions } from "./run-fixture.ts";

export const SAMPLE_DIFF = `diff --git a/app/models/user.rb b/app/models/user.rb
index 1111111..2222222 100644
--- a/app/models/user.rb
+++ b/app/models/user.rb
@@ -1,5 +1,7 @@
 class User < ApplicationRecord
   def full_name
-    "#{first_name} #{last_name}"
+    first_name + " " + last_name
   end
+
+  def admin? = role == "admin"
 end
diff --git a/package-lock.json b/package-lock.json
index 4444444..5555555 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,3 +1,3 @@
 {
-  "x": 1
+  "x": 2
 }
diff --git a/public/logo.png b/public/logo.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/public/logo.png differ
`;
const LIMITS = { maxLines: 600, maxChars: 28_000, maxChunks: 2 };
export const sampleFiles = (): DiffFile[] => prepareDiff(SAMPLE_DIFF, LIMITS).chunks[0]!.files;

export function finding<T extends Partial<RawFinding>>(over?: T): RawFinding & { line: number } {
  return { file: "app/models/user.rb", line: 3, severity: "high", confidence: "high", problem: "Raises NoMethodError when last_name is nil.", evidence: 'first_name + " " + last_name',
    mechanism: "", preconditions: "", expectedActual: "", unverified: "", foundBy: [], onAddedLine: false, ...over } as RawFinding & { line: number };
}

// --- whole reviews: a type checker, and a test runner whose files hold "expect_includes <path> <text>" lines ---

const UNIT = `import * as fs from "node:fs";
const fails = process.argv.slice(2).flatMap((t) => fs.readFileSync(t, "utf8").split("\\n").flatMap((line) => {
  const [, kind, path, text] = /^(expect_includes|expect_excludes) (\\S+) (.*)$/.exec(line.trim()) ?? [];
  if (!kind) return [];
  return fs.readFileSync(path, "utf8").includes(text) === (kind === "expect_includes") ? [] : [\`FAIL \${t}: \${line}\`];
}));
console.log(fails.join("\\n"));
process.exitCode = fails.length === 0 ? 0 : 1;
`;
export const REVIEW_SETUP: FixtureOptions = {
  files: {
    "tools/unit.mjs": UNIT, "tests/price.test.txt": "expect_includes src/lib/price.ts export function price\n",
    "src/types.ts": 'export type PlanIcon = "star" | "bolt";\nexport type Billing = "monthly" | "yearly";\nexport interface Plan { icon: PlanIcon; prices: Record<Billing, number> }\n',
    "src/components/icons.ts": "export const ICONS = { star: { Icon: Star, size: 16 }, bolt: { Icon: Bolt, size: 20 } };\n",
  },
  gates: { unit: { argv: [NODE, "tools/unit.mjs", "{tests}"], scope: "tests", costRank: 4 } },
};

export const DONE = ok("DONE");
export const json = (value: unknown): Reply => ok(JSON.stringify(value));
export const discovery = (findings: Json[]): Reply => json({ summary: "A change.", findings, suspicious: [] });
export const claim = (file: string, line: number, problem: string, evidence: string): Json =>
  ({ file, line, severity: "high", confidence: "high", problem, evidence, mechanism: "", preconditions: "", expected_actual: "", unverified: "" });
export const verdict = (id: number, quote: string, over: Json = {}): Json => ({
  id, claim_type: "repository-logic", framework: "none", code_does: "d", code_quote: quote, false_statements: [], preconditions: "", trigger: "Render it with the input the claim describes.",
  refutation: "", refutation_quote: "", citations: [], impact: "high", depends_on_unseen: false, unseen: "", requires_type_violation: false, verdict: "accept", reason: "r", ...over });
export const concede = (reason: string): Reply => json({ defence: "none", defence_holds: false, unseen: "", concede_reason: reason });
/** The fixer's reply with a confirming test. */
export const confirmTest = (path: string, content: string): Reply => json({ edits: [], tests: [{ op: "create", path, content }], notes: "t" });
