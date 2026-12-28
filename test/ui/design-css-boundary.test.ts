// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchCssRootTokens } from "../../src/ui/design-css.ts";

test("patchCssRootTokens matches exact custom property names and handles final declaration without semicolon", () => {
  const input = ":root {\n  --card--bg: #111111;\n  --bg: #222222\n}";
  const out = patchCssRootTokens(input, { "--bg": "#333333" });
  assert.match(out, /--card--bg:\s*#111111;/, "must not overwrite substring token --card--bg");
  assert.equal((out.match(/(?:^|[;{\s])--bg\s*:/g) ?? []).length, 1, "must update --bg in place instead of duplicating it");
  assert.match(out, /(?:^|[;{\s])--bg:\s*#333333/, "must apply new --bg value");
});
