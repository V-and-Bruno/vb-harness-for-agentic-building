// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { codeLines, parseDiff } from "../../src/repo/diff.ts";
import { prepareDiff, whyNotReviewed } from "../../src/review/chunks.ts";
import { parseDiscovery, reconcile, validateFindings } from "../../src/review/findings.ts";
import { SAMPLE_DIFF, finding, sampleFiles } from "../support/review-fixture.ts";

const LIMITS = { maxLines: 600, maxChars: 28_000, maxChunks: 2 };

test("lockfiles and binaries are left out, and new lines are numbered", () => {
  const p = prepareDiff(SAMPLE_DIFF, LIMITS);
  assert.deepEqual(p.chunks[0]?.files.map((f) => f.path), ["app/models/user.rb"]);
  assert.deepEqual(p.skipped, [["package-lock.json", "lockfile"], ["public/logo.png", "binary"]]);
  for (const text of ["### FILE: app/models/user.rb", '    3 +    first_name + " " + last_name', '    3 -    "#{first_name} #{last_name}"']) assert.ok(p.chunks[0]?.text.includes(text), text);
});

test("large files are cut with a marker, and source goes before config and docs", () => {
  const body = Array.from({ length: 2000 }, (_, i) => `+const v${i} = ${i};`).join("\n");
  const big = prepareDiff(`diff --git a/src/big.js b/src/big.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/big.js\n@@ -0,0 +1,2000 @@\n${body}\n`, { ...LIMITS, maxLines: 100 });
  assert.equal(big.chunks.length, 1);
  assert.ok(big.chunks[0]!.text.split("\n").length <= 103);
  assert.match(big.chunks[0]!.text, /\[truncated: \d+ more diff lines/);
  const diff = Object.entries({ "README.md": "+doc", "config.json": "+{}", "src/a.ts": "+const a = 1;" }).map(([p, l]) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1,0 +1,1 @@\n${l}\n`).join("");
  const p = prepareDiff(diff, { ...LIMITS, maxLines: 4 });
  assert.deepEqual(p.chunks.map((c) => c.files.map((f) => f.path)), [["src/a.ts"], ["config.json"]]);
  assert.deepEqual(p.omitted, [["README.md", "size cap (max chunks reached)"]]);
});

test("a diff is read by its hunk counts", () => {
  const crlf = parseDiff("diff --git a/a.ts b/a.ts\r\n--- a/a.ts\r\n+++ b/a.ts\r\n@@ -1,3 +1,3 @@\r\n x\r\n\r\n-y\r\n+z\r\n\\ No newline at end of file\r\n");
  assert.deepEqual(codeLines(crlf[0]!).map((l) => [l.kind, l.oldLine, l.newLine]), [[" ", 1, 1], [" ", 2, 2], ["-", 3, null], ["+", null, 3]]);
  const files = parseDiff(`diff --git a/old.rb b/new.rb
rename from old.rb
rename to new.rb
--- a/old.rb
+++ b/new.rb
@@ -1,3 +1,3 @@
 line1
-diff --git a/fake b/fake
+diff --git a/real b/real

diff --git a/single_long.ts b/single_long.ts
--- a/single_long.ts
+++ b/single_long.ts
@@ -1,10 +1,10 @@
${Array(9).fill(" const a = 1;").join("\n")}
+const url = "${"x".repeat(1200)}";
`);
  assert.deepEqual(files.map((f) => f.path), ["new.rb", "single_long.ts"]);
  assert.equal(files[0]?.oldPath, "old.rb");
  assert.equal(whyNotReviewed(files[1]!), null, "one long line in a normal file is not minified");
});

test("a discovery reply is normalised", () => {
  const d = parseDiscovery({ summary: 42, findings: [null, "x", { file: "a", line: "12", severity: "HIGH" }], suspicious: "nope" });
  assert.deepEqual([d.summary, d.findings.length, d.suspicious], ["", 1, []]);
  assert.deepEqual([d.findings[0]?.line, d.findings[0]?.severity, d.findings[0]?.confidence], [12, "high", "low"]);
  assert.throws(() => parseDiscovery("I approve this PR!"), { name: "ParseError" });
});

test("a finding needs a file, a line and evidence that is in the diff", () => {
  const places = (raw: Parameters<typeof validateFindings>[0]) => validateFindings(raw, sampleFiles()).kept.map((k) => [k.file, k.line]);
  assert.deepEqual(places([finding({ file: "" }), finding({ line: null }), finding({ problem: "" }), finding()]), [["app/models/user.rb", 3]]);
  assert.deepEqual(places([finding({ evidence: "User.destroy_all" }), finding({ evidence: "end" }), finding({ file: "app/models/admin.rb" }), finding({ file: "package-lock.json", evidence: '"x": 2' }),
    finding({ line: 400 }), finding({ evidence: "first_name +" })]), []);
  assert.deepEqual(places([finding({ evidence: '    3 +    first_name + " " + last_name', line: 4 }), finding({ file: "./app/models/user.rb", evidence: 'def admin? = role == "admin"', line: 6 })]),
    [["app/models/user.rb", 3], ["app/models/user.rb", 6]]);
  const facts = validateFindings([finding({ evidence: "User.destroy_all" }), finding({ file: "app/models/admin.rb" }), finding({ line: 400 })], sampleFiles()).facts.join("\n");
  for (const fact of ['"User.destroy_all" does not appear anywhere in the diff of app/models/user.rb', "not one of the files you were shown (app/models/user.rb)",
    "you cited line 400, but the diff of app/models/user.rb only shows lines 1-7, and your evidence is on line 3"]) assert.ok(facts.includes(fact), facts);
  const hunks = parseDiff("diff --git a/a.rb b/a.rb\n--- a/a.rb\n+++ b/a.rb\n@@ -1,0 +1,1 @@\n+first_unique_line_alpha\n@@ -50,0 +50,1 @@\n+second_unique_line_beta\n");
  assert.deepEqual(validateFindings([finding({ file: "a.rb", line: 1, evidence: "first_unique_line_alpha\nsecond_unique_line_beta" })], hunks).kept, [], "evidence cannot span hunks");
});

test("duplicates collapse, and merging keeps who found what", () => {
  assert.equal(validateFindings([finding(), finding()], sampleFiles()).kept.length, 1);
  const merged = reconcile([finding({ foundBy: ["discovery-1"] })], [
    finding({ line: 4, problem: "NoMethodError raised when last_name is nil", evidence: "other", foundBy: ["discovery-2"] }),
    finding({ line: 6, problem: "Something else entirely about admins", evidence: "admin", foundBy: ["discovery-2"] })]);
  assert.deepEqual(merged.map((f) => f.foundBy), [["discovery-1", "discovery-2"], ["discovery-2"]]);
});
