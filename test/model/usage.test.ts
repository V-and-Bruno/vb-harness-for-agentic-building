// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a module of the page, in plain JavaScript
import { sizeOf, timeOf } from "../../src/ui/public/js/reuse.js";
import { cachedOf, reportedUse, sumUse, tokensOf, withTime } from "../../src/model/usage.ts";

test("reused tokens are found wherever a server writes them, else 0", () => {
  for (const json of [{ usage: { prompt_tokens_details: { cached_tokens: 7 } } }, { usage: { cached_tokens: 7 } }, { usage: { cache_read_input_tokens: 7 } }, { timings: { cache_n: 7 } },
    { usage: { prompt_tokens_details: { cached_tokens: 0 } }, timings: { cache_n: 7 } }]) assert.equal(cachedOf(json), 7, JSON.stringify(json));
  for (const json of [null, "x", {}, { usage: null }, { usage: { prompt_tokens_details: null } }, { usage: { cached_tokens: "7" } }, { usage: { cached_tokens: -7 } }, { timings: { cache_n: 1.5 } }]) assert.equal(cachedOf(json), 0, JSON.stringify(json));
});

test("counts are the server's own: none without a prompt count, and never more reused than read", () => {
  assert.equal(reportedUse({ usage: { completion_tokens: 5 } }), null);
  assert.deepEqual(reportedUse({ usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 99 } }), { in: 10, out: 5, cached: 10 });
  assert.deepEqual(reportedUse({ timings: { cache_n: 90, prompt_n: 10, predicted_n: 5 } }), { in: 100, out: 5, cached: 90 });
});

test("sums skip replies that were not counted, and a log line names reuse only when there was some", () => {
  assert.equal(sumUse([undefined, null]), null);
  assert.deepEqual(sumUse([{ in: 10, out: 1, cached: 0 }, undefined, { in: 20, out: 2, cached: 15 }]), { in: 30, out: 3, cached: 15 });
  assert.deepEqual([tokensOf({ in: 1, out: 2, cached: 0 }), tokensOf({ in: 9, out: 2, cached: 3 })], [{ in: 1, out: 2 }, { in: 9, out: 2, cached: 3 }]);
});

test("the time saved comes from the measured reading speed, and is left out when that is not known", () => {
  const use = { in: 1000, out: 5, cached: 900 };
  assert.deepEqual(withTime(use, 300), { ...use, savedMs: 3000 });
  assert.deepEqual([withTime(use, null), withTime(use, 0), withTime({ ...use, cached: 0 }, 300)], [use, use, { ...use, cached: 0 }]);
  assert.deepEqual(sumUse([withTime(use, 300), use]), { in: 2000, out: 10, cached: 1800, savedMs: 3000 });
  assert.equal(tokensOf(withTime(use, 300)).savedMs, 3000);
});

test("savings are said in sizes and times people know", () => {
  assert.deepEqual([1, 972, 1400, 28_650].map((n) => sizeOf(n)), ["1 word", "730 words", "2 pages", "43 pages"]);
  assert.deepEqual([undefined, 0, 999, 1000, 47_750, 180_000, 7_200_000].map((ms) => timeOf(ms)), [null, null, null, "1 second", "48 seconds", "3 minutes", "2 hours"]);
});
