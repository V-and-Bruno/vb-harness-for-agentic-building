// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("diagram downloadSvg notifies the user and returns instead of downloading when blank or invalid", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/diagram.js", import.meta.url), "utf8");
  assert.match(src, /import\s*\{[^}]*\bannounce\b[^}]*\}\s*from\s*"\.\/dom\.js"/, "expected announce import");
  assert.match(src, /const showToast =/, "expected local showToast helper");
  const idx = src.indexOf("const downloadSvg =");
  assert.ok(idx >= 0, "expected downloadSvg function");
  const body = src.slice(idx, idx + 400);
  assert.match(
    body,
    /if\s*\(!full\.svg\)\s*\{[^}]*announce\([^)]*\);[^}]*showToast\([^)]*\);[^}]*return;/,
    "expected downloadSvg to announce, toast, and return when full.svg is missing",
  );
});
