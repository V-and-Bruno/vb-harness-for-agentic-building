// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import { CommandNotFoundError, GitError } from "../errors.ts";
import * as exec from "../exec.ts";
import type { Env } from "../exec.ts";
import { join } from "../fsx.ts";
import { clip } from "../text.ts";

export const CLONE_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~%/+-]+$/;
const CLONE_DEST = /^projects\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Remote-touching options that no allowed subcommand may carry. */
const FORBIDDEN_ARGS = /^--(?:exec|upload-pack|receive-pack|output|ext-diff|textconv)\b/;

const none = (rest: readonly string[]): boolean => rest.length === 0;
const any = (): boolean => true;

/** Each rule: the first words of the argv, and a check on the rest. */
const ALLOWED: readonly (readonly [readonly string[], (rest: readonly string[]) => boolean])[] = [
  // a run's worktree on its own branch, or a detached copy of HEAD (the app's Preview of a project)
  [["worktree", "add"], (r) => (r.length === 4 && r[0] === "-b" && r[3] === "HEAD") || (r.length === 3 && r[0] === "--detach" && r[2] === "HEAD")],
  [["worktree", "remove"], (r) => r.length === 1 || (r.length === 2 && r[0] === "--force")],
  [["status"], (r) => r.every((a) => a.startsWith("-"))],
  [["diff"], any],
  [["add", "-A"], none],
  [["commit", "--no-verify"], (r) => (r.length === 2 && r[0] === "-m") || (r.length === 3 && r[0] === "--no-gpg-sign" && r[1] === "-m")],
  [["reset", "-q", "HEAD", "--"], none],
  [["checkout", "--", "."], none],
  [["clean", "-fd"], none],
  [["rev-parse"], any],
  [["log"], any],
  // the files git tracks: all Chat may read of a project
  [["ls-files", "-z", "--cached"], none],
  // For the app's project picker (docs/decisions.md): a shallow https clone into projects/<name> (a download, after the
  // user confirms it), and a new repository for a new project. Nothing here writes to a remote.
  [["clone", "--depth", "1", "--"], (r) => r.length === 2 && CLONE_URL.test(r[0] ?? "") && CLONE_DEST.test(r[1] ?? "")],
  [["init", "-q", "-b", "main"], none],
];

/** @returns whether the harness may run git with these arguments (DESIGN.md 9.2) */
export function gitAllowed(args: readonly string[]): boolean {
  if (args.some((a) => FORBIDDEN_ARGS.test(a))) return false;
  return ALLOWED.some(([head, restOk]) => head.every((word, i) => args[i] === word) && restOk(args.slice(head.length)));
}

export interface GitOptions {
  /** child environment (scrubbed, see gates/env.ts) */
  env: Env;
  /** seconds per git command */
  timeoutSec?: number;
  /** .cache/, which holds the empty hooks folder; the system's temp folder when absent */
  cacheDir?: string | null;
}

const FATAL = 128;
/**
 * Run a commit as whoever git is set up for. On a computer where nobody told git a name yet, git refuses; then it is
 * tried once more as this computer's user, so a first build does not fail at its last step.
 */
export async function asSomeone(isCommit: boolean, env: Env, run: (env: Env) => Promise<exec.ExecResult>): Promise<exec.ExecResult> {
  const first = await run(env);
  if (!isCommit || first.exitCode !== FATAL || env["GIT_AUTHOR_EMAIL"] !== undefined) return first;
  const name = env["USERNAME"] || env["USER"] || os.userInfo().username;
  const email = `${name.replace(/[^\w.-]+/g, ".")}@localhost`;
  return run({ ...env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
}

/**
 * The only way the harness runs git: argv, checked against the allowlist. Nothing here can push, fetch, pull, merge or
 * write to a remote (I4); the one download is the confirmed shallow clone of a new project.
 */
export class Git {
  readonly #env: Env;
  readonly #timeoutSec: number;
  readonly #hooksDir: string;
  #hooksChecked = false;

  constructor({ env, timeoutSec = 120, cacheDir = null }: GitOptions) {
    this.#env = env;
    this.#timeoutSec = timeoutSec;
    this.#hooksDir = join(cacheDir ?? join(os.tmpdir(), "vb-harness"), "no-hooks");
  }

  /**
   * @param args git arguments, without "git"
   * @param cwd repository or worktree folder
   * @param okCodes exit codes that count as success
   * @returns stdout
   * @throws GitError when the command is not allowed or fails
   */
  async run(args: readonly string[], cwd: string, okCodes: readonly number[] = [0]): Promise<string> {
    if (!gitAllowed(args)) throw new GitError(`git command not allowed: ${JSON.stringify(args.slice(0, 3))}`);
    let r: exec.ExecResult;
    try {
      r = await asSomeone(args[0] === "commit", this.#env, (env) => exec.run(["git", "-c", `core.hooksPath=${this.#emptyHooksDir()}`, ...args],
        { cwd, env, timeoutSec: this.#timeoutSec, maxOutput: 16 * 1024 * 1024 }));
    } catch (error) {
      if (error instanceof CommandNotFoundError) throw new GitError(`git is not available: ${error.message}`);
      throw error;
    }
    if (!r.timedOut && r.exitCode !== null && okCodes.includes(r.exitCode)) return r.stdout;
    const why = clip(r.stderr.trim().split("\n").slice(-3).join("\n").trim(), 300);
    throw new GitError(`git ${args.slice(0, 2).join(" ")} failed (${r.timedOut ? "timeout" : `exit ${r.exitCode}`}): ${why}`);
  }

  // Every git command runs with hooks pointed at an empty folder: a repository's hooks (or ones a model wrote, such as
  // .husky/pre-commit) never run (I3). Commits also pass --no-verify.
  #emptyHooksDir(): string {
    if (!this.#hooksChecked) {
      fs.mkdirSync(this.#hooksDir, { recursive: true });
      if (fs.readdirSync(this.#hooksDir).length > 0) throw new GitError(`${this.#hooksDir} must be empty: it disables git hooks`);
      this.#hooksChecked = true;
    }
    return this.#hooksDir;
  }
}
