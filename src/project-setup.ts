// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import { CommandNotFoundError } from "./errors.ts";
import * as exec from "./exec.ts";
import type { Stack } from "./gates/gate.ts";
import { NEEDS } from "./gates/runner.ts";
import { LOCKFILES } from "./gates/suggest.ts";
import { isDir, isFile, join } from "./fsx.ts";

/**
 * A one-click fix for a project that is not ready to build in. Each is a fixed argv built here or taken from the stack's
 * config ("setup"), never from a model or a request; the app shows the exact command and runs it only after the user
 * confirms (I3, I10).
 */
export interface Fix {
  /** stable name the page sends back */
  id: string;
  /** what it does, for people */
  label: string;
  /** the commands, run in order */
  steps: readonly (readonly string[])[];
  /** commit the dependency files the steps changed and nothing else, so a build can start at once */
  commit?: boolean;
}

type Manager = "npm" | "pnpm" | "yarn" | "bun";
/** An npm package name, optionally scoped: what a check's output may ask for. */
const PACKAGE = /^(?:@[a-z0-9][\w.-]{0,100}\/)?[a-z0-9][\w.-]{0,100}$/;
/** With a lockfile: install exactly what it lists. Without one: install without writing one, so a clean project stays clean. */
const INSTALL_LOCKED: Record<Manager, readonly string[]> = {
  npm: ["npm", "ci", "--ignore-scripts"],
  pnpm: ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
  yarn: ["yarn", "install", "--frozen-lockfile", "--ignore-scripts"],
  bun: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
};
const INSTALL_FREE: Record<Manager, readonly string[]> = {
  npm: ["npm", "install", "--no-package-lock", "--ignore-scripts"],
  pnpm: ["pnpm", "install", "--no-lockfile", "--ignore-scripts"],
  yarn: ["yarn", "install", "--no-lockfile", "--ignore-scripts"],
  bun: ["bun", "install", "--no-save", "--ignore-scripts"],
};
const ADD_DEV: Record<Manager, readonly string[]> = {
  npm: ["npm", "install", "--save-dev", "--ignore-scripts"],
  pnpm: ["pnpm", "add", "-D", "--ignore-scripts"],
  yarn: ["yarn", "add", "-D", "--ignore-scripts"],
  bun: ["bun", "add", "-d", "--ignore-scripts"],
};
/** Files a dependency change touches: when they are the only uncommitted changes, committing them is a fix too. */
const DEPENDENCY_FILES = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"];
/** What a new Astro project gets on top of the template, so its checks can run on the first build. */
export const ASTRO_CHECK_FIX: Fix = { id: "astro-check", label: "Install @astrojs/check, typescript", steps: [[...ADD_DEV.npm, "@astrojs/check", "typescript"]] };
const TIMEOUT_SEC = 900;

/** @returns the commands as a person would type them, for display only (never run as a string) */
export function fixCommand(fix: Fix): string {
  const show = (a: string): string => (/^[\w@%+=:,./{}-]+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`);
  const shown = fix.steps.map((argv) => argv.map(show).join(" "));
  return [...shown, ...(fix.commit ? ["git commit (the changed package files only)"] : [])].join(" && ");
}

/** What the app gets of a fix. */
export interface FixView { id: string; label: string; command: string }
export function fixView(fix: Fix): FixView {
  return { id: fix.id, label: fix.label, command: fixCommand(fix) };
}

export function packageManager(stack: Stack, top: string): Manager {
  if (stack.packageManager !== "auto") return stack.packageManager;
  return [...LOCKFILES].find(([f]) => isFile(join(top, f)))?.[1] ?? "npm";
}

/** @returns dependencyDirs folders that are not there */
export function missingDirs(stack: Stack, top: string): string[] {
  return stack.dependencyDirs.filter((d) => !isDir(join(top, d)));
}

/** @returns the valid package names that skipped checks ask for in their reasons */
export function packagesFrom(reasons: readonly (string | null)[]): string[] {
  const names = reasons.filter((r) => r?.startsWith(NEEDS)).flatMap((r) => (r ?? "").slice(NEEDS.length).split(","));
  return [...new Set(names.map((n) => n.trim()).filter((n) => PACKAGE.test(n)))];
}

/**
 * @param packages packages a check asked for
 * @returns fixes in the order to run them
 */
export function setupFixes(stack: Stack, top: string, packages: readonly string[] = []): Fix[] {
  const missing = missingDirs(stack, top);
  const manager = packageManager(stack, top);
  const out: Fix[] = [];
  if (missing.includes("node_modules") && isFile(join(top, "package.json"))) {
    const locked = [...LOCKFILES.keys(), "package-lock.json", "npm-shrinkwrap.json"].some((f) => isFile(join(top, f)));
    out.push({ id: "install", label: "Install the project's dependencies", steps: [(locked ? INSTALL_LOCKED : INSTALL_FREE)[manager]] });
  }
  for (const dir of missing) {
    const argv = dir === "node_modules" ? undefined : stack.setup.get(dir);
    if (argv) out.push({ id: `setup:${dir}`, label: `Create ${dir}/`, steps: [argv] });
  }
  const wanted = [...new Set(packages.filter((p) => PACKAGE.test(p)))];
  if (wanted.length > 0) out.push({ id: "packages", label: `Install ${wanted.join(", ")}`, steps: [[...ADD_DEV[manager], ...wanted]], commit: true });
  return out;
}

/**
 * @param porcelain git status --porcelain --untracked-files=all
 * @returns the changed files when they are all dependency files, else null
 */
export function dependencyChanges(porcelain: string): string[] | null {
  const names = porcelain.split("\n").flatMap((l) => l.slice(3).trim().split(" -> ")).filter((n) => n !== "");
  const files = [...new Set(names.map((n) => (/^".*"$/.test(n) ? n.slice(1, -1).replace(/\\(["\\])/g, "$1") : n)))];
  return files.length > 0 && files.every((f) => DEPENDENCY_FILES.includes(f)) ? files : null;
}

/** @returns a fix that commits these dependency files, and only them */
export function commitFix(files: readonly string[]): Fix {
  return { id: "commit-deps", label: `Commit the dependency changes (${files.join(", ")})`,
    steps: [["git", "add", "--", ...files], ["git", "commit", "-m", "chore: install project dependencies", "--", ...files]] };
}

/** @returns what stops a build here, in words, or null */
export function setupProblem(stack: Stack, top: string): string | null {
  const missing = missingDirs(stack, top);
  if (missing.length === 0) return null;
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing: the project is not set up yet, so its checks cannot run`;
}

/**
 * Run one fix in the project's folder.
 * @param env a scrubbed environment (gateEnv)
 * @returns success and the end of the output
 */
export async function runFix(fix: Fix, top: string, env: exec.Env): Promise<{ ok: boolean; output: string }> {
  const said: string[] = [];
  let ok = await runSteps(fix.steps, top, env, said);
  if (ok && fix.commit) ok = await commitChanges(top, env, said);
  return { ok, output: said.join("\n").split("\n").slice(-30).join("\n").slice(-4000) };
}

async function runSteps(steps: Fix["steps"], top: string, env: exec.Env, said: string[]): Promise<boolean> {
  for (const argv of steps) {
    try {
      const r = await runOne(argv, top, env);
      said.push(`${r.stdout}\n${r.stderr}`.trim());
      if (!r.success) return false;
    } catch (error) {
      if (!(error instanceof CommandNotFoundError)) throw error;
      said.push(`${argv[0]} was not found: install it first (for npm, install Node.js)`);
      return false;
    }
  }
  return true;
}

// Commit what the steps changed when it is only dependency files; anything else is left for the person.
async function commitChanges(top: string, env: exec.Env, said: string[]): Promise<boolean> {
  const status = await runOne(["git", "status", "--porcelain", "--untracked-files=all"], top, env);
  if (status.success && status.stdout.trim() === "") return true;
  const files = status.success ? dependencyChanges(status.stdout) : null;
  if (files !== null) return runSteps(commitFix(files).steps, top, env, said);
  said.push("Installed, but other files changed too, so nothing was committed: commit or undo them before a build.");
  return false;
}

// The one place a fix starts a process (I4). Git runs without the repository's hooks, with a fallback identity.
function runOne(argv: readonly string[], top: string, env: exec.Env): Promise<exec.ExecResult> {
  let run = argv;
  let vars = env;
  if (argv[0] === "git") {
    const hooks = join(os.tmpdir(), "vb-harness", "no-hooks");
    fs.mkdirSync(hooks, { recursive: true });
    const [, command = "", ...rest] = argv;
    run = ["git", "-c", `core.hooksPath=${hooks}`, command, ...(command === "commit" ? ["--no-verify"] : []), ...rest];
    vars = { ...fallbackIdentity(env), ...env };
  }
  return exec.run(run, { cwd: top, env: vars, timeoutSec: TIMEOUT_SEC, maxOutput: 131_072 });
}

/** @returns who commits when the project has no git identity set up in the environment */
export function fallbackIdentity(env: exec.Env): exec.Env {
  const name = env["GIT_AUTHOR_NAME"] ?? "VB Harness";
  const email = env["GIT_AUTHOR_EMAIL"] ?? "harness@localhost";
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: env["GIT_COMMITTER_NAME"] ?? name, GIT_COMMITTER_EMAIL: env["GIT_COMMITTER_EMAIL"] ?? email };
}
