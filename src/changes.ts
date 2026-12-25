// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, ParseError, PathError } from "./errors.ts";
import { isFile, writeAtomic } from "./fsx.ts";
import { compareGate, isOkComparison, runBaseline } from "./gates/baseline.ts";
import type { Setup } from "./intake.ts";
import type { Json } from "./parse.ts";
import { type DiffFile, parseDiff } from "./repo/diff.ts";
import { normalizePath, resolveInWorktree } from "./repo/paths.ts";
import { isoSeconds } from "./text.ts";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIFF_LINES = 2000;
/** While a run is in one of these, its worktree is still. */
const SETTLED = ["done", "failed", "stopped"];

export interface FileChange {
  path: string;
  oldPath: string | null;
  kind: "added" | "deleted" | "renamed" | "changed" | "binary";
  added: number;
  removed: number;
  lines: DiffFile["lines"];
  /** lines left out of a very long diff */
  hidden: number;
}
/** version changes with the text, so a save never overwrites something newer. */
export interface OpenFile { path: string; text: string; version: string }
export interface CheckLine { gate: string; ok: boolean; verdict: string; first: string | null }

/**
 * What a run changed, for the app: the diff, the files, and the user's own edits. Everything happens in the run's own
 * worktree, on its own branch: an edit becomes a commit there, and the user's checkout is never touched (I11). The user
 * brings the branch into the project; the harness never merges (I4).
 */
export class Changes {
  readonly #setup: Setup;

  /** @param setup the run, as reattach() gives it */
  constructor(setup: Setup) {
    this.#setup = setup;
  }

  /** @returns everything the branch changes, from the commit the run started on */
  async diff(): Promise<FileChange[]> {
    return parseDiff(await this.#setup.worktree.rangePatch()).map((f) => ({
      path: f.path, oldPath: f.oldPath !== null && f.oldPath !== f.path && !f.added ? f.oldPath : null,
      kind: f.binary ? "binary" : f.added ? "added" : f.deleted ? "deleted" : f.oldPath !== null && f.oldPath !== f.path ? "renamed" : "changed",
      added: f.lines.filter((l) => l.kind === "+").length, removed: f.lines.filter((l) => l.kind === "-").length,
      lines: f.lines.slice(0, MAX_DIFF_LINES), hidden: Math.max(0, f.lines.length - MAX_DIFF_LINES),
    }));
  }

  /** @returns every file of the branch, in order */
  async files(): Promise<string[]> { return (await this.#setup.worktree.trackedFiles()).sort(); }

  /** @throws PathError for a path outside the branch, ParseError for a file that is not text or too large */
  async read(given: unknown): Promise<OpenFile> {
    const { path, text } = await this.#load(given);
    return { path, text, version: versionOf(text) };
  }

  /**
   * Save the user's edit as a commit on the run's branch.
   * @param version of the text the edit started from
   * @throws ConfigError while the run is going, or when the file has changed since; PathError for a protected file
   */
  async save(given: unknown, text: unknown, version: unknown): Promise<OpenFile> {
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ParseError("the text is missing or too large");
    const { worktree, store, stack } = this.#setup;
    await this.#mustBeStill();
    const file = await this.#load(given);
    if (versionOf(file.text) !== version) throw new ConfigError(`${file.path} has changed since you opened it: open it again`);
    const saved = file.text.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text; // a browser's text box has only \n
    if (saved !== file.text) {
      writeAtomic(resolveInWorktree(worktree.root, file.path, stack.protectedPaths), saved);
      const commit = await worktree.commit(`edit: ${file.path}\n\nEdited by hand in the app.`);
      const { edits } = store.readRun();
      store.updateRun({ edits: [...(Array.isArray(edits) ? edits : []), { path: file.path, commit, at: isoSeconds(new Date()) }], editChecks: null });
    }
    return { path: file.path, text: saved, version: versionOf(saved) };
  }

  /** Run the project's checks on the branch as it is now, compared with before the run. */
  async check(): Promise<CheckLine[]> {
    await this.#mustBeStill();
    const { worktree, store, stack, runner, baseline } = this.#setup;
    const results = await runBaseline(runner, stack.gates);
    const lines = [...results.values()].map((r): CheckLine => {
      const c = compareGate(r, baseline.get(r.gate));
      return { gate: r.gate, ok: isOkComparison(c), verdict: c.verdict, first: c.newDiagnostics[0]?.message.split("\n", 1)[0] ?? r.reason };
    });
    if (await worktree.isDirty()) await worktree.revert(); // what a check left behind is not the user's edit
    store.updateRun({ editChecks: { at: isoSeconds(new Date()), gates: lines } as Json });
    return lines;
  }

  async #load(given: unknown): Promise<{ path: string; text: string }> {
    const path = normalizePath(given);
    const { worktree } = this.#setup;
    // Only files of the branch: a worktree also holds the project's linked dependencies.
    if (!(await worktree.trackedFiles()).includes(path)) throw new PathError(`${path} is not a file of this build`, "edit.outside_worktree");
    const full = resolveInWorktree(worktree.root, path);
    if (!isFile(full)) throw new ParseError(`${path} is not a file`);
    if (fs.statSync(full).size > MAX_FILE_BYTES) throw new ParseError(`${path} is too large to open here`);
    try {
      return { path, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(full)) };
    } catch {
      throw new ParseError(`${path} is not a text file`);
    }
  }

  async #mustBeStill(): Promise<void> {
    const status = String(this.#setup.store.readRun()["status"]);
    if (!SETTLED.includes(status)) throw new ConfigError("the build is still going: wait for it, or stop it first");
    if (await this.#setup.worktree.isDirty()) throw new ConfigError("the build stopped in the middle of a piece: resume it first, so nothing half done is saved");
  }
}

function versionOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
