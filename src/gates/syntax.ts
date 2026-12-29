// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join } from "../fsx.ts";
import type { Diagnostic, Gate } from "./gate.ts";
import type { GateResult, Runner } from "./runner.ts";

// Whether the plain JavaScript and JSON files a task changed can be read at all. A benchmark run wrote types into a page's
// .js file: every check of the project passed, since none of them opens the page's scripts, and the page was dead.

/** The name of this check. A project's own check of that name takes its place. */
export const SYNTAX = "syntax";
const SCRIPT = /\.[cm]?js$/i;
const DATA = /\.json$/i;
/** Marks of another language in a .js file, which the project's own tools turn into JavaScript. */
const NOT_PLAIN = /@flow\b|^\s*@[A-Za-z_$]/m;
/** A tag where a value should be: JSX, which many projects write in .js files. */
const TAG = /Unexpected token '<'/;
const COMMENT = /^\s*(?:\/\/|\/\*)|,\s*[}\]]/m;
const CHECK: Gate = { name: SYNTAX, argv: [], scope: "touched", parser: null, blocking: true, costRank: 0, phase: "task", timeoutSec: 30, suiteArgv: null };

export interface SyntaxOptions {
  root: string;
  /** changed files that exist, relative to root */
  files: readonly string[];
  /** @returns a file as it was before the task, or null for a new one */
  before: (rel: string) => Promise<string | null>;
  runner: Runner;
  /** an own folder for copies; it is removed again */
  scratch: string;
}

/**
 * Only what is certain counts: a file is reported when it cannot be read as a module nor as a script, is not written in
 * another language, and could be read before the task.
 * @returns the failed check, or null when nothing is wrong
 */
export async function checkSyntax({ root, files, before, runner, scratch }: SyntaxOptions): Promise<GateResult | null> {
  const diagnostics: Diagnostic[] = [];
  try {
    for (const rel of files) {
      const read = SCRIPT.test(rel) ? (text: string) => script(text, runner, scratch) : DATA.test(rel) ? data : null;
      if (read === null) continue;
      const wrong = await read(fs.readFileSync(join(root, rel), "utf8"));
      if (wrong === null) continue;
      const old = await before(rel);
      if (old !== null && (await read(old)) !== null) continue;
      diagnostics.push({ file: rel, line: wrong.line, col: null, code: SYNTAX, severity: "error", message: wrong.message });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return diagnostics.length === 0 ? null : { gate: SYNTAX, status: "failed", exitCode: 1, diagnostics, reason: null, ms: 0, argv: [] };
}

interface Wrong { line: number | null; message: string }

function data(text: string): Promise<Wrong | null> {
  try {
    JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    // Settings files of some tools may hold comments and a last comma.
    if (!COMMENT.test(text)) return Promise.resolve({ line: null, message: `this file is not valid JSON: ${(error as Error).message}` });
  }
  return Promise.resolve(null);
}

// Read as a module first, then as a script: the name and the package.json do not always say which one a file is.
async function script(text: string, runner: Runner, scratch: string): Promise<Wrong | null> {
  if (NOT_PLAIN.test(text)) return null;
  const found: Wrong[] = [];
  for (const ending of ["mjs", "cjs"]) {
    const copy = join(scratch, `copy.${ending}`);
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(copy, text);
    const { result, output } = await runner.asNode().runWithOutput({ ...CHECK, argv: [process.execPath, "--check", copy] });
    const said = /^\w*Error: .+$/m.exec(output)?.[0];
    if (result.status !== "failed" || said === undefined || TAG.test(said)) return null;
    found.push({ line: Number(/copy\.[cm]js:(\d+)/.exec(output)?.[1]) || null, message: `this file is not valid JavaScript: ${said}` });
  }
  return (/^\s*(?:import|export)\b/m.test(text) ? found[0] : found[1]) ?? null;
}
