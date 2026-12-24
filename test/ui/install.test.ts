// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { PUBLIC_DIR } from "../../src/ui/server.ts";

const file = (name: string): Buffer => fs.readFileSync(`${PUBLIC_DIR}${name}`);

test("the app can be put on a phone's home screen: every icon exists in the size it claims", () => {
  const manifest = JSON.parse(file("app.webmanifest").toString("utf8")) as { display: string; start_url: string; icons: { src: string; sizes: string }[] };
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.deepEqual([...new Set(manifest.icons.map((i) => i.sizes))], ["192x192", "512x512"], "the two sizes phones ask for");
  for (const { src, sizes } of manifest.icons) {
    const png = file(src.slice(1));
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes, src);
  }
  for (const page of ["index.html", "pair.html"]) assert.match(file(page).toString("utf8"), /rel="manifest" href="\/app\.webmanifest"/, page);
});
