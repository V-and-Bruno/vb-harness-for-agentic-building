// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../src/fsx.ts";
import { VERSION } from "../src/version.ts";
import * as scan from "./support/guard-scan.ts";
import { ROOT } from "./support/helpers.ts";

// The desktop app (desktop/): a window around the same page and server. Electron stays in that folder, away from the
// harness, which has no npm dependency (I14).

const read = (file: string): string => fs.readFileSync(join(ROOT, "desktop", file), "utf8");
const FILES = ["main.mjs", "server.mjs"];
interface Build { files: string[]; extraResources: { from: string; to: string }[] }
const pkg = JSON.parse(read("package.json")) as Record<string, unknown> & { build: Build };

test("the desktop app has the harness's version, and only Electron as a tool to run it", () => {
  assert.equal(pkg["version"], VERSION);
  assert.equal(pkg["dependencies"], undefined);
  assert.deepEqual(Object.keys(pkg["devDependencies"] as object), ["electron"]);
  assert.match((pkg["devDependencies"] as Record<string, string>)["electron"] ?? "", /^\d+\.\d+\.\d+$/, "one exact version");
});

test("its files import only Electron, Node's modules and the harness, and start no program themselves", () => {
  for (const file of FILES) {
    const text = read(file);
    assert.match(text, /SPDX-License-Identifier: LicenseRef-MITNC-1\.0\n\/\/ Copyright 2026 V and Bruno LLC/, file);
    assert.deepEqual(scan.importHits(text, `desktop/${file}`).filter((h) => h.rule !== "import electron not allowed"), [], file);
    assert.deepEqual(scan.shellHits(text, `desktop/${file}`), [], file);
  }
});

test("the page is sandboxed as in a browser, and other addresses open in the user's browser", () => {
  const main = read("main.mjs");
  assert.match(main, /sandbox: true, contextIsolation: true, nodeIntegration: false/);
  assert.doesNotMatch(main, /preload|webSecurity|executeJavaScript|ipcMain/);
  assert.match(main, /setWindowOpenHandler/);
  assert.match(main, /will-navigate/);
  assert.match(main, /setPermissionRequestHandler/);
});

test("everything the packaged app takes along exists, at the same distance from server.mjs as in the repository", () => {
  for (const file of pkg.build.files) assert.ok(fs.existsSync(join(ROOT, "desktop", file)), file);
  for (const { from } of pkg.build.extraResources) assert.ok(fs.existsSync(join(ROOT, "desktop", from)), from);
  assert.deepEqual(pkg.build.extraResources.filter((r) => r.to === "src" || r.to === "prompts").map((r) => r.from), ["../src", "../prompts"]);
  assert.match(read("server.mjs"), /from "\.\.\/src\/cli\/ui-command\.ts"/);
});

test("run from its source folder, the taskbar and the Dock show the VBH icon, not the one of Electron", () => {
  const main = read("main.mjs");
  assert.match(main, /setAppDetails\(\{.*icon\.ico.*relaunchCommand.*relaunchDisplayName/);
  assert.match(main, /dock\?\.setIcon/);
  assert.deepEqual([...fs.readFileSync(join(ROOT, "desktop", "icon.ico")).subarray(0, 4)], [0, 0, 1, 0]);
});
