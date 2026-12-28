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
