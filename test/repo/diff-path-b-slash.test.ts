// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiff } from "../../src/repo/diff.ts";

test("parseDiff preserves paths containing ' b/' in diff --git headers", () => {
  const diff = "diff --git a/src/a b/file.ts b/src/a b/file.ts\nBinary files differ\n";
  const files = parseDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.path, "src/a b/file.ts");
});

test("parseDiff still reads quoted paths, and both names of a rename", () => {
  assert.equal(parseDiff('diff --git "a/src/a\\tb.png" "b/src/a\\tb.png"\nBinary files differ\n')[0]?.path, "src/a\\tb.png");
  const moved = parseDiff("diff --git a/old/a.png b/new/longer.png\nrename from old/a.png\nrename to new/longer.png\n")[0];
  assert.deepEqual([moved?.oldPath, moved?.path], ["old/a.png", "new/longer.png"]);
});
