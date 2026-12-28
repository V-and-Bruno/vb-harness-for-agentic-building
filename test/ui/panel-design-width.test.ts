// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

test("panel.is-design matches panel width (780px) at max-width 1080px", () => {
  const css = fs.readFileSync(new URL("../../src/ui/public/app.css", import.meta.url), "utf8");
  assert.match(css, /@media\s*\(max-width:\s*1080px\)\s*\{\s*\.panel\.is-design\s*\{\s*width:\s*min\(780px,\s*100vw\);\s*\}\s*\}/,
    "expected .panel.is-design width min(780px, 100vw) at max-width 1080px");
});
