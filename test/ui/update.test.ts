// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../../src/fsx.ts";
import { updateView } from "../../src/ui/update.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";
import { withUi } from "../support/ui.ts";

const REPO = "https://github.com/V-and-Bruno/vb-harness-for-agentic-building";

test("a newer release gives its own download and page, and says whether this is a Git copy", () => withDir(async (tmp) => {
  assert.deepEqual(updateView({ tag_name: "v1.2.10" }, "1.2.9", tmp), {
    current: "1.2.9", latest: "1.2.10", available: true, url: `${REPO}/releases/tag/v1.2.10`, download: `${REPO}/archive/refs/tags/v1.2.10.zip`, folder: tmp, git: false,
  });
  fs.mkdirSync(join(tmp, ".git"));
  assert.equal(updateView({ tag_name: "1.3.0" }, "1.2.9", tmp)["git"], true);
  for (const same of ["v1.2.9", "v1.2.8", "0.9.99"]) assert.equal(updateView({ tag_name: same }, "1.2.9", tmp)["available"], false, same);
}));

test("an answer that names no plain version offers nothing", () => {
  for (const odd of [null, {}, "v9.0.0", { tag_name: 9 }, { tag_name: "v9.0.0/../../evil" }, { tag_name: "latest" }, { tag_name: "v9.0.0-rc.1" }]) {
    assert.deepEqual(updateView(odd, "1.0.0", "/x"), { current: "1.0.0", latest: null, available: false, url: `${REPO}/releases/latest` });
  }
});

test("the app cannot be told to update itself", () => withDir((tmp) => withUi(tmp, {}, async ({ post }) => {
  assert.ok([404, 405].includes((await post("/api/update")).status));
})));
