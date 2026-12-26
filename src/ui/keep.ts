// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ConfigError, ParseError } from "../errors.ts";
import * as exec from "../exec.ts";
import type { Env } from "../exec.ts";
import { isDir } from "../fsx.ts";

/** Only branches created by a VB Harness build run may be merged by "Keep changes". */
export const HARNESS_BRANCH = /^harness\/r\d{8}-\d{6}-[0-9a-f]{4}$/;

export interface KeepResult {
  kept: true;
  branch: string;
  alreadyKept: boolean;
  output: string;
}

const TIMEOUT_SEC = 30;

async function git(args: readonly string[], cwd: string, env: Env): Promise<{ ok: boolean; out: string }> {
  const res = await exec.run(["git", ...args], { cwd, env, timeoutSec: TIMEOUT_SEC, maxOutput: 65_536 });
  return { ok: res.success, out: `${res.stdout}${res.stderr}`.trim() };
}

/**
 * Bring a checked build branch into the user's project after an explicit localhost click.
 * Refuses dirty checkouts and aborts cleanly on conflict so the project is never left half-merged.
 */
export async function keepBranch(repo: string, branch: string, env: Env): Promise<KeepResult> {
  if (!HARNESS_BRANCH.test(branch)) throw new ParseError("only a VB Harness build branch can be kept");
  if (!isDir(repo)) throw new ConfigError("this project folder could not be found");

  const status = await git(["status", "--porcelain"], repo, env);
  if (!status.ok) throw new ConfigError("could not check the project folder before keeping changes");
  if (status.out !== "") {
    throw new ConfigError("your project has unsaved changes — save or commit them first, then click Keep changes again");
  }

  const merge = await git(["merge", "--no-edit", "--", branch], repo, env);
  if (!merge.ok) {
    await git(["merge", "--abort"], repo, env).catch(() => {});
    throw new ConfigError(`could not add the changes automatically (the project changed since this build started). You can still run: git merge ${branch}`);
  }
  return { kept: true, branch, alreadyKept: /Already up to date/i.test(merge.out), output: merge.out };
}
