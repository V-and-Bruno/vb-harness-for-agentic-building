// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError } from "../errors.ts";
import { basename, dirname, isFile, join, walk } from "../fsx.ts";
import { type Comparison, type Results, compareGate, isOkComparison } from "../gates/baseline.ts";
import type { Gate, Stack } from "../gates/gate.ts";
import type { Runner } from "../gates/runner.ts";
import { isObject } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import { skipReason } from "../repo/filters.ts";
import { isProtected, resolveInWorktree } from "../repo/paths.ts";
import { EDIT_SET_SCHEMA, type EditSet, applyEdits, parseEditSet } from "../task/edits.ts";
import { linesOf } from "../text.ts";
import { fence } from "../untrusted.ts";
import { type Claim, type ReviewContext, emit, replyFailure } from "./context.ts";
import { subjectOf } from "./verifier.ts";

/** confirmed: the test fails, so the claim holds. Anything else is a question for the report, with why (I8). */
export type Confirmation =
  | { claim: Claim; status: "confirmed"; detail: string; test: { path: string; content: string } }
  | { claim: Claim; status: "question"; reason: "confirm.test_not_writable" | "confirm.test_passes"; detail: string };

const TEST_NAME = /(?:\.(?:test|spec)\.[cm]?[a-z]+|_spec\.rb|_test\.(?:rb|py|go|rs)|(?:^|\/)test_[^/]+\.py)$/;
const MAX_CODE_LINES = 400;
const MAX_EXAMPLE_CHARS = 3000;
/** A test that cannot load or compile says nothing about the claim. */
const LOAD_ERROR = new RegExp(["\\b(?:SyntaxError", "ReferenceError", "Cannot find module", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "LoadError", "ModuleNotFoundError", "ImportError", "NameError",
  "Failed to resolve import", "Failed to load url", "No test suite found", "compilation failed", "cannot find package)\\b"].join("|"), "i");
/** Built-in fallback tests count as proof only when an assertion fails (never a stray crash like TypeError/ENOENT). */
const ASSERTION_ERROR = /\bAssertionError\b|ERR_ASSERTION/;
const USES_NODE_TEST = /\bfrom\s+["']node:test["']|\brequire\(\s*["']node:test["']\s*\)/;

/** The kinds of test file a gate runs: by its parser, else by the programs in its command. suffix names a new one. */
const JS = { file: /\.(?:test|spec)\.[cm]?[jt]sx?$/, suffix: ".test.ts" };
const NODE_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]s$/i;
const NODE_TARGET_FILE = /\.(?:[cm]?[jt]s|html?|css|json)$/i;
const HAS_EXTENSION = /(?:^|\/)[^/]+\.[A-Za-z0-9]+$/;
const NODE_FRAMEWORK = /\b(?:node|javascript|typescript|html|web|static)\b/i;
const NODE_FALLBACK_HINT = 'Use Node\'s built-in test runner: import test from "node:test"; import assert from "node:assert/strict";';
/** Maximum built-in fallback confirmations allowed in one review. */
export const MAX_FALLBACK_CONFIRMS = 3;
/** Shared built-in Node test gate for confirmer, repair tasks, and integration when a stack has no test gate. */
export const NODE_FALLBACK_GATE: Gate = {
  name: "harness-node-test",
  argv: [process.execPath, "--test", "{tests}"],
  scope: "tests",
  phase: "task",
  blocking: false,
  parser: null,
  costRank: 99,
  timeoutSec: 30,
  suiteArgv: null,
};

/** @returns whether a path is a JavaScript/TypeScript test file runnable by Node's built-in test runner */
export function isNodeTestFile(path: string): boolean {
  return NODE_TEST_FILE.test(path);
}

/** @returns the cheapest configured per-task test gate that did not skip at baseline */
export function runnableTestGate(stack: Stack, baseline: Results): Gate | undefined {
  return [...stack.gates.values()]
    .filter((g) => g.scope === "tests" && g.phase === "task" && baseline.get(g.name)?.status !== "skipped")
    .sort((a, b) => a.costRank - b.costRank)[0];
}

/** Remove a harness-created temporary test file and its parent directory if that leaves it empty. */
export function removeTempTest(root: string, rel: string, createdParentDir?: boolean): void {
  const full = join(root, rel);
  fs.rmSync(full, { force: true });
  if (createdParentDir === false) return;
  try {
    fs.rmdirSync(dirname(full));
  } catch {
    // Leave the directory when anything else is inside it.
  }
}
const RUBY = { file: /\.rb$/, suffix: "_test.rb" };
const PYTHON = { file: /\.py$/, suffix: "_test.py" };
const GO = { file: /_test\.go$/, suffix: "_test.go" };
const RUST = { file: /\.rs$/, suffix: ".test.ts" };
const BY_PARSER: Record<string, typeof JS> = { minitest: RUBY, rspec: { file: /_spec\.rb$/, suffix: "_spec.rb" }, pytest: PYTHON, go_test: GO, cargo: RUST, vitest: JS, jest: JS, playwright: JS };
const BY_PROGRAM: [RegExp, typeof JS][] = [
  [/\b(?:ruby|rspec|minitest|rake)\b/i, RUBY], [/\b(?:pytest|python3?|unittest)\b/i, PYTHON], [/\bgo\b/i, GO], [/\bcargo\b/i, RUST],
  [/\b(?:vitest|jest|playwright|node|npm|pnpm|yarn|bun)\b/i, JS],
];

function languageOf(gate: Gate): typeof JS | null {
  const parser = gate.parser ?? "";
  return (Object.hasOwn(BY_PARSER, parser) ? BY_PARSER[parser] : BY_PROGRAM.find(([re]) => re.test(gate.argv.join(" ")))?.[1]) ?? null;
}

export interface ConfirmerOptions {
  ctx: ReviewContext;
  stack: Stack;
  runner: Runner;
  baseline: Results;
  /** used in the test file's name, e.g. the task id */
  name: string;
}

/**
 * Confirm by test (DESIGN.md 8.4): the fixer writes a test that should fail if the claim is true, and the harness runs it
 * with the stack's test gate. The test is removed afterwards; a confirmed claim carries it to its follow-up fix task.
 */
export class Confirmer {
  readonly #o: ConfirmerOptions;
  readonly #name: string;
  #fallbackUsed = 0;

  constructor(options: ConfirmerOptions) {
    this.#o = options;
    this.#name = options.name.replace(/[^A-Za-z0-9-]/g, "-");
  }

  async confirm(claim: Claim): Promise<Confirmation> {
    const { ctx, stack } = this.#o;
    const configured = this.#testGate();
    const gate = configured ?? this.#fallbackGate(claim);
    if (gate === undefined) return this.#question(claim, "confirm.no_gate: the stack has no runnable test gate");
    const fallback = configured === undefined;
    if (fallback && this.#fallbackUsed >= MAX_FALLBACK_CONFIRMS) {
      return this.#question(claim, `confirm.fallback_limit: reached the limit of ${MAX_FALLBACK_CONFIRMS} built-in checks for this review`);
    }
    if (fallback) this.#fallbackUsed += 1;
    const example = this.#example(gate, fallback);
    const path = this.#testPath(claim, example?.path ?? null, gate, fallback);
    const fullPath = join(ctx.root, path);
    const dirExisted = fs.existsSync(dirname(fullPath));
    emit(ctx, "review.confirm_test", "stage_started", { subject: subjectOf(claim), detail: path });
    let written = false;
    try {
      const reply = await this.#ask(claim, path, example, fallback);
      if (reply === null) return this.#question(claim, "confirm.no_test: the fixer wrote no test");
      const applied = applyEdits({ root: ctx.root, edits: reply.tests, modify: [], create: [path], protectedPaths: stack.protectedPaths });
      if (applied.rejections.length > 0) return this.#question(claim, `confirm.apply_rejected: ${applied.rejections.map((r) => r.message).join("; ")}`);
      written = true;
      const content = fs.readFileSync(fullPath, "utf8");
      const runner = fallback ? this.#o.runner.asNode() : this.#o.runner;
      return this.#judge(claim, path, content, compareGate(await runner.run(gate, { tests: [path] }), this.#o.baseline.get(gate.name)), fallback);
    } catch (error) {
      return this.#question(claim, `confirm.error: ${error instanceof PathError ? error.message : replyFailure(error).message}`);
    } finally {
      if (written) removeTempTest(ctx.root, path, !dirExisted);
      else if (fallback && !dirExisted) {
        try {
          fs.rmdirSync(dirname(fullPath));
        } catch {
          // Leave the folder when anything else is inside it.
        }
      }
    }
  }

  #judge(claim: Claim, path: string, content: string, result: Comparison, fallback: boolean): Confirmation {
    const { status, reason, diagnostics } = result.current;
    const all = [...result.newDiagnostics, ...diagnostics];
    const first = (all[0]?.message.split("\n", 1)[0] ?? "").trim().slice(0, 200);
    if (status === "skipped" || status === "timeout") return this.#question(claim, `confirm.test_${status}: ${reason ?? status}${first === "" ? "" : ` (${first})`}`);
    if (isOkComparison(result)) return this.#question(claim, "confirm.test_passes: the test passes, so the claim is not shown", "confirm.test_passes");
    if (all.some((d) => LOAD_ERROR.test(d.message))) return this.#question(claim, `confirm.test_load_error: the test failed to load or compile: ${first}`);
    if (fallback && !all.some((d) => ASSERTION_ERROR.test(d.message))) {
      return this.#question(claim, `confirm.test_non_assertion: the built-in check did not fail with an AssertionError${first === "" ? "" : `: ${first}`}`);
    }
    const detail = `${path} fails${first === "" ? "" : `: ${first}`}`;
    emit(this.#o.ctx, "review.confirm_test", "accepted", { subject: subjectOf(claim), detail });
    return { claim, status: "confirmed", detail, test: { path, content } };
  }

  #question(claim: Claim, detail: string, reason: "confirm.test_not_writable" | "confirm.test_passes" = "confirm.test_not_writable"): Confirmation {
    emit(this.#o.ctx, "review.confirm_test", "question", { subject: subjectOf(claim), reason, detail });
    return { claim, status: "question", reason, detail: detail.slice(0, 300) };
  }

  // The cheapest check that can run one test.
  #testGate(): Gate | undefined {
    return runnableTestGate(this.#o.stack, this.#o.baseline);
  }

  // Built-in Node test fallback when a Node/JS/TS/web project has no configured per-task test gate.
  #fallbackGate(claim: Claim): Gate | undefined {
    const { ctx, stack } = this.#o;
    const file = claim.finding.file;
    if (NODE_TARGET_FILE.test(file)) return NODE_FALLBACK_GATE;
    // Never run node --test on a claim targeting another language's file (e.g. .py or .go) even if package.json exists.
    if (HAS_EXTENSION.test(file)) return undefined;
    return isFile(join(ctx.root, "package.json")) || NODE_FRAMEWORK.test(String(stack.framework["name"] ?? ""))
      ? NODE_FALLBACK_GATE
      : undefined;
  }

  // @returns null when the fixer says no test can be written
  async #ask(claim: Claim, path: string, example: { text: string } | null, fallback: boolean): Promise<EditSet | null> {
    const { ctx } = this.#o;
    const f = claim.finding;
    const about = [`file: ${f.file}`, `line: ${f.line}`, `problem: ${f.problem}`, `trigger: ${claim.verdict?.trigger ?? ""}`].join("\n");
    const system = renderPrompt("confirm_system", { path });
    const notes = fallback ? [...ctx.notes, NODE_FALLBACK_HINT] : ctx.notes;
    const user = renderPrompt("confirm_user", { claim: fence(about), code: fence(this.#code(f.file, f.line)), path, example: example === null ? "" : fence(example.text), notes });
    const parser = (raw: unknown): EditSet | null => {
      if (!isObject(raw)) throw new ParseError("the reply is not a JSON object");
      const set = parseEditSet({ edits: [], ...raw }, true);
      if (set.edits.length + set.tests.length === 0) return null;
      if (set.edits.length > 0 || set.tests.length !== 1 || set.tests[0]?.path !== path) throw new ParseError(`write exactly one test, at ${path}, and change nothing else`);
      return set;
    };
    return (await ctx.client.complete("fixer", { system, user }, { label: `${ctx.label}.confirm.${claim.id}`, schema: EDIT_SET_SCHEMA, parser })).value;
  }

  // The claim's file, numbered; a long one is centred on the line.
  #code(file: string, line: number): string {
    try {
      const lines = linesOf(fs.readFileSync(resolveInWorktree(this.#o.ctx.root, file, this.#o.stack.protectedPaths), "utf8"));
      const start = Math.max(Math.min(line - 1 - MAX_CODE_LINES / 2, lines.length - MAX_CODE_LINES), 0);
      return [`${file}:`, ...lines.slice(start, start + MAX_CODE_LINES).map((l, i) => `${String(start + i + 1).padStart(5)}  ${l}`)].join("\n");
    } catch {
      return `${file}: (not readable)`;
    }
  }

  // The start of one of the project's tests, of a kind this gate runs when there is one.
  // When using the built-in fallback, never pick a test written for a missing runner (it would mislead the model).
  #example(gate: Gate, fallback: boolean): { path: string; text: string } | null {
    const { ctx, stack } = this.#o;
    const tests = walk(ctx.root, (folder) => skipReason(`${folder}/`) !== null).filter((p) => TEST_NAME.test(p) && !isProtected(p, stack.protectedPaths)).sort();
    const path = fallback
      ? tests.find((p) => isNodeTestFile(p) && USES_NODE_TEST.test(fs.readFileSync(join(ctx.root, p), "utf8").slice(0, MAX_EXAMPLE_CHARS)))
      : (tests.find((p) => languageOf(gate)?.file.test(p)) ?? tests[0]);
    return path === undefined ? null : { path, text: fs.readFileSync(join(ctx.root, path), "utf8").slice(0, MAX_EXAMPLE_CHARS) };
  }

  // A new test file next to the project's tests, named the way they are.
  #testPath(claim: Claim, example: string | null, gate: Gate, fallback: boolean): string {
    const name = `harness-confirm-${this.#name}-${claim.id}`;
    const snake = name.replaceAll("-", "_");
    if (fallback && example === null) return `tests/${name}${/\.[cm]?ts$/i.test(claim.finding.file) ? ".test.ts" : ".test.mjs"}`;
    const suffix = example === null ? languageOf(gate)?.suffix ?? JS.suffix : TEST_NAME.exec(example)?.[0] ?? JS.suffix;
    const file = example !== null && /^test_.+\.py$/.test(basename(example)) ? `test_${snake}.py` : `${suffix.startsWith("_") ? snake : name}${suffix}`;
    return example === null ? `tests/${file}` : dirname(example) === "." ? file : `${dirname(example)}/${file}`;
  }
}
