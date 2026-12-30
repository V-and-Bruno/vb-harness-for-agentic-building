// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The check before every commit: types (also of the page's scripts), the guardrails, then all tests. Prints three lines when all is
// well; they go into the pull request.

import { fileURLToPath } from "node:url";
import * as exec from "../src/exec.ts";
import { slash, walk } from "../src/fsx.ts";

const root = slash(fileURLToPath(new URL("..", import.meta.url)));
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const node = (...args: string[]): Promise<exec.ExecResult> => exec.run([process.execPath, ...args], { cwd: root, env, timeoutSec: 900, maxOutput: 8_000_000 });
const page = walk(`${root}src/ui/public`).filter((f) => f.endsWith(".js")).map((f) => `src/ui/public/${f}`);

function report(name: string, results: readonly exec.ExecResult[], detail: string): void {
  const bad = results.filter((r) => !r.success);
  console.log(`${`${name}:`.padEnd(11)} ${bad.length === 0 ? `OK (${detail})` : `FAILED\n${bad.map((r) => `${r.stdout}${r.stderr}`).join("\n")}`}`);
  if (bad.length > 0) process.exitCode = 1;
}

// Types and guardrails take seconds; the tests start with them, and each result is printed in this order.
const types = Promise.all([node("node_modules/typescript/bin/tsc", "--noEmit"), node("node_modules/typescript/bin/tsc", "-p", "tsconfig.page.json"), ...page.map((f) => node("--check", f))]);
const guardrails = node("scripts/test.ts", "guardrails");
const tests = types.then(() => node("scripts/test.ts", "--skip=guardrails"));
report("types", await types, `${page.length} page scripts`);
report("guardrails", [await guardrails], "I1-I15");
const all = await tests;
report("tests", [all], /\((.*)\)/.exec(all.stdout)?.[1] ?? "");
