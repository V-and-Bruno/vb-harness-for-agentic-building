// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { type Config, stackFor } from "./config.ts";
import { ConfigError, GitError, type HarnessError } from "./errors.ts";
import { isFile, join } from "./fsx.ts";
import type { Stack } from "./gates/gate.ts";
import { LOCKFILES, suggestStack, suggestionLines } from "./gates/suggest.ts";
import { missingDirs } from "./project-setup.ts";
import type { Git } from "./repo/git.ts";
import { DIRTY } from "./repo/worktree.ts";
import { asciiCapitalize } from "./text.ts";

/** What stands between a project and a run, and the stack its checks come from. */
export interface Readiness { problems: HarnessError[]; stack: Stack | null }

/**
 * Everything that would stop a run, checked in the user's checkout before a worktree exists, and found together, so
 * fixing one problem never just uncovers the next. Also what `harness doctor` reports.
 * @param top the repository's top-level folder
 */
export async function checkReadiness(config: Config, top: string, git: Git): Promise<Readiness> {
  const problems: HarnessError[] = [];
  let stack: Stack | null = null;
  if ((await git.run(["status", "--porcelain", "--untracked-files=all"], top)).trim() !== "") problems.push(new GitError(DIRTY));
  try {
    stack = detectStack(config, top);
    const missing = dependencyProblem(stack, top);
    if (missing !== null) problems.push(new ConfigError(missing));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    problems.push(error);
  }
  return { problems, stack };
}

/** @throws the problem when there is one, or a ConfigError that lists them all */
export async function requireReady(config: Config, top: string, git: Git): Promise<Stack> {
  const { problems, stack } = await checkReadiness(config, top, git);
  const [first] = problems;
  if (first === undefined && stack !== null) return stack;
  if (first !== undefined && problems.length === 1) throw first;
  throw new ConfigError(`${problems.length} problems stop this run:\n${problems.map((p) => `  - ${p.message}`).join("\n")}`);
}

/**
 * @param project the project's own folder, when root is a run's copy
 * @throws ConfigError when no configured stack matches
 */
export function detectStack(config: Config, root: string, project: string = root): Stack {
  if (config.stack !== "auto") {
    const named = config.stacks.get(config.stack);
    if (named === undefined) throw new ConfigError(`stack ${JSON.stringify(config.stack)} is not configured`);
    return named;
  }
  const found = stackFor(config, root, project);
  if (found === null) throw new ConfigError(noStack(config, root));
  return found;
}

function noStack(config: Config, root: string): string {
  const base = `no configured stack matches this repository (stacks: ${[...config.stacks.keys()].join(", ")})`;
  const found = suggestStack(root);
  if (found === null) return `${base}, and it has no checks the harness knows: add a test, type check or build command, or a stack in config.json`;
  return `${base}. It looks like a ${found.label} project: choose Set up checks in the app, or add them to config.json: ${suggestionLines(found.stack).join("; ")}`;
}

// Without the dependency folders the project's tools are missing, so every gate is skipped and the plan check refuses
// each task that needs one. Nothing is installed here (I10): the message says what to run.
function dependencyProblem(stack: Stack, top: string): string | null {
  const missing = missingDirs(stack, top);
  if (missing.length === 0) return null;
  const locked = [...LOCKFILES].find(([f]) => isFile(join(top, f)))?.[1] ?? "npm";
  const manager = stack.packageManager === "auto" ? locked : stack.packageManager;
  const how = missing.includes("node_modules") ? `run \`${manager} install\` there` : "install the project's dependencies there";
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing in ${top}: the project's dependencies are not installed, ` +
    `so its checks cannot run. ${asciiCapitalize(how)}, then start the run again`;
}
