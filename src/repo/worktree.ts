// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { GitError, PathError, messageOf } from "../errors.ts";
import { absolute, basename, dirname, isDir, isFile, isSymlink, join, realpath } from "../fsx.ts";
import { linesOf } from "../text.ts";
import { parseDiff } from "./diff.ts";
import type { Git } from "./git.ts";
import { resolveInWorktree } from "./paths.ts";

export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** @returns the branch a run works on */
export const branchOf = (runId: string): string => `harness/${runId}`;
export const DIRTY = "the repository has uncommitted changes; commit or stash them first";
const STATUS = ["status", "--porcelain", "--untracked-files=all"];

export interface WorktreeParts {
  /** the user's repository (top level) */
  repo: string;
  /** the worktree folder (real path) */
  root: string;
  /** e.g. "harness/r7" */
  branch: string;
  /** HEAD of the repository when the run started */
  baseSha: string;
  git: Git;
}

/**
 * @param repo a path inside the user's repository
 * @returns the repository's top-level folder
 * @throws GitError when repo is not a folder or not in a git repository
 */
export async function topLevel(repo: string, git: Git): Promise<string> {
  try {
    if (!isDir(repo)) throw new GitError(`${basename(repo)}: not a directory`);
    return (await git.run(["rev-parse", "--show-toplevel"], repo)).trim();
  } catch (error) {
    if (error instanceof GitError) throw new GitError(`not a git repository (${error.message})`);
    throw error;
  }
}

/**
 * The run's own git worktree on branch harness/<runId>. The user's checkout is never modified (I11): every write and
 * every commit happens here.
 */
export class Worktree {
  readonly repo: string;
  readonly root: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly #git: Git;

  /** Reattach to an existing worktree (resume). */
  constructor({ repo, root, branch, baseSha, git }: WorktreeParts) {
    this.repo = repo;
    this.root = root;
    this.branch = branch;
    this.baseSha = baseSha;
    this.#git = git;
  }

  /**
   * Create <workspaces>/<runId> on a new branch harness/<runId> from HEAD. Workspaces live in the harness's own folder,
   * never next to or inside the user's repository.
   * @param checkedTop the repository's top-level folder, when the caller just found it and saw no uncommitted changes
   * @throws GitError when repo is not a git repository, has uncommitted changes, or the worktree exists
   * @throws TypeError on a malformed run id
   */
  static async create({ repo, runId, git, workspaces, checkedTop }: { repo: string; runId: string; git: Git; workspaces: string; checkedTop?: string }): Promise<Worktree> {
    if (!RUN_ID.test(runId)) {
      throw new TypeError(`run id ${JSON.stringify(runId)}: expected 1-64 characters starting with a letter or digit (letters, digits, - or _)`);
    }
    const top = checkedTop ?? await topLevel(repo, git);
    if (checkedTop === undefined && (await git.run(STATUS, top)).trim() !== "") throw new GitError(DIRTY);
    const baseSha = (await git.run(["rev-parse", "HEAD"], top)).trim();
    const dir = join(absolute(workspaces), runId);
    fs.mkdirSync(dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) throw new GitError(`worktree for run ${runId} already exists`);
    const branch = branchOf(runId);
    try {
      await git.run(["worktree", "add", "-b", branch, dir, "HEAD"], top);
    } catch (error) {
      if (error instanceof GitError && /GIT_DIR.*too big|Filename too long/i.test(error.message)) {
        throw new GitError(`${error.message} (move config.json to a shorter folder path so workspaces/${runId} fits Windows path limits)`);
      }
      throw error;
    }
    return new Worktree({ repo: top, root: realpath(dir), branch, baseSha, git });
  }

  /** @returns the current HEAD sha */
  async head(): Promise<string> { return (await this.#git.run(["rev-parse", "HEAD"], this.root)).trim(); }

  /** @returns the subject line of the last commit */
  async headSubject(): Promise<string> { return (await this.#git.run(["log", "-1", "--format=%s"], this.root)).trim(); }

  /** @returns the full message of the last commit */
  async headMessage(): Promise<string> { return (await this.#git.run(["log", "-1", "--format=%B"], this.root)).trim(); }

  /** @returns repository-relative paths changed or untracked in the worktree */
  async changedFiles(): Promise<string[]> { return (await this.#status()).map((e) => e.path); }

  /** @returns the files git tracks here */
  async trackedFiles(): Promise<string[]> { return (await this.#git.run(["ls-files", "-z", "--cached"], this.root)).split("\0").filter((f) => f !== ""); }

  /** @returns whether the worktree has uncommitted changes or untracked files */
  async isDirty(): Promise<boolean> { return (await this.#git.run(STATUS, this.root)).trim() !== ""; }

  /** Stage everything and commit. @returns the new sha. @throws GitError also when there is nothing to commit */
  async commit(message: string): Promise<string> {
    await this.#git.run(["add", "-A"], this.root);
    await this.#git.run(["commit", "--no-verify", "--no-gpg-sign", "-m", message], this.root);
    return this.head();
  }

  /**
   * Put the worktree back to its last commit: index unstaged, tracked files restored, untracked files removed, and the
   * given created files deleted even when .gitignore hides them from git clean.
   */
  async revert(created: readonly string[] = []): Promise<void> {
    await this.#git.run(["reset", "-q", "HEAD", "--"], this.root);
    await this.#git.run(["checkout", "--", "."], this.root);
    await this.#git.run(["clean", "-fd"], this.root);
    for (const rel of created) {
      const full = resolveInWorktree(this.root, rel);
      if (isFile(full)) fs.rmSync(full, { force: true });
    }
  }

  /** @returns uncommitted changes as a patch: tracked changes plus untracked files as new-file diffs */
  async patch(context = 3): Promise<string> {
    const parts = [await this.#git.run(["diff", `-U${context}`, "HEAD"], this.root)];
    for (const e of await this.#status()) {
      if (e.code === "??") parts.push(await this.#newFilePatch(e.path, context));
    }
    return parts.join("");
  }

  /** @returns everything the run committed, from the base commit to HEAD */
  async rangePatch(context = 3): Promise<string> { return this.#git.run(["diff", `-U${context}`, `${this.baseSha}..HEAD`], this.root); }

  /** @returns a text file as the last commit has it, read from its diff with every line; null when it is not in there */
  async committed(rel: string): Promise<string | null> {
    const file = parseDiff(await this.#git.run(["diff", "-U1000000", "HEAD", "--", `:(literal)${rel}`], this.root))[0];
    if (file === undefined) return (await this.trackedFiles()).includes(rel) ? fs.readFileSync(resolveInWorktree(this.root, rel), "utf8") : null;
    return file.added ? null : file.lines.filter((l) => l.kind === " " || l.kind === "-").map((l) => l.text).join("\n");
  }

  /** Remove the worktree folder; the branch and its commits stay. @param force also with uncommitted changes */
  async remove(force = false): Promise<void> {
    await this.#git.run(["worktree", "remove", ...(force ? ["--force"] : []), this.root], this.repo);
  }

  async #status(): Promise<{ code: string; path: string }[]> {
    const entries = (await this.#git.run(["status", "--porcelain", "-z", "--untracked-files=all"], this.root)).split("\0");
    const out: { code: string; path: string }[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i] ?? "";
      if (e.length < 4) continue;
      out.push({ code: e.slice(0, 2), path: e.slice(3) });
      if (e.startsWith("R") || e.startsWith("C")) i += 1; // a rename or copy is followed by its old path
    }
    return out;
  }

  // A diff for an untracked text file, built here to spare one git process per file; git itself does the rest.
  async #newFilePatch(rel: string, context: number): Promise<string> {
    let full: string;
    try {
      full = resolveInWorktree(this.root, rel);
    } catch (error) {
      if (error instanceof PathError) return "";
      throw error;
    }
    const byGit = (): Promise<string> =>
      this.#git.run(["diff", "--no-index", `-U${context}`, "--", "/dev/null", rel], this.root, [0, 1]);
    if (isSymlink(full)) return byGit();
    if (!fs.existsSync(full)) return "";
    if (!isFile(full)) return byGit();
    const data = fs.readFileSync(full);
    const head = `diff --git a/${rel} b/${rel}\nnew file mode `;
    if (data.includes(0)) return `${head}100644\nBinary files /dev/null and b/${rel} differ\n`;
    if (!isUtf8(data)) return byGit();
    const text = data.toString("utf8");
    const lines = linesOf(text);
    const mode = process.platform !== "win32" && (fs.statSync(full).mode & 0o111) !== 0 ? "100755" : "100644";
    const body = lines.map((l) => `+${l}\n`).join("") + (text === "" || text.endsWith("\n") ? "" : "\\ No newline at end of file\n");
    return `${head}${mode}\n--- /dev/null\n+++ b/${rel}\n${lines.length === 0 ? "" : `@@ -0,0 +1,${lines.length} @@\n${body}`}`;
  }
}

/** @returns a one-line reason why a repository cannot be used, for a message */
export function gitProblem(error: unknown): string {
  return messageOf(error).split("\n")[0] ?? "";
}
