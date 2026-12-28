// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchCssRootTokens } from "../../src/ui/design-css.ts";

test("patchCssRootTokens matches exact custom property names, preserves whitespace, and handles comments", () => {
  const input = ":root {\n  --card--bg: #111111;\n  --bg: #222222\n}";
  const out = patchCssRootTokens(input, { "--bg": "#333333" });
  assert.equal(out, ":root {\n  --card--bg: #111111;\n  --bg: #333333\n}");

  assert.equal(
    patchCssRootTokens(":root { --bg: #222 ; }", { "--bg": "#333" }),
    ":root { --bg: #333 ; }",
  );
  assert.equal(
    patchCssRootTokens(":root { --font: sans }", { "--font": "serif" }),
    ":root { --font: serif }",
  );
  assert.equal(
    patchCssRootTokens(":root{/*x*/--bg:#111}", { "--bg": "#222" }),
    ":root{/*x*/--bg:#222}",
  );
});
