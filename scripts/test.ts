// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Runs the tests: all of them, or the files whose path contains one of the arguments (`npm test config state/`).
// --skip=text leaves out the files whose path contains it, --workers=N sets how many files run at once.

import * as fs from "node:fs";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import * as exec from "../src/exec.ts";
import { slash, walk } from "../src/fsx.ts";

const root = slash(fileURLToPath(new URL("..", import.meta.url)));
const wanted = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const flag = (name: string): string | null => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const skip = flag("skip")?.split(",") ?? [];
const files = walk(`${root}test`).filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`)
  .filter((f) => wanted.length === 0 || wanted.some((w) => f.includes(w)))
  .filter((f) => !skip.some((w) => f.includes(w)))
  // Long files first, so that none is left running alone at the end.
  .sort((a, b) => fs.statSync(root + b).size - fs.statSync(root + a).size);
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
// Most tests wait for programs they start (git, checks), so more at once than this only makes them wait for each other.
const workers = Number(flag("workers")) || Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
// Node keeps compiled files between the many processes the tests start.
env["NODE_COMPILE_CACHE"] ??= `${slash(os.tmpdir())}/vb-harness-compile-cache`;
/** Keeps a failure's message and its first two places in this repository. */
function short(output: string): string {
  let shown = 0;
  return output.split("\n").filter((l) => {
    if (!/^\s+at /.test(l)) {
      shown = 0;
      return true;
    }
    return l.includes("file:///") && (shown += 1) <= 2;
  }).map((l) => l.replace(/file:\/\/\/\S*?\/(?=(?:src|test|scripts)\/)/, "")).join("\n");
}

const r = await exec.run([process.execPath, "--test", "--test-reporter=dot", `--test-concurrency=${workers}`, "--test-timeout=240000", ...files],
  { cwd: root, env, maxOutput: 8_000_000 });
if (r.success) {
  console.log(`tests: OK (${files.length} files, ${(r.ms / 1000).toFixed(1)} s)`);
} else {
  console.log(files.length === 0 ? "tests: no file matches" : short(r.stdout + r.stderr));
  process.exitCode = 1;
}
