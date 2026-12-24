// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { absolute, isDir, isSymlink, join, realpath } from "../fsx.ts";

// Mirrors a git-ignored dependency folder (node_modules) from the user's repository into a worktree, so the project's
// own tools can run there. Files are hard links where the file system allows them (fast, no extra space) and copies
// otherwise; symlinks are recreated, or copied when that is not allowed. The user's folder is only read, and nothing is
// installed (I10). Writes in a worktree always replace a file by renaming a new one over it (writeAtomic), so a hard
// link is never written through to the user's original (I11).

/** Tool caches inside a dependency folder: rebuilt by the tools themselves, and they change while tools run. */
const CACHES = new Set([".vite", ".cache", ".astro", ".turbo"]);

export interface MirrorResult {
  /** how many files were mirrored */
  files: number;
  /** files that could not be: gone, unreadable or a path too long */
  skipped: string[];
}

/**
 * @param from the folder in the user's repository
 * @param to the same folder in the worktree
 * @returns null when there is nothing to mirror or the target already looks complete
 */
export async function mirror(from: string, to: string): Promise<MirrorResult | null> {
  if (!isDir(from) || isSymlink(from)) return null;
  if (fs.existsSync(to) && (!isDir(to) || isSymlink(to) || !isIncomplete(from, to))) return null;
  const base = absolute(from);
  const result: MirrorResult = { files: 0, skipped: [] };
  const visit = async (rel: string): Promise<void> => {
    const source = rel === "" ? base : join(base, rel);
    const target = rel === "" ? to : join(to, rel);
    let entries: fs.Dirent[];
    try {
      await fs.promises.mkdir(target, { recursive: true });
      entries = await fs.promises.readdir(source, { withFileTypes: true });
    } catch {
      result.skipped.push(rel);
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!CACHES.has(entry.name)) await visit(child);
        return;
      }
      const [src, dest] = [join(base, child), join(to, child)];
      try {
        if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) return;
        if (entry.isSymbolicLink()) await relink(src, dest);
        else if (entry.isFile()) await hardLink(src, dest);
        else return;
        result.files += 1;
      } catch {
        result.skipped.push(child);
      }
    }));
  };
  await visit("");
  return result;
}

// A quick top-level check for an empty or partly mirrored folder.
function isIncomplete(from: string, to: string): boolean {
  try {
    const have = new Set(fs.readdirSync(to));
    return have.size === 0 || fs.readdirSync(from).some((name) => !CACHES.has(name) && !have.has(name));
  } catch {
    return false;
  }
}

async function hardLink(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.link(src, dest);
  } catch {
    await fs.promises.cp(src, dest, { preserveTimestamps: true });
  }
}

async function relink(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.symlink(await fs.promises.readlink(src), dest);
  } catch {
    await fs.promises.cp(realpath(src), dest, { recursive: true });
  }
}
