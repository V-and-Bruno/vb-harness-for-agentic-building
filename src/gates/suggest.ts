// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as process from "node:process";
import { isFile, join, slash } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import type { ParserName } from "./gate.ts";

type RawGate = { argv: string[]; scope: "project" | "tests"; costRank: number; parser?: ParserName; blocking?: boolean; when?: "integration"; timeoutSec?: number };
interface Part { label: string; gates: Record<string, RawGate>; dirs?: string[]; preview?: string[] | null }
/** label: the kind of project, for people; stack: the raw config entry, without "project". */
export interface Suggestion {
  label: string;
  stack: { framework: Json; dependencyDirs: string[]; gates: Record<string, RawGate>; alwaysGates: string[]; protectedPaths: string[]; preview?: string[] };
}

const MAX_FILE = 512 * 1024;
const PROTECTED = [".git/**", ".github/**", ".env*", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "Gemfile.lock",
  "poetry.lock", "uv.lock", "go.sum", "Cargo.lock"];
/** package.json scripts that check, by gate, in the order they are looked for. Never a script that watches. */
const SCRIPTS: Record<string, string[]> = {
  typecheck: ["typecheck", "type-check", "check-types", "check:types"], lint: ["lint"], check: ["check"], unit: ["test:unit", "test"], build: ["build"],
};
const WATCHES = /--watch(?!=false|All=false)|\s-w\b|\bnodemon\b/;
const NO_TESTS = /no test specified/; // what npm init writes
export const LOCKFILES: ReadonlyMap<string, "pnpm" | "yarn" | "bun"> = new Map([["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"]]);
/** Loads the given test files, or all test/**\/*_test.rb when {tests} is empty. */
export const RUBY_TESTS = "files = ARGV.empty? ? Dir.glob('test/**/*_test.rb') : ARGV.grep(/_test\\.rb\\z/); files.each { |f| require File.expand_path(f) }";
const SCRIPT_PARSERS: readonly (readonly [RegExp, ParserName])[] = [
  [/\bastro\s+check\b/i, "astro_check"], [/\btsc\b/i, "tsc"], [/\beslint\b/i, "eslint"], [/\bvitest\b/i, "vitest"], [/\bplaywright\b/i, "playwright"], [/\bjest\b/i, "jest"],
];

/**
 * The checks a project already has, as a stack for config.json, for projects no configured stack matches. It reads a few
 * well-known files and builds fixed argv from them. Nothing is run, installed or written: the app shows the exact
 * commands and adds the stack only after the user confirms (I3). No checks, no suggestion: nothing could prove a change
 * (I7).
 * @param windows whether commands will run on Windows (the Python command differs)
 */
export function suggestStack(root: string, windows = process.platform === "win32"): Suggestion | null {
  const found = [node(root), ruby(root), python(root, windows), go(root), rust(root)].filter((p) => p !== null);
  const parts = found.length > 0 ? found : [make(root)].filter((p) => p !== null);
  const [first] = parts;
  if (first === undefined) return null;
  const gates: Record<string, RawGate> = {};
  for (const part of parts) for (const [name, gate] of Object.entries(part.gates)) gates[name in gates ? `${part.label.toLowerCase()}-${name}` : name] = gate;
  const preview = parts.map((p) => p.preview).find((p) => p != null);
  return {
    label: parts.map((p) => p.label).join(" and "),
    stack: {
      framework: { name: first.label }, dependencyDirs: parts.flatMap((p) => p.dirs ?? []), gates,
      alwaysGates: Object.keys(gates).filter((n) => gates[n]?.when !== "integration"), protectedPaths: [...PROTECTED, ...(isFile(join(root, "check-page.mjs")) ? ["check-page.mjs"] : [])], ...(preview ? { preview } : {}),
    },
  };
}

/** @returns one line per check, "name: command", for the confirm dialog */
export function suggestionLines(stack: Suggestion["stack"]): string[] {
  return Object.entries(stack.gates).map(([name, g]) => `${name}: ${g.argv.map((a) => (/[\s*?()|;&]/.test(a) ? `"${a}"` : a)).join(" ")}`);
}

const project = (argv: string[], costRank: number, more: Partial<RawGate> = {}): RawGate => ({ argv, scope: "project", costRank, ...more });

function node(root: string): Part | null {
  const pkg = readObject(root, "package.json");
  if (pkg === null) return null;
  const scripts = isObject(pkg["scripts"]) ? pkg["scripts"] : {};
  const depends = (name: string): boolean => ["dependencies", "devDependencies"].some((k) => isObject(pkg[k]) && name in pkg[k]);
  const manager = [...LOCKFILES].find(([f]) => isFile(join(root, f)))?.[1] ?? "npm";
  const gates: Record<string, RawGate> = {};
  for (const [gate, names] of Object.entries(SCRIPTS)) {
    const name = names.find((n) => typeof scripts[n] === "string" && !WATCHES.test(scripts[n]) && !NO_TESTS.test(scripts[n]));
    if (name === undefined) continue;
    const script = String(scripts[name]);
    const spec = project([manager, "run", name], Object.keys(gates).length + 2);
    const parser = SCRIPT_PARSERS.find(([re]) => re.test(script))?.[1];
    if (parser) spec.parser = parser;
    if (gate === "unit" && /\b(?:vitest|playwright|jest)\b/i.test(script) && !/[;&|]/.test(script)) {
      spec.scope = "tests";
      spec.argv.push(...(manager === "npm" ? ["--", "{tests}"] : ["{tests}"]));
    }
    if (gate === "build") Object.assign(spec, { when: "integration", costRank: 8 });
    gates[gate] = spec;
  }
  if (!("typecheck" in gates) && !("check" in gates) && isFile(join(root, "tsconfig.json")) && depends("typescript")) {
    gates["typecheck"] = project(TSC[manager], 2, { parser: "tsc" });
  }
  if (Object.keys(gates).length === 0) return null;
  const installs = ["dependencies", "devDependencies"].some((k) => isObject(pkg[k]) && Object.keys(pkg[k]).length > 0);
  return {
    label: depends("typescript") ? "TypeScript" : "JavaScript", gates, dirs: installs ? ["node_modules"] : [],
    preview: typeof scripts["dev"] === "string" ? [manager, "run", "dev", "--", "--port", "{port}"] : null,
  };
}

const TSC = {
  pnpm: ["pnpm", "exec", "tsc", "--noEmit"], yarn: ["yarn", "tsc", "--noEmit"], bun: ["bun", "x", "tsc", "--noEmit"],
  npm: ["npx", "--offline", "--no", "--", "tsc", "--noEmit"],
};

function ruby(root: string): Part | null {
  const has = (f: string): boolean => isFile(join(root, f));
  const ownCheck = /^#!.*\bruby\b/.test(read(root, "bin/check").split("\n")[0] ?? "");
  if (!has("Gemfile") && !has("Rakefile") && !ownCheck && glob(root, "*.gemspec").length === 0) return null;
  const bundled = has("Gemfile.lock") ? ["bundle", "exec"] : [];
  const gates: Record<string, RawGate> = {};
  if (ownCheck) gates["check"] = project(["ruby", "bin/check"], 6, { timeoutSec: 1800 });
  if (glob(root, "test/**/*_test.rb").length > 0) {
    gates["unit"] = { argv: [...bundled, "ruby", "-Ilib", "-Itest", "-e", RUBY_TESTS, "{tests}"], scope: "tests", parser: "minitest", costRank: 2 };
    if (!ownCheck && has("Rakefile")) gates["test"] = project([...bundled, "rake", "test"], 5, { parser: "minitest" });
  }
  if (glob(root, "spec/**/*_spec.rb").length > 0) gates["spec"] = { argv: [...bundled, "rspec", "{tests}"], scope: "tests", parser: "rspec", costRank: 5 };
  if (Object.keys(gates).length === 0 && !/\brubocop\b/.test(read(root, "Gemfile")) && !has(".rubocop.yml")) return null;
  if (/\brubocop\b/.test(read(root, "Gemfile")) || has(".rubocop.yml")) gates["lint"] = project([...bundled, "rubocop"], 3, { parser: "rubocop", blocking: false });
  return { label: "Ruby", gates };
}

function python(root: string, windows: boolean): Part | null {
  const has = (f: string): boolean => isFile(join(root, f));
  const meta = ["pyproject.toml", "setup.cfg", "requirements.txt", "requirements-dev.txt", "pytest.ini", "tox.ini"].map((f) => read(root, f)).join("\n");
  if (meta.trim() === "" && !has("setup.py")) return null;
  const own = [".venv", "venv"].map((d) => (windows ? `${d}/Scripts/python.exe` : `${d}/bin/python`)).find(has);
  const command = [own ?? (windows ? "python" : "python3"), "-B", "-m"];
  const gates: Record<string, RawGate> = {};
  const tests = glob(root, "{tests,test}/**/{test_*,*_test}.py");
  if (tests.length > 0 || glob(root, "{test_*,*_test}.py").length > 0) {
    if (/\bpytest\b/.test(meta)) {
      gates["test"] = { argv: [...command, "pytest", "-q", "-p", "no:cacheprovider", "{tests}"], scope: "tests", parser: "pytest", costRank: 5 };
    } else {
      const [dir, ...others] = new Set(tests.map((t) => t.split("/")[0] ?? ""));
      gates["test"] = project([...command, "unittest", "discover", ...(dir && others.length === 0 ? ["-s", dir] : [])], 5);
    }
  }
  if (/\bruff\b/.test(meta) || has("ruff.toml") || has(".ruff.toml")) gates["lint"] = project([...command, "ruff", "check", "."], 2, { parser: "ruff", blocking: false });
  if (/\bmypy\b/.test(meta) || has("mypy.ini") || has(".mypy.ini")) gates["typecheck"] = project([...command, "mypy", "."], 3, { parser: "mypy" });
  else if (/\bpyright\b/.test(meta) || has("pyrightconfig.json")) gates["typecheck"] = project([...command, "pyright"], 3, { parser: "pyright" });
  return Object.keys(gates).length === 0 ? null : { label: "Python", gates };
}

function go(root: string): Part | null {
  if (!isFile(join(root, "go.mod"))) return null;
  const lint = [".golangci.yml", ".golangci.yaml"].some((f) => isFile(join(root, f)));
  return { label: "Go", gates: {
    vet: project(["go", "vet", "-mod=readonly", "./..."], 2),
    test: project(["go", "test", "-mod=readonly", "./..."], 5, { parser: "go_test" }),
    ...(lint ? { lint: project(["golangci-lint", "run"], 3, { blocking: false }) } : {}),
  } };
}

function rust(root: string): Part | null {
  if (!isFile(join(root, "Cargo.toml"))) return null;
  return { label: "Rust", gates: {
    check: project(["cargo", "check", "--offline"], 2, { parser: "cargo" }),
    clippy: project(["cargo", "clippy", "--offline", "--", "-D", "warnings"], 3, { parser: "cargo", blocking: false }),
    test: project(["cargo", "test", "--offline"], 5, { parser: "cargo" }),
  } };
}

function make(root: string): Part | null {
  const target = ["check", "test"].find((t) => new RegExp(`^${t}\\s*:(?!=)`, "m").test(read(root, "Makefile")));
  return target === undefined ? null : { label: "Make", gates: { [target]: project(["make", target], 5) } };
}

function glob(root: string, pattern: string): string[] {
  return fs.globSync(pattern, { cwd: root, exclude: (name) => name === "node_modules" || name === ".git" }).map(slash).sort();
}

// A file's text; empty when it is missing, too large or unreadable.
function read(root: string, rel: string): string {
  try {
    const file = join(root, rel);
    return fs.statSync(file).size <= MAX_FILE ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

function readObject(root: string, rel: string): Json | null {
  try {
    const value: unknown = JSON.parse(read(root, rel));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}
