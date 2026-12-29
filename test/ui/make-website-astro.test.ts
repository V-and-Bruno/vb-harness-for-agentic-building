// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import { ROOT } from "../support/helpers.ts";

test("makeWebsite includes Astro alongside VB Scoot options", () => {
  const src = fs.readFileSync(join(ROOT, "src", "ui", "public", "js", "projects.js"), "utf8");
  const start = src.indexOf("export function makeWebsite");
  assert.ok(start >= 0, "makeWebsite should exist");
  const body = src.slice(start, start + 500);
  assert.match(body, /"scoot"/, "makeWebsite should include scoot");
  assert.match(body, /"scoot-web"/, "makeWebsite should include scoot-web");
  assert.match(body, /"astro"/, "makeWebsite should include astro");
  assert.doesNotMatch(body, /TEMPLATES\.slice\(\s*0\s*,\s*2\s*\)/, "makeWebsite must not exclude Astro with slice(0, 2)");
});
