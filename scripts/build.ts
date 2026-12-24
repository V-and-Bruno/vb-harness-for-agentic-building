// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Compiles src/ to dist/ for the npm package: Node runs TypeScript itself, but not inside node_modules. The repository
// needs no build; `npm pack` and `npm publish` run this.

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as exec from "../src/exec.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
fs.rmSync(`${root}dist`, { recursive: true, force: true });
const r = await exec.run([process.execPath, "node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { cwd: root, env, timeoutSec: 300 });
if (r.success) {
  fs.cpSync(`${root}src/ui/public`, `${root}dist/ui/public`, { recursive: true });
  console.log("build: dist/ is ready");
} else {
  console.log(r.stdout + r.stderr);
  process.exitCode = 1;
}
