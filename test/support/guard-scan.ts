// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join, walk } from "../../src/fsx.ts";

// Text scans behind the guardrail tests. They live under test/, so the patterns never appear in src/ (I1, I3).

export interface Hit { file: string; line: number; text: string; rule: string }

/** I1: model names, ids and vendors, at the start of a word ("ollama" does not count as the family inside it). */
export const MODEL_WORDS = ["qwen", "tiel", "swift", "gemma", "llama", "gpt", "claude", "mistral", "deepseek", "nemotron"];
const MODEL_RE = new RegExp(`(?<![a-z0-9])(?:${MODEL_WORDS.join("|")})`, "i");

/** I3: the only file that may start a process. */
export const EXEC_FILE = "src/exec.ts";
const SHELL_RULES: readonly (readonly [string, RegExp])[] = [
  ["child_process", /child_process/],
  ["cluster", /["'](?:node:)?cluster["']/],
  ["code from text", /(?<![\w.])eval\s*\(|\bnew\s+Function\b|(?<![\w.])Function\s*\(/],
  ["vm", /["'](?:node:)?vm["']/],
  ["internal binding", /\bprocess\s*\.\s*(?:binding|dlopen|execve)\b/],
  ["shell option", /\bshell\s*:(?!\s*false\b)/],
];

/** I13: home paths and secrets. Built from pieces so this file does not match itself. */
const HOME_RE = new RegExp(`[A-Za-z]:\\\\+Us${""}ers\\\\+|/ho${""}me/|/Us${""}ers/`);
const SECRET_RE = new RegExp([`gh${""}p_[A-Za-z0-9]{10,}`, `github${""}_pat_[A-Za-z0-9_]{10,}`, `(?<![A-Za-z0-9])s${""}k-[A-Za-z0-9_-]{16,}`,
  `AK${""}IA[0-9A-Z]{16}`, `-----${""}BEGIN `].join("|"));

/** I14: Node's built-in modules the harness uses. Everything else is a file of this repository. */
const BUILTINS = new Set(["assert/strict", "buffer", "crypto", "fs", "http", "https", "net", "os", "path", "process", "readline/promises", "stream", "test", "timers/promises", "url", "util"]);

/** @returns relative paths of the files below dirs */
export function filesIn(root: string, dirs: readonly string[]): string[] {
  return dirs.flatMap((d) => walk(join(root, d)).map((f) => `${d}/${f}`)).sort();
}

/** @returns whether a file has NUL bytes near its start (fonts, images): it holds no code */
export function isBinary(path: string): boolean {
  return fs.readFileSync(path).subarray(0, 8192).includes(0);
}

export function modelNameHits(text: string, file: string): Hit[] {
  return each(text, file, (line) => {
    const m = MODEL_RE.exec(line);
    return m ? [`model name ${m[0].toLowerCase()}`] : [];
  });
}

export function shellHits(text: string, file: string): Hit[] {
  return each(text, file, (line) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return [];
    return SHELL_RULES.filter(([rule, re]) => !(file === EXEC_FILE && rule === "child_process") && re.test(line)).map(([rule]) => rule);
  });
}

export function leakHits(text: string, file: string): Hit[] {
  return each(text, file, (line) => [
    ...(HOME_RE.test(line) ? ["home path"] : []),
    ...(SECRET_RE.test(line) ? ["secret pattern"] : []),
  ]);
}

/** @returns line with the text inside its strings blanked, at the same length: samples of code in strings are not code */
const withoutStrings = (line: string): string => line.replace(/(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g, (_, q: string, inside: string) => q + " ".repeat(inside.length) + q);

/**
 * Imports that are neither a listed built-in nor a relative file, and imports whose name is computed. In src/ and scripts/
 * every line counts as it is; test files also hold samples of other projects' code in strings, which are left out.
 */
export function importHits(text: string, file: string): Hit[] {
  return each(text, file, (line) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return [];
    const rules: string[] = [];
    const code = file.startsWith("test/") ? withoutStrings(line) : line;
    if (/\brequire\s*\(/.test(code) || /\bcreateRequire\b/.test(code)) rules.push("require");
    for (const m of code.matchAll(/(?<![\w.])import\s*\(/g)) {
      if (!/^\s*["'][^"']+["']\s*\)/.test(line.slice(m.index + m[0].length))) rules.push("computed import");
    }
    // The name follows `import`, `import(`, or `from` in a statement; its position comes from the code, its text from the line.
    const names = [...code.matchAll(/(?:(?:^|;)\s*import\s*|(?:^|;)\s*(?:(?:import|export)\b[^"']*|\}\s*)?\bfrom\s*|(?<![\w.])import\s*\(\s*)["']/g)]
      .map((m) => /^[^"']*/.exec(line.slice(m.index + m[0].length))?.[0] ?? "");
    for (const name of names) {
      const builtin = name.startsWith("node:") && (BUILTINS.has(name.slice(5)) || (name === "node:child_process" && file === EXEC_FILE));
      if (!builtin && !/^\.{1,2}\//.test(name) && !/^\/[\w./-]+\.js$/.test(name)) rules.push(`import ${name} not allowed`);
    }
    return rules;
  });
}

function each(text: string, file: string, rules: (line: string) => string[]): Hit[] {
  return text.split("\n").flatMap((line, i) => rules(line).map((rule) => ({ file, line: i + 1, text: line.trim().slice(0, 120), rule })));
}
