// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("diagram downloadSvg notifies the user instead of silently returning when blank or invalid", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/diagram.js", import.meta.url), "utf8");
  const idx = src.indexOf("const downloadSvg =");
  assert.ok(idx >= 0, "expected downloadSvg function");
  const body = src.slice(idx, idx + 320);
  assert.match(body, /if\s*\(!full\.svg\)\s*\{[^}]*announce\(/, "expected downloadSvg to announce when full.svg is missing");
});
