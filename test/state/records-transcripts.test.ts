// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import { Records } from "../../src/state/records.ts";
import { withDir } from "../support/helpers.ts";

test("writeTranscript is a no-op when disabled and recursively redacts tokens when enabled", () => withDir((tmp) => {
  const secret = ["sk", "ant", "api03", "1234567890abcdefghijklmnop"].join("-");
  const off = new Records(join(tmp, "off", "records"));
  assert.equal(off.transcriptsEnabled, false);
  off.writeTranscript({ messages: [{ role: "user", content: secret }], reply: secret });
  assert.equal(fs.existsSync(join(tmp, "off", "transcripts.jsonl")), false);

  const on = new Records(join(tmp, "on", "records"), { transcripts: true });
  assert.equal(on.transcriptsEnabled, true);
  on.writeTranscript({
    messages: [{ role: "user", content: `key=${secret}` }],
    tools: [{ description: `uses ${secret}` }],
    tool_calls: [{ function: { arguments: `{\"k\":\"${secret}\"}` } }],
    reply: `reply ${secret}`,
  });
  const raw = fs.readFileSync(join(tmp, "on", "transcripts.jsonl"), "utf8");
  assert.ok(!raw.includes(secret), "secret must not appear anywhere in transcripts.jsonl");
  assert.ok(raw.includes("[REDACTED]"), "expected redacted marker in transcripts.jsonl");
}));
