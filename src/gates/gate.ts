// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as path from "node:path";
import { ParseError } from "../errors.ts";
import { absolute, join } from "../fsx.ts";
import * as parse from "../parse.ts";
import type { Json } from "../parse.ts";
import { sameName } from "../text.ts";

export const PARSERS = ["astro_check", "tsc", "eslint", "vitest", "playwright", "jest", "minitest", "rspec", "pytest",
  "go_test", "cargo", "rubocop", "ruff", "mypy", "pyright"] as const;
export type ParserName = (typeof PARSERS)[number];
const SCOPES = ["touched", "project", "tests"] as const;
const PHASES = ["task", "integration"] as const;

/** One problem reported by a gate. file is relative to the worktree with "/" separators, or null. */
export interface Diagnostic {
  file: string | null;
  line: number | null;
  col: number | null;
  code: string | null;
  message: string;
  severity: string;
}

/** @returns identity for baseline comparison: same file, rule or code, and message (line numbers move) */
export function diagnosticKey(d: Diagnostic): string {
  return JSON.stringify([d.file, d.code, d.message]);
}

/** A configured check (DESIGN.md 6). */
export interface Gate {
  name: string;
  argv: readonly string[];
  scope: (typeof SCOPES)[number];
  parser: ParserName | null;
  blocking: boolean;
  costRank: number;
  /** config "when" */
  phase: (typeof PHASES)[number];
  timeoutSec: number;
  /** optional whole-suite command for baseline and integration, when {tests} is empty */
  suiteArgv: readonly string[] | null;
}

/**
 * When {tests} is empty (baseline and integration) it is dropped from argv. If it directly follows an option such as
 * "--files" and no suiteArgv is configured, that option is left without a value.
 * @returns the option that would be left dangling, or null
 */
export function danglingTestsOption(gate: Gate): string | null {
  if (gate.suiteArgv !== null) return null;
  const at = gate.argv.indexOf("{tests}");
  const prev = at > 0 ? gate.argv[at - 1] : undefined;
  return prev !== undefined && prev.startsWith("-") && prev !== "--" && !prev.includes("=") ? prev : null;
}

/** @returns the command as it runs at baseline and integration; {files} stays, as it depends on what a task changes */
export function baselineArgv(gate: Gate): readonly string[] {
  return gate.suiteArgv ?? gate.argv.filter((a) => a !== "{tests}");
}

const GATE_KEYS = ["argv", "suiteArgv", "scope", "parser", "blocking", "costRank", "when", "timeoutSec"] as const;
const INSTALL_WORDS = ["install", "i", "add", "ci", "update", "upgrade", "up", "dlx"];

/**
 * @param at location for error messages
 * @throws ParseError
 */
export function parseGate(name: string, raw: unknown, at: string): Gate {
  const h = parse.object(raw, at);
  parse.knownKeys(h, GATE_KEYS, at);
  const argv = parseArgv(h["argv"], `${at}.argv`);
  argv.forEach((a, i) => {
    if (a !== "{files}" && a !== "{tests}" && /\{(?:files|tests)\}/.test(a)) {
      throw new ParseError(`${at}.argv[${i}]: {files} and {tests} must be whole arguments, got ${JSON.stringify(a)}`);
    }
  });
  refuseSideEffects(argv, at);
  const scope = parse.oneOf(parse.field(h, "scope", "project"), `${at}.scope`, SCOPES);
  if (scope === "project" && argv.includes("{files}")) {
    throw new ParseError(`${at}.argv: {files} cannot be used with scope "project"; use scope "touched" or remove {files}`);
  }
  let suiteArgv: string[] | null = null;
  if (h["suiteArgv"] != null) {
    suiteArgv = parseArgv(h["suiteArgv"], `${at}.suiteArgv`);
    if (suiteArgv.some((a) => /\{(?:files|tests)\}/.test(a))) {
      throw new ParseError(`${at}.suiteArgv: must not contain {files} or {tests} placeholders`);
    }
    refuseSideEffects(suiteArgv, at);
  }
  return {
    name, argv, scope, suiteArgv,
    parser: h["parser"] == null ? null : parse.oneOf(h["parser"], `${at}.parser`, PARSERS),
    blocking: parse.bool(parse.field(h, "blocking", true), `${at}.blocking`),
    costRank: parse.int(parse.field(h, "costRank", 5), `${at}.costRank`, 0),
    phase: parse.oneOf(parse.field(h, "when", "task"), `${at}.when`, PHASES),
    timeoutSec: parse.int(parse.field(h, "timeoutSec", 600), `${at}.timeoutSec`, 1),
  };
}

function parseArgv(raw: unknown, at: string): string[] {
  const argv = parse.strings(raw, at);
  return (argv[0] ?? "").trim() === "" ? parse.fail(at, "non-empty argv array", argv) : [...argv];
}

// A gate checks; it never installs (I10), runs git or touches a remote (I4). Installs need the user's approval.
function refuseSideEffects(argv: readonly string[], at: string): void {
  const [program = "", ...args] = argv;
  const file = path.win32.basename(program); // splits at both "/" and "\"
  const tool = file.replace(/(?!^)\.[^.]*$/, "").toLowerCase();
  if (tool === "git" || tool === "gh") throw new ParseError(`${at}.argv: a gate may not run ${tool} (no git or remote calls, I4)`);
  if (["npm", "pnpm", "yarn", "bun"].includes(tool) && args.some((a) => INSTALL_WORDS.includes(a))) {
    throw new ParseError(`${at}.argv: a gate may not install packages (I10); install them yourself first`);
  }
  const auto = (list: readonly string[]): boolean => list.some((a) => a === "--yes" || a === "-y");
  if (((tool === "npm" && args[0] === "exec") || (tool === "bun" && args[0] === "x")) && auto(args.slice(1))) {
    throw new ParseError(`${at}.argv: ${program} ${args[0]} with --yes/-y installs missing packages (I10)`);
  }
  if (["npx", "pnpx", "bunx"].includes(tool) && auto(args)) {
    throw new ParseError(`${at}.argv: ${program} with --yes installs missing packages (I10)`);
  }
}

export interface FixHint { match: string; hint: string }

/** A stack profile from config "stacks" (DESIGN.md 6). Its hints and notes are config data, so src/ stays stack-neutral. */
export interface Stack {
  name: string;
  detect: readonly string[];
  framework: Json;
  docs: Json;
  packageManager: "auto" | "npm" | "pnpm" | "yarn" | "bun";
  gates: ReadonlyMap<string, Gate>;
  alwaysGates: readonly string[];
  protectedPaths: readonly string[];
  /** git-ignored folders (node_modules) mirrored from the repository into each worktree, so gates can run there */
  dependencyDirs: readonly string[];
  /** what the fixer is told when a diagnostic contains the match text */
  fixHints: readonly FixHint[];
  /** facts and pitfalls of the stack for the reviewer and verifier */
  reviewNotes: readonly string[];
  /** dependency dir -> argv that creates it when missing, offered as a one-click fix after the user sees the command */
  setup: ReadonlyMap<string, readonly string[]>;
  /** the project's dev server with a {port} placeholder (the app's Preview), or null */
  preview: readonly string[] | null;
  /** the one folder this stack was set up for, or null: any project with a detect file */
  project: string | null;
}

const STACK_KEYS = ["detect", "framework", "docs", "packageManager", "gates", "alwaysGates", "protectedPaths",
  "dependencyDirs", "fixHints", "reviewNotes", "setup", "preview", "project"] as const;

/** @returns whether this stack is for that one project folder */
export function stackIsForProject(stack: Stack, folder: string): boolean {
  if (stack.project === null) return false;
  if (absolute(stack.project) === absolute(folder)) return true;
  try {
    const [a, b] = [fs.statSync(stack.project, { bigint: true }), fs.statSync(folder, { bigint: true })];
    return a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

/** @returns whether root has one of the detect files (a name, or a pattern such as "*.gemspec") */
export function stackDetected(stack: Stack, root: string): boolean {
  if (stack.project !== null) return false;
  return stack.detect.some((f) => (/[*?[{]/.test(f) ? fs.globSync(f, { cwd: root }).length > 0 : fs.existsSync(join(root, f))));
}

/** @throws ParseError */
export function parseStack(name: string, raw: unknown): Stack {
  const at = `stacks.${name}`;
  const h = parse.object(raw, at);
  parse.knownKeys(h, STACK_KEYS, at);
  const get = (key: (typeof STACK_KEYS)[number], fallback: unknown): unknown => parse.field(h, key, fallback);
  const gates = parse.mapOf(get("gates", {}), `${at}.gates`, (g, spec) => parseGate(g, spec, `${at}.gates.${g}`));
  const alwaysGates = parse.strings(get("alwaysGates", []), `${at}.alwaysGates`);
  const missing = alwaysGates.find((g) => !gates.has(g));
  if (missing !== undefined) {
    throw new ParseError(`${at}.alwaysGates: no gate named ${JSON.stringify(missing)}; a gate removed from gates must be removed from alwaysGates too`);
  }
  const dependencyDirs = parseDependencyDirs(get("dependencyDirs", []), `${at}.dependencyDirs`);
  // Mirrored files are hard links into the user's checkout, so nothing in the harness may write them (I11).
  const mirrored = dependencyDirs.flatMap((d) => [d, `${d}/**`]);
  return {
    name, gates, dependencyDirs,
    detect: [...parse.strings(get("detect", []), `${at}.detect`)],
    framework: parse.object(get("framework", {}), `${at}.framework`),
    docs: parse.object(get("docs", {}), `${at}.docs`),
    packageManager: parse.oneOf(get("packageManager", "auto"), `${at}.packageManager`, ["auto", "npm", "pnpm", "yarn", "bun"]),
    alwaysGates: [...alwaysGates],
    protectedPaths: [...new Set([...parse.strings(get("protectedPaths", []), `${at}.protectedPaths`), ...mirrored])],
    fixHints: parse.array(get("fixHints", []), `${at}.fixHints`).map((x, i) => parseHint(x, `${at}.fixHints[${i}]`)),
    reviewNotes: [...parse.strings(get("reviewNotes", []), `${at}.reviewNotes`)],
    setup: parse.mapOf(get("setup", {}), `${at}.setup`, (dir, argv) => parseSetup(dir, argv, dependencyDirs, `${at}.setup.${dir}`)),
    preview: h["preview"] == null ? null : parsePreview(h["preview"], `${at}.preview`),
    project: h["project"] == null ? null : parseProjectPath(h["project"], `${at}.project`),
  };
}

function parseHint(raw: unknown, at: string): FixHint {
  const h = parse.object(raw, at);
  parse.knownKeys(h, ["match", "hint"], at);
  return { match: parse.str(h["match"], `${at}.match`), hint: parse.str(h["hint"], `${at}.hint`) };
}

function parseSetup(dir: string, raw: unknown, dirs: readonly string[], at: string): string[] {
  if (!dirs.includes(dir)) throw new ParseError(`${at}: not one of dependencyDirs (${dirs.join(", ")})`);
  const argv = parse.strings(raw, at);
  if (argv.length === 0) throw new ParseError(`${at}: expected the command as a non-empty list of strings`);
  return [...argv];
}

function parsePreview(raw: unknown, at: string): string[] {
  const argv = parse.strings(raw, at);
  if (!argv.includes("{port}")) throw new ParseError(`${at}: expected the dev server's command with {port} where the port goes`);
  return [...argv];
}

function parseProjectPath(raw: unknown, at: string): string {
  const dir = parse.str(raw, at);
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(dir)) throw new ParseError(`${at}: expected the project's full path`);
  return dir;
}

function parseDependencyDirs(raw: unknown, at: string): string[] {
  const dirs = parse.strings(raw, at);
  const bad = dirs.find((d) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(d) || sameName(d, ".git"));
  if (bad !== undefined) throw new ParseError(`${at}: ${JSON.stringify(bad)} must be a folder name at the repository root`);
  return [...dirs];
}
