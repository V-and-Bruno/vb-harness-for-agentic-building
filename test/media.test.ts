// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../src/fsx.ts";
import { ROOT } from "./support/helpers.ts";

test("pictures and videos stay small: they are part of every download", () => {
  const dir = join(ROOT, "docs/media");
  const heavy = fs.readdirSync(dir).filter((f) => fs.statSync(join(dir, f)).size > 8_000_000);
  assert.deepEqual(heavy, []);
});
