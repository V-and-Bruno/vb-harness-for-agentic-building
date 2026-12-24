// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { PathError } from "../errors.ts";
import { isFile } from "../fsx.ts";
import type { Diagnostic, Stack } from "../gates/gate.ts";
import type { RepoMap } from "../repo/map.ts";
import { normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";
import { linesOf } from "../text.ts";

const CONTEXT = 5;
/** "Cannot find module '../x'" (tsc, astro check), what bundlers say, Python's ModuleNotFoundError and Ruby's LoadError. */
const MISSING_MODULE = /(?:Cannot find module|Could not resolve|Failed to resolve import|ModuleNotFoundError:\s*No module named|cannot load such file\s*--)\s+["'`]([^"'`]+)["'`]/;
const MAX_PATH_HINTS = 5;
const MAX_DIFF_CHARS = 12_000;

export interface DiagnosticContext { root: string; stack: Stack; map: RepoMap | null }

/** @returns the problems as a fixer reads them: each with source lines around it and any hint that fits */
export function renderDiagnostics(diagnostics: readonly Diagnostic[], ctx: DiagnosticContext): string {
  return diagnostics.map((d) => {
    const at = d.file === null ? [] : [`${d.file}${d.line ? `:${d.line}` : ""}${d.col ? `:${d.col}` : ""}`];
    // A field run's fixer could not repair "Cannot find name 'props'" in Astro in two rounds; the stack's hint says how.
    const hints = ctx.stack.fixHints.filter((h) => d.message.includes(h.match)).map((h) => `\nHint: ${h.hint}`);
    return `${[...at, d.severity, d.code].filter(Boolean).join(" ")}: ${d.message}${excerpt(d, ctx)}${pathHint(d.message, ctx.map)}${hints.join("")}`;
  }).join("\n\n");
}

function excerpt(d: Diagnostic, { root, stack }: DiagnosticContext): string {
  if (d.file === null || !d.line) return "";
  let lines: string[];
  try {
    const full = resolveInWorktree(root, d.file, stack.protectedPaths);
    if (!isFile(full)) return "";
    lines = linesOf(fs.readFileSync(full, "utf8"));
  } catch (error) {
    if (error instanceof PathError) return "";
    throw error;
  }
  const from = Math.max(d.line - CONTEXT, 1);
  return lines.slice(from - 1, d.line + CONTEXT).map((text, i) => `\n${from + i === d.line ? ">" : " "}${String(from + i).padStart(5)} | ${text.replace(/\r$/, "")}`).join("");
}

// A model that guessed a wrong import path rarely finds the right one from the error alone (a live run spent three fix
// rounds on one), so name the files that have the module's base name.
function pathHint(message: string, map: RepoMap | null): string {
  const spec = MISSING_MODULE.exec(message)?.[1];
  if (spec === undefined || map === null) return "";
  const parts = spec.toLowerCase().split(message.includes("No module named") ? "." : "/");
  const stem = (name: string | undefined): string => (name ?? "").replace(/\.[^.]+$/, "");
  const base = stem(parts.at(-1));
  const folder = parts.at(-2) ?? ".";
  const found = map.paths.filter((p) => {
    const own = p.toLowerCase().split("/");
    const [name, dir] = [stem(own.at(-1)), own.at(-2)];
    if (base === "index") return name === "index" && (folder === "." || dir === folder);
    return name === base || (name === "index" && dir === base);
  }).slice(0, MAX_PATH_HINTS);
  return found.length === 0 ? "" : `\nFiles named ${base} in this repository: ${found.join(", ")}`;
}

/** @returns the diff for a fix prompt: whole new files are left out (they are in the context already) and the rest is capped */
export function compactDiff(diff: string, created: readonly string[]): string {
  const isNew = new Set(created.flatMap((p) => normalizedOrNull(p) ?? []));
  const kept = diff.split(/(?=^diff --git )/m).map((section) => {
    const rel = normalizedOrNull((/^diff --git a\/.+ b\/(.+)$/m.exec(section)?.[1] ?? "").trim());
    if (rel === null || !isNew.has(rel) || !/\nnew file mode |\n--- \/dev\/null\n/.test(section)) return section;
    return `diff --git a/${rel} b/${rel}\n[new file omitted from diff; full content is in Context]\n`;
  }).join("");
  return kept.length <= MAX_DIFF_CHARS ? kept : `${kept.slice(0, MAX_DIFF_CHARS)}\n[diff cut at ${MAX_DIFF_CHARS} characters]`;
}
