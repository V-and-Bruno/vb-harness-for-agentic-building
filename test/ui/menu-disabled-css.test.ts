// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("disabled menu items are dimmed and do not highlight on hover", () => {
  const css = fs.readFileSync(new URL("../../src/ui/public/app.css", import.meta.url), "utf8");
  assert.match(css, /\.menu\s+button:not\(:disabled\):hover/, "expected .menu button:not(:disabled):hover");
  assert.match(css, /\.menu\s+button:disabled\s*\{[^}]*color\s*:/, "expected .menu button:disabled color rule");
});
