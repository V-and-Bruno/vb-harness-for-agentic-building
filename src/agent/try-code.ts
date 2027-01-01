// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// An agent's way to see its code run. Three field builds had finished work and no way to try it; a fourth read a wrong
// sum as right four times, where one example would have shown it. The code runs in the harness's own Node behind Node's
// permission lock: it reads the project's open files and nothing else, writes nothing and starts nothing.

import * as fs from "node:fs";
import { isDir, join, realpath } from "../fsx.ts";
import type { Runner } from "../gates/runner.ts";
import { SECRETS, isProtected } from "../repo/paths.ts";

export const TRY_CODE_CHARS = 20_000;
const TIMEOUT_SEC = 20;
/** Characters of paths in one command line; Windows allows 32 767 in all. */
const MAX_GRANTS = 20_000;
/** Written by package managers and builds: read as a whole, and not searched for protected files. */
const PACKAGES = "node_modules";

/**
 * The paths the code may read, each as a file or as a folder with a star. A folder is open as a whole only when nothing
 * in it is protected, and no link in it leads elsewhere, as the lock follows links.
 * Files that usually hold secrets stay closed whatever the stack protects.
 * @returns null when there are too many to name
 */
export function readable(root: string, protectedPaths: readonly string[]): string[] | null {
  const real = realpath(root);
  const isClosed = (rel: string): boolean => isProtected(rel, protectedPaths) || isProtected(rel.toLowerCase(), SECRETS);
  const visit = (dir: string, rel: string): { open: boolean; grants: string[] } => {
    let open = true;
    const grants: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.name === PACKAGES && isDir(full)) grants.push(join(full, "*"), ...(realpath(full) === full ? [] : [join(realpath(full), "*")]));
      else if (entry.name === ".git" || isClosed(child) || entry.isSymbolicLink()) open = false;
      else if (entry.isDirectory()) {
        const inside = visit(full, child);
        if (!inside.open) open = false;
        grants.push(...(inside.open ? [join(full, "*")] : inside.grants));
      } else if (entry.isFile()) grants.push(full);
    }
    return { open, grants };
  };
  const { grants } = visit(real, "");
  return grants.join("").length > MAX_GRANTS ? null : grants;
}

/** @returns "try_code: passed" or what went wrong, and below it what the code printed */
export async function tryCode(runner: Runner, root: string, code: string, protectedPaths: readonly string[]): Promise<string> {
  const grants = readable(root, protectedPaths);
  if (grants === null) return "try_code: skipped (too many files to open one by one; read your change instead)";
  const r = await runner.runLocked(realpath(root), code, grants, TIMEOUT_SEC);
  const how = r.timedOut ? `timeout (stopped after ${TIMEOUT_SEC} seconds)` : r.passed ? "passed" : "failed";
  return `try_code: ${how}\n${r.output === "" ? "(it printed nothing: use console.log to see values)" : r.output}`;
}
