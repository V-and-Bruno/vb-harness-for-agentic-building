// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { codeOf } from "./errors.ts";

// Paths use "/" everywhere inside the harness, also on Windows (Node accepts both), so a path that is stored,
// compared or shown looks the same on every system.

/** @returns path with forward slashes on Windows; unchanged elsewhere, where "\" is an ordinary character */
export function slash(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

/** @returns the parts joined with "/" */
export function join(...parts: string[]): string {
  return path.posix.join(...parts.map(slash));
}

/** @returns the absolute path of p, with "/" separators */
export function absolute(p: string): string {
  return slash(path.resolve(p));
}

/** @returns the folder that holds p */
export function dirname(p: string): string {
  return slash(path.dirname(p));
}

/** @returns the last part of p, without ext when given */
export function basename(p: string, ext?: string): string {
  return path.basename(p, ext);
}

/** @returns the real path (symlinks resolved, true letter case on Windows) with "/" separators */
export function realpath(p: string): string {
  return slash(fs.realpathSync.native(p));
}

/** @returns whether p is an existing file, following symlinks */
export function isFile(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** @returns whether p is an existing folder, following symlinks */
export function isDir(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** @returns whether p itself is a symlink, whatever it points to */
export function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false; // below a file: Linux and macOS say so, Windows finds nothing
    throw error;
  }
}

const WAIT = new Int32Array(new SharedArrayBuffer(4));

/** Pause this thread. Only for the few milliseconds another process needs to finish a rename. */
export function pause(ms: number): void {
  Atomics.wait(WAIT, 0, 0, ms);
}

export const SHARING_RETRIES = 100;
export const SHARING_PAUSE_MS = 10;
const SHARING_CODES = new Set(["EACCES", "EPERM", "EBUSY"]);

/**
 * On Windows a rename over a file fails while another process has it open, and opening it fails while the rename is
 * under way: both for a moment. Retry briefly; a lasting failure (a real permission problem) still throws.
 * @throws the last error when it outlasts the retries
 */
export function sharingSafe<T>(action: () => T, sleeper: (ms: number) => void = pause): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (!SHARING_CODES.has(codeOf(error) ?? "") || attempt > SHARING_RETRIES) throw error;
      sleeper(SHARING_PAUSE_MS);
    }
  }
}

/** Atomic write: a unique temporary file next to the target, renamed over it, removed again on failure. */
export function writeAtomic(target: string, content: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    sharingSafe(() => fs.writeFileSync(tmp, content));
    sharingSafe(() => fs.renameSync(tmp, target));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Atomic JSON write (DESIGN.md 10.1). */
export function writeJson(target: string, data: unknown): void {
  writeAtomic(target, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Read a JSON file that another process may be replacing with writeJson. On Windows it can look missing for a moment
 * mid-rename; that is waited for while the rename is visibly under way, and a missing file throws at once.
 * @throws ENOENT, SyntaxError or another system error
 */
export function readJson(target: string, sleeper: (ms: number) => void = pause): unknown {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return JSON.parse(sharingSafe(() => fs.readFileSync(target, "utf8"), sleeper));
    } catch (error) {
      if (codeOf(error) !== "ENOENT" || attempt > SHARING_RETRIES || !renameInProgress(target)) throw error;
      sleeper(SHARING_PAUSE_MS);
    }
  }
}

function renameInProgress(target: string): boolean {
  if (fs.existsSync(target)) return true;
  const prefix = `${path.basename(target)}.`;
  try {
    return fs.readdirSync(path.dirname(target)).some((name) => name.startsWith(prefix) && name.endsWith(".tmp"));
  } catch {
    return false;
  }
}

/** @returns the text of a file, or null when it does not exist */
export function readTextOrNull(target: string): string | null {
  try {
    return sharingSafe(() => fs.readFileSync(target, "utf8"));
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * @param leaveOut asked for each folder, with its relative path; true skips it
 * @returns every file below dir as "/"-separated relative paths, sorted; [] when dir does not exist
 */
export function walk(dir: string, leaveOut: (folder: string) => boolean = () => false): string[] {
  if (!isDir(dir)) return [];
  const out: string[] = [];
  const visit = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) { if (!leaveOut(child)) visit(child); }
      else if (entry.isFile()) out.push(child);
    }
  };
  visit("");
  return out.sort();
}
