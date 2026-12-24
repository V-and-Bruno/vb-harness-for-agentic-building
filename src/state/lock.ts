// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { codeOf } from "../errors.ts";
import { dirname, pause, readTextOrNull } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { isoSeconds } from "../text.ts";

// One process per run (and so per worktree). A lock whose process is gone, or which is older than 15 hours, is stale
// and taken over. A takeover is serialized by a short-lived guard file, and a release checks a random token, so a stale
// handle never deletes a newer holder's lock.

export const STALE_MS = 15 * 60 * 60 * 1000;
const GUARD_STALE_MS = 30_000; // a guard is held for milliseconds; an older one was left by a crash
const BUSY = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

export interface LockOptions {
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
}

/**
 * @param path e.g. runs/<runId>/harness.lock
 * @returns a release function, or null when another live process holds the lock
 */
export function acquireLock(path: string, options: LockOptions = {}): (() => void) | null {
  const { pid = process.pid, alive = isAlive, now = Date.now } = options;
  fs.mkdirSync(dirname(path), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const content = JSON.stringify({ pid, at: isoSeconds(new Date(now())), token });
  const release = (): void => {
    withGuard(`${path}.guard`, 2000, () => {
      if (readHolder(path)?.["token"] === token) fs.rmSync(path, { force: true });
    });
  };
  if (createExclusive(path, content)) return release;
  if (!isStale(path, alive, now)) return null;
  const taken = withGuard(`${path}.guard`, 0, () => {
    if (!isStale(path, alive, now)) return false;
    fs.rmSync(path, { force: true });
    return createExclusive(path, content);
  });
  return taken === true ? release : null;
}

/** @returns whether a process with this id runs (also when it belongs to someone else) */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}

/**
 * Run action while holding a guard file that only one process can create.
 * @param waitMs how long to wait for another holder
 * @returns the action's value, or null when the guard stayed busy
 */
export function withGuard<T>(guard: string, waitMs: number, action: () => T): T | null {
  const deadline = Date.now() + waitMs;
  while (!createExclusive(guard, "")) {
    const stat = fs.statSync(guard, { throwIfNoEntry: false });
    if (stat !== undefined && Date.now() - stat.mtimeMs > GUARD_STALE_MS) fs.rmSync(guard, { force: true });
    else if (Date.now() >= deadline) return null;
    else pause(5);
  }
  try {
    return action();
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

function createExclusive(path: string, content: string): boolean {
  try {
    fs.writeFileSync(path, content, { flag: "wx" });
    return true;
  } catch (error) {
    if (BUSY.has(codeOf(error) ?? "")) return false;
    throw error;
  }
}

function readHolder(path: string): Json | null {
  try {
    const value: unknown = JSON.parse(readTextOrNull(path) ?? "null");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isStale(path: string, alive: (pid: number) => boolean, now: () => number): boolean {
  const pid = readHolder(path)?.["pid"];
  if (typeof pid === "number" && Number.isInteger(pid) && !alive(pid)) return true;
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  return stat === undefined || now() - stat.mtimeMs > STALE_MS;
}
