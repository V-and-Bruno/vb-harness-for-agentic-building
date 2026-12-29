// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
// @ts-expect-error plain JavaScript of the page
import { placeFor } from "../../src/ui/public/js/tip.js";
import { parallelTest as test } from "../support/helpers.ts";

const box = (left: number, top: number, width = 40, height = 20): object => ({ left, top, width, height, right: left + width, bottom: top + height });
const [size, view] = [{ width: 200, height: 60 }, { width: 1000, height: 600 }];

test("the hover card is below its element, above at the end of the window, and beside it in the sidebar", () => {
  assert.deepEqual(placeFor(box(400, 100), size, view), { left: 320, top: 128 });
  assert.deepEqual(placeFor(box(400, 570), size, view), { left: 320, top: 502 });
  assert.deepEqual(placeFor(box(0, 100), size, view), { left: 8, top: 128 });
  assert.deepEqual(placeFor(box(980, 100), size, view), { left: 792, top: 128 });
  assert.deepEqual(placeFor(box(8, 300, 240), size, view, true), { left: 256, top: 280 });
  assert.deepEqual(placeFor(box(8, 590, 240), size, view, true), { left: 256, top: 532 });
  assert.deepEqual(placeFor(box(8, 100, 900), size, view, true), { left: 358, top: 128 }, "no room beside it");
});
