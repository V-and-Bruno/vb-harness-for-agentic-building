// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("serversPanel keeps the Figma guide link visible even after Figma MCP is added", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/connections.js", import.meta.url), "utf8");
  const idx = src.indexOf("function serversPanel(");
  assert.ok(idx >= 0, "expected serversPanel function");
  const fnBody = src.slice(idx, idx + 1400);
  const returnIdx = fnBody.indexOf("return [");
  assert.ok(returnIdx >= 0, "expected return array in serversPanel");
  const endIdx = fnBody.indexOf("].filter(Boolean);", returnIdx);
  const returnBlock = endIdx >= 0 ? fnBody.slice(returnIdx, endIdx) : fnBody.slice(returnIdx);
  assert.match(returnBlock, /FIGMA_GUIDE/, "expected FIGMA_GUIDE link in serversPanel return array outside !hasFigma guard");
  assert.equal((fnBody.match(/FIGMA_GUIDE/g) ?? []).length, 1, "expected exactly one FIGMA_GUIDE link in serversPanel");
});
