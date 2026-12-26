// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import { ConfigError, ParseError } from "../errors.ts";
import * as exec from "../exec.ts";
import type { Env } from "../exec.ts";
import { isDir, join } from "../fsx.ts";

/** Only branches created by a VB Harness build run may be merged by "Keep changes". */
export const HARNESS_BRANCH = /^harness\/r\d{8}-\d{6}-[0-9a-f]{4}$/;

export interface KeepResult {
  kept: true;
  branch: string;
  alreadyKept: boolean;
  output: string;
}

const TIMEOUT_SEC = 30;

function emptyHooksDir(cacheDir?: string): string {
  const dir = cacheDir ? join(cacheDir, "no-hooks") : join(os.tmpdir(), "vb-harness-no-hooks");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function git(args: readonly string[], cwd: string, env: Env, noHooks: string): Promise<{ ok: boolean; out: string }> {
  // Neutralize repository hooks (I3): a model-written hook in the build branch must never execute on merge.
  const res = await exec.run(["git", "-c", `core.hooksPath=${noHooks}`, ...args], { cwd, env, timeoutSec: TIMEOUT_SEC, maxOutput: 65_536 });
  return { ok: res.success, out: `${res.stdout}${res.stderr}`.trim() };
}

/**
 * Bring a checked build branch into the user's project after an explicit localhost click.
 * Refuses dirty checkouts, disables git hooks, and aborts cleanly on conflict so the project is never left half-merged.
 */
export async function keepBranch(repo: string, branch: string, env: Env, cacheDir?: string): Promise<KeepResult> {
  if (!HARNESS_BRANCH.test(branch)) throw new ParseError("only a VB Harness build branch can be kept");
  if (!isDir(repo)) throw new ConfigError("this project folder could not be found");

  const noHooks = emptyHooksDir(cacheDir);
  const status = await git(["status", "--porcelain"], repo, env, noHooks);
  if (!status.ok) throw new ConfigError("could not check the project folder before keeping changes");
  if (status.out !== "") {
    throw new ConfigError("your project has unsaved changes — save or commit them first, then click Keep changes again");
  }

  const merge = await git(["merge", "--no-edit", "--no-verify", "--", branch], repo, env, noHooks);
  if (!merge.ok) {
    const aborted = await git(["merge", "--abort"], repo, env, noHooks).catch(() => ({ ok: false, out: "" }));
    const extra = aborted.ok ? "" : " (run `git merge --abort` if git reports an unfinished merge)";
    throw new ConfigError(`could not add the changes automatically${extra}. You can still run: git merge ${branch}`);
  }
  return { kept: true, branch, alreadyKept: /Already up to date/i.test(merge.out), output: merge.out };
}
