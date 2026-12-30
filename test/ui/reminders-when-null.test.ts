// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("reminders when() guards null and undefined slot values", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/reminders.js", import.meta.url), "utf8");
  const idx = src.indexOf("export function when(");
  assert.ok(idx >= 0, "expected exported when() function");
  const body = src.slice(idx, idx + 220);
  assert.match(body, /if\s*\(\s*!slot\s*\)\s*return/, "expected null/empty guard before slot.split");
});
