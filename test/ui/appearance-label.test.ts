// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("Settings Look labels the accent colour as Accent instead of Buttons", () => {
  const src = fs.readFileSync(new URL("../../src/ui/public/js/appearance.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\["accent",\s*"Buttons"\]/, "accent colour should not be labelled Buttons");
  assert.match(src, /\["accent",\s*"Accent"\]/, "expected accent colour to be labelled Accent");
});
