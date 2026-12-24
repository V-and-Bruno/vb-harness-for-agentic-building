// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { gateEnv } from "../../src/gates/env.ts";

test("an Android phone's own folders reach a gate there, and nowhere else", () => {
  const parent = { PATH: "/bin", PREFIX: "/data/data/com.termux/files/usr", LD_PRELOAD: "/lib/exec.so", TERMUX_API_TOKEN: "do-not-leak", OTHER: "x" };
  assert.deepEqual(gateEnv(parent, [], "android"), { PATH: "/bin", PREFIX: parent.PREFIX, LD_PRELOAD: parent.LD_PRELOAD, CI: "1", npm_config_yes: "false" });
  assert.deepEqual(gateEnv(parent, [], "linux"), { PATH: "/bin", CI: "1", npm_config_yes: "false" });
});
