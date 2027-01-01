// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as path from "node:path";
import { CommandNotFoundError, PathError, UnsafeArgumentError } from "../errors.ts";
import * as exec from "../exec.ts";
import * as parse from "../parse.ts";
import { type Json } from "../parse.ts";
import { normalizePath } from "../repo/paths.ts";
import { sameName } from "../text.ts";
import type { Diagnostic, Gate } from "./gate.ts";
import { ANSI, parseDiagnostics } from "./parsers.ts";

const STATUSES = ["passed", "failed", "timeout", "skipped"] as const;

/** Outcome of one gate run. A skipped gate always has a reason and never counts as passed (I6). */
export interface GateResult {
  gate: string;
  status: (typeof STATUSES)[number];
  exitCode: number | null;
  diagnostics: Diagnostic[];
  reason: string | null;
  ms: number;
  argv: readonly string[];
}

/** @throws ParseError */
export function parseGateResult(raw: unknown): GateResult {
  const h = parse.object(raw, "gate result");
  const orNull = <T>(v: unknown, read: (v: unknown, at: string) => T, at: string): T | null => (v == null ? null : read(v, `gate result.${at}`));
  return {
    gate: parse.str(h["gate"], "gate result.gate"),
    status: parse.oneOf(h["status"], "gate result.status", STATUSES),
    exitCode: orNull(h["exitCode"], parse.int, "exitCode"),
    reason: orNull(h["reason"], parse.str, "reason"),
    ms: orNull(h["ms"], parse.int, "ms") ?? 0,
    argv: parse.strings(parse.field(h, "argv", []), "gate result.argv"),
    diagnostics: parse.array(parse.field(h, "diagnostics", []), "gate result.diagnostics").map((d) => parseDiagnostic(parse.object(d, "diagnostic"))),
  };
}

function parseDiagnostic(d: Json): Diagnostic {
  const text = (k: string): string | null => (d[k] == null ? null : parse.str(d[k], `diagnostic.${k}`));
  const int = (k: string): number | null => (d[k] == null ? null : parse.int(d[k], `diagnostic.${k}`));
  return { file: text("file"), line: int("line"), col: int("col"), code: text("code"), message: text("message") ?? "", severity: text("severity") ?? "error" };
}

/** Output that means the tool itself is missing, even though a launcher (npx, cmd) started. */
const MISSING_TOOL = new RegExp([
  "could not determine executable to run", "canceled due to missing packages", "npm error code E404",
  "is not recognized as an internal or external command", "command not found",
  // npx --offline --no (the default gates): a package that is not installed fails here, with no network
  "npm error code ENOTCACHED", "cache mode is 'only-if-cached'",
].join("|"));
/**
 * A tool that names a package it needs before it can run (Astro's checker asks for @astrojs/check and typescript). The
 * skip reason carries the names, so the app can offer to install them.
 */
const NEEDS_PACKAGE = /requires the following dependenc(?:y|ies) to be installed:\s*([@\w./-]+)/g;
/** The prefix of the reason of a check skipped because its tool asked for packages. */
export const NEEDS = "packages not installed: ";
/** All that locked code gets of the environment: what Node needs to start. NODE_OPTIONS could open the lock, and what the user allows for gates may be secret. */
const LOCKED_ENV = ["SystemRoot", "windir", "TEMP", "TMP", "TMPDIR", "ELECTRON_RUN_AS_NODE"];
const NO_TESTS = "the project has no tests yet";
/** Output that means the gate could not run here, though its tool is installed. None is a problem in the model's code. */
const CANNOT_RUN: readonly (readonly [string, RegExp])[] = [
  ["blocked by the system's policy", /Application Control policy has blocked|blocked by group policy|blocked by your organization/],
  ["the tool cannot check these files", /No parser could be inferred/],
  // ESLint 9+ without an eslint.config.* stops with an error on any file. An eval run counted that as a lint failure on
  // every task and sent each one back to fix a problem no code change could fix.
  ["the tool has no configuration in this project", /couldn't find an eslint\.config|No ESLint configuration found|couldn't find a configuration file/],
  // vitest and playwright exit 1 on an empty suite. Counted as a failing baseline it stopped every build of a new project.
  [NO_TESTS, /No test files found|Error: No tests found|^No tests found/m],
];

/** Characters of output an agent sees after running a gate or command: its start and its end. */
const OUTPUT_TAIL = 6000;
const OUTPUT_HEAD = 2000;
const SHORT_OUTPUT = 2000;

export interface GateFiles {
  /** touched files (relative), for {files} */
  files?: readonly string[];
  /** test files (relative), for {tests}; empty runs the whole suite */
  tests?: readonly string[];
}

/** Runs configured gates through exec (I3) with the scrubbed environment (I5). */
export class Runner {
  readonly #root: string;
  readonly #env: exec.Env;
  readonly #maxOutput: number;
  readonly #signal: AbortSignal | undefined;

  /**
   * @param env from gateEnv
   * @param maxOutput bytes per stream (maxGateOutputBytes)
   */
  constructor(root: string, env: exec.Env, maxOutput = 204_800, signal?: AbortSignal) {
    this.#root = root;
    this.#env = env;
    this.#maxOutput = maxOutput;
    this.#signal = signal;
  }

  /** @returns a runner that starts the harness's own program as Node, which it is not by itself in the desktop app */
  asNode(): Runner {
    return process.versions["electron"] === undefined ? this : new Runner(this.#root, { ...this.#env, ELECTRON_RUN_AS_NODE: "1" }, this.#maxOutput, this.#signal);
  }

  /**
   * Run a model's own code in the harness's Node, behind Node's permission lock: it reads the given paths, writes
   * nothing and starts no process. The code goes in through standard input, never on the command line (I3).
   */
  async runLocked(cwd: string, code: string, readable: readonly string[], timeoutSec: number): Promise<{ passed: boolean; timedOut: boolean; output: string }> {
    const argv = [process.execPath, "--permission", ...readable.map((p) => `--allow-fs-read=${path.normalize(p)}`), "--max-old-space-size=512", "--input-type=module", "-"];
    const env = Object.fromEntries(Object.entries(this.asNode().#env).filter(([name]) => LOCKED_ENV.some((n) => sameName(n, name))));
    const r = await this.#start(argv, { cwd, env, timeoutSec, input: code });
    return { passed: r.success, timedOut: r.timedOut, output: shorten(`${r.stdout}\n${r.stderr}`.trim()) };
  }

  async run(gate: Gate, which: GateFiles = {}): Promise<GateResult> {
    return (await this.runWithOutput(gate, which)).result;
  }

  /** @returns the result, and what an agent reads of the command's output */
  async runWithOutput(gate: Gate, { files = [], tests = [] }: GateFiles = {}): Promise<{ result: GateResult; output: string }> {
    let argv: readonly string[] | null = null;
    try {
      argv = expand(gate, files, tests);
      if (argv === null) return { result: skipped(gate, "no files to check", gate.argv), output: "" };
      const r = await this.#start(argv, { cwd: this.#root, env: this.#env, timeoutSec: gate.timeoutSec });
      const output = shorten(`${r.stdout}\n${r.stderr}`.trim());
      return { output, result: this.#judge(gate, argv, r, output, tests.length > 0) };
    } catch (error) {
      if (error instanceof CommandNotFoundError) {
        return { result: skipped(gate, `command not found: ${(argv ?? gate.argv)[0]} (${error.message}; ensure it is installed and on PATH)`, argv ?? gate.argv), output: "" };
      }
      if (error instanceof UnsafeArgumentError || error instanceof PathError) return { result: skipped(gate, error.message, argv ?? gate.argv), output: "" };
      throw error;
    }
  }

  #start(argv: readonly string[], o: exec.ExecOptions): Promise<exec.ExecResult> {
    return exec.run(argv, { maxOutput: this.#maxOutput, signal: this.#signal, ...o });
  }

  #judge(gate: Gate, argv: readonly string[], r: exec.ExecResult, shown: string, namedTests: boolean): GateResult {
    const done = (status: GateResult["status"], diagnostics: Diagnostic[], reason: string | null): GateResult =>
      ({ gate: gate.name, status, exitCode: r.exitCode, diagnostics, reason, ms: r.ms, argv: r.argv });
    if (r.timedOut) {
      const said = shown === "" ? [] : [{ file: null, line: null, col: null, code: "timeout", message: shown, severity: "error" }];
      return done("timeout", said, `timed out after ${gate.timeoutSec}s`);
    }
    if (r.success) return done("passed", [], null);
    const all = `${r.stdout}\n${r.stderr}`;
    const plain = all.replace(ANSI, "");
    const errors = r.stderr.replace(ANSI, "");
    const diagnostics = parseDiagnostics(gate.parser, all, this.#root);
    const understood = diagnostics.some((d) => d.code !== "output");
    const launcher = errors.trim() !== "" ? errors : plain.length <= SHORT_OUTPUT ? plain : "";
    const missing = understood ? undefined : MISSING_TOOL.exec(launcher)?.[0];
    if (missing !== undefined) {
      const line = launcher.split("\n").find((l) => MISSING_TOOL.test(l))?.trim().slice(0, 160) ?? "";
      const detail = line !== "" && line !== missing && /is not recognized|command not found/.test(missing) ? `${missing} (${line})` : missing;
      return skipped(gate, `tool not installed: ${detail}`, argv);
    }
    const packages = [...new Set([...plain.matchAll(NEEDS_PACKAGE)].map((m) => (m[1] ?? "").replace(/\.$/, "")))];
    if (packages.length > 0) return skipped(gate, NEEDS + packages.join(", "), argv);
    for (const [why, pattern] of understood ? [] : CANNOT_RUN) {
      if (why === NO_TESTS && namedTests) continue;
      const line = (pattern.test(errors) ? errors : plain).split("\n").find((l) => pattern.test(l));
      if (line !== undefined) return skipped(gate, `${why}: ${line.trim().slice(0, 200)}`, argv);
    }
    return done("failed", diagnostics, null);
  }
}

// {files} and {tests} become separate argv entries. null when {files} has nothing to check; an empty {tests} runs the
// whole suite.
function expand(gate: Gate, files: readonly string[], tests: readonly string[]): readonly string[] | null {
  if (gate.argv.includes("{files}") && files.length === 0) return null;
  if (tests.length === 0 && gate.suiteArgv !== null) return gate.suiteArgv;
  return gate.argv.flatMap((a) => (a === "{files}" ? files.map(safePath) : a === "{tests}" ? tests.map(safePath) : [a]));
}

// A relative path that a tool cannot mistake for an option.
function safePath(path: string): string {
  const rel = normalizePath(path);
  return rel.startsWith("-") ? `./${rel}` : rel;
}

function shorten(text: string): string {
  if (text.length <= OUTPUT_TAIL) return text;
  return `${text.slice(0, OUTPUT_HEAD)}\n… (${text.length - OUTPUT_TAIL} chars omitted) …\n${text.slice(-(OUTPUT_TAIL - OUTPUT_HEAD))}`;
}

function skipped(gate: Gate, reason: string, argv: readonly string[]): GateResult {
  return { gate: gate.name, status: "skipped", exitCode: null, diagnostics: [], reason, ms: 0, argv };
}
