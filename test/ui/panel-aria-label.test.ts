// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("openPanel updates the panel aria-label to match the active mode title", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/panel.js", import.meta.url), "utf8");
  assert.match(src, /\$\("panel"\)\.setAttribute\("aria-label",\s*titleText\)/, "expected panel aria-label to track titleText");
});
