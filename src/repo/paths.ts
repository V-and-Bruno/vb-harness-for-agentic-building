// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { PathError } from "../errors.ts";
import { dirname, isDir, isSymlink, join, realpath } from "../fsx.ts";
import { clip, sameName } from "../text.ts";
import { globMatch } from "./glob.ts";

// Path guard for every read tool and every write (I2, DESIGN.md 9.1).

export const OUTSIDE = "edit.outside_worktree";
export const PROTECTED = "edit.protected_path";
/**
 * Protected in every stack, whatever the config says: git's own data, hook managers that git or a package manager would
 * run (I3), and node_modules, which may be hard links into the user's checkout (I11).
 */
const ALWAYS_PROTECTED = [".git", ".husky", "node_modules"];
/** Never shown, even when tracked by mistake. */
export const SECRETS = [".env*", "**/.env*", "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa*", "**/id_ed25519*", "**/.npmrc", "**/.netrc", "**/.pypirc",
  "**/credentials*", "**/*.keystore", "**/*.tfstate*"];
/** Files made to hold keys and nothing else: never read or written, in any folder and any stack. */
const SECRET_FILE = /(?:^|\/)\.dev\.vars[^/]*(?:\/|$)/i;

/**
 * @param root the worktree root
 * @param path a relative path from a model, plan or config
 * @param protectedPaths glob patterns relative to root
 * @returns the absolute path inside the worktree
 * @throws PathError when the path is absolute, escapes the root (also through symlinks), or is protected
 */
export function resolveInWorktree(root: string, path: unknown, protectedPaths: readonly string[] = []): string {
  const rel = normalizePath(path);
  const realRoot = realpath(root);
  const full = join(realRoot, rel);
  checkRealLocation(full, realRoot, path);
  if (isProtected(rel, protectedPaths)) throw new PathError(`${JSON.stringify(path)} is a protected path`, PROTECTED);
  return full;
}

/**
 * Normalize a relative path: forward slashes, no "." segments, ".." resolved without leaving the root.
 * @returns e.g. "src/pages/index.astro"
 * @throws PathError
 */
export function normalizePath(path: unknown): string {
  if (typeof path !== "string" || path.trim() === "") return refuse(path, "expected a non-empty relative path");
  if (path.includes("\0")) refuse(path, "contains a NUL byte");
  const s = path.replaceAll("\\", "/");
  if (/^(?:[/~]|[A-Za-z]:)/.test(s)) refuse(path, "absolute paths are refused");
  const parts: string[] = [];
  for (const segment of s.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.pop() === undefined) refuse(path, "escapes the worktree");
      continue;
    }
    if (segment.includes(":")) refuse(path, "a path segment contains ':'");
    // Windows drops trailing dots and spaces, so ".git." and ".git " name .git.
    if (/[. ]$/.test(segment)) refuse(path, "a path segment ends with a dot or a space");
    // Windows short (8.3) names such as GIT~1 alias a long name and could reach a protected path.
    if (/~\d/.test(segment)) refuse(path, "a path segment looks like a Windows short name (~N)");
    parts.push(segment);
  }
  if (parts.length === 0) refuse(path, "names the worktree root itself");
  return parts.join("/");
}

/** @returns true for .git, .husky, node_modules and anything below them, .dev.vars anywhere, or a match of any pattern */
export function isProtected(rel: string, patterns: readonly string[]): boolean {
  const first = rel.split("/")[0] ?? "";
  if (SECRET_FILE.test(rel) || ALWAYS_PROTECTED.some((p) => sameName(first, p))) return true;
  return patterns.some((p) => globMatch(p, rel) || (p.endsWith("/**") && globMatch(`${p}/*`, rel)));
}

// The real path of the deepest existing ancestor (symlinks resolved) must stay inside the root.
function checkRealLocation(full: string, realRoot: string, original: unknown): void {
  let probe = full;
  while (probe !== realRoot && !fs.existsSync(probe) && !isSymlink(probe)) probe = dirname(probe);
  let real: string;
  try {
    real = realpath(probe);
  } catch {
    return refuse(original, "is a symlink whose target does not exist");
  }
  if (!isInside(real, realRoot)) refuse(original, "resolves outside the worktree");
  if (probe !== full && !isDir(probe)) refuse(original, "is below a file, not a folder");
}

/** @returns whether a real path is root or below it */
export function isInside(real: string, root: string): boolean {
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const [a, b] = [fold(real), fold(root.replace(/\/$/, ""))];
  return a === b || a.startsWith(`${b}/`);
}

function refuse(path: unknown, why: string): never {
  throw new PathError(`${clip(JSON.stringify(path) ?? "nothing", 120)}: ${why}`, OUTSIDE);
}

/** @returns the normalized path, or null when it is not a valid relative path */
export function normalizedOrNull(path: unknown): string | null {
  try {
    return normalizePath(path);
  } catch (error) {
    if (error instanceof PathError) return null;
    throw error;
  }
}
