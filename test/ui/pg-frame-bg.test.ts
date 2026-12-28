// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("pg-frame uses design/theme background variable instead of hardcoded white", () => {
  const css = fs.readFileSync(new URL("../../src/ui/public/app.css", import.meta.url), "utf8");
  const match = /\.pg-frame\s*\{([^}]*)\}/.exec(css);
  assert.ok(match, "expected .pg-frame rule in app.css");
  assert.doesNotMatch(match[1] ?? "", /background\s*:\s*#fff(?:fff)?\b/i, "expected .pg-frame not to hardcode white background");
  assert.match(match[1] ?? "", /background\s*:\s*var\(--pg-bg/, "expected .pg-frame background to use --pg-bg");
});
