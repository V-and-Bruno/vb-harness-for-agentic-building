// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import type { Config } from "./config.ts";
import { ConfigError, GitError } from "./errors.ts";
import type { Env } from "./exec.ts";
import { dirname, isDir, join } from "./fsx.ts";
import { type Results, loadBaseline, probeTouched, runBaseline, saveBaseline } from "./gates/baseline.ts";
import { gateEnv } from "./gates/env.ts";
import type { Stack } from "./gates/gate.ts";
import { NEEDS, Runner } from "./gates/runner.ts";
import { type Client, taskOfLabel } from "./model/client.ts";
import { packagesFrom } from "./project-setup.ts";
import { requireReady } from "./readiness.ts";
import { Git } from "./repo/git.ts";
import { mirror } from "./repo/mirror.ts";
import { Worktree, topLevel } from "./repo/worktree.ts";
import { Events, type Stage } from "./state/events.ts";
import { isScoot } from "./scoot/stack.ts";
import { ScootTools } from "./scoot/tools.ts";
import type { RunStore } from "./state/run-store.ts";
import type { Role } from "./model/profiles.ts";

/** What a run works with, from intake or from picking a run up again. */
export interface Setup {
  worktree: Worktree;
  stack: Stack;
  runner: Runner;
  baseline: Results;
  events: Events;
  store: RunStore;
}

export interface SetupOptions {
  config: Config;
  store: RunStore;
  /** the process environment */
  env: Env;
  /** .cache/ */
  cacheDir: string;
}

/** The stage each role's discarded replies are counted under (DESIGN.md 10.3). */
const DISCARD_STAGE: Readonly<Record<Role, Stage>> = {
  planner: "plan", implementer: "task.implement", fixer: "task.fix", reviewer: "review.discover", verifier: "review.verify", summarizer: "map",
  rescuer: "task.implement", tester: "task.implement",
};

/** Connect a client's discarded replies to the run's event log, so the report counts them. */
export function observe(client: Client, events: Events): Client {
  client.onDiscard = ({ role, label, reason, message }) => {
    const task = taskOfLabel(label);
    events.emit(DISCARD_STAGE[role], "rejected", { subject: label, reason, detail: message.slice(0, 300), ...(task === null ? {} : { task }) });
  };
  return client;
}

/**
 * Intake (DESIGN.md 5.1): a clean repository, a worktree, the stack and the baseline of its checks.
 * @throws GitError on a dirty or missing repository
 * @throws ConfigError when no configured stack matches the repository, or its dependencies are not installed
 */
export async function intake({ config, store, env: parent, cacheDir, repo }: SetupOptions & { repo: string }): Promise<Setup> {
  const events = new Events(store.eventsPath, store.runId);
  events.emit("intake", "stage_started");
  const env = gateEnv(parent, config.gateEnvAllow);
  const git = new Git({ env, cacheDir });
  const checkedTop = await topLevel(repo, git);
  const stack = await requireReady(config, checkedTop, git);
  const worktree = await Worktree.create({ repo, runId: store.runId, git, checkedTop, workspaces: join(dirname(dirname(store.dir)), "workspaces") });
  try {
    for (const dir of stack.dependencyDirs) {
      const linked = await mirror(join(worktree.repo, dir), join(worktree.root, dir));
      if (linked === null) continue;
      const { files, skipped } = linked;
      events.emit("intake", "accepted", { subject: dir, detail: `${files} files linked into the worktree${skipped.length === 0 ? "" : `; ${skipped.length} could not be linked (first: ${skipped[0]})`}`.slice(0, 300) });
    }
    const runner = new Runner(worktree.root, env, config.limits.maxGateOutputBytes);
    if (isScoot(stack)) await new ScootTools({ root: worktree.root, runner, protectedPaths: stack.protectedPaths }).makeSecret();
    const baseline = new Map([...(await runBaseline(runner, stack.gates)), ...(await probeTouched(runner, stack.gates, worktree.root))]);
    // A gate configured to change files (a formatter with --write) changed the trial run's file: undo it, so no task
    // starts from, or commits, an edit nobody asked for.
    if (await worktree.isDirty()) {
      await worktree.revert();
      events.emit("intake", "retried", { subject: "trial runs", detail: "a gate changed files during its trial run; the change was undone" });
    }
    saveBaseline(store.baselinePath, baseline);
    for (const r of baseline.values()) {
      if (r.status === "skipped") events.emit("intake", "rejected", { subject: r.gate, reason: `gate.skipped:${r.gate}`, detail: (r.reason ?? "").slice(0, 300) });
    }
    requireTools(baseline, store, worktree);
    store.updateRun({ status: "planning", repo: worktree.repo, worktree: worktree.root, branch: worktree.branch, baseSha: worktree.baseSha, stack: stack.name,
      baselineFailing: alreadyFailing(stack, baseline, events) });
    events.emit("intake", "stage_finished", { detail: `stack ${stack.name}, base ${worktree.baseSha.slice(0, 12)}` });
    return { worktree, stack, runner, baseline, events, store };
  } catch (error) {
    await discard(worktree);
    throw error;
  }
}

/** Remove a run's worktree; one that git cannot remove is left alone. */
export async function discard(worktree: Worktree): Promise<void> {
  try {
    await worktree.remove(true);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
  }
}

// Blocking gates that already fail before the run. Tasks are still judged only on new problems, but a field run planned
// and implemented on a red type check, so every task's gate output was noisy: say so up front.
function alreadyFailing(stack: Stack, baseline: Results, events: Events): string[] {
  const red = [...baseline.values()].filter((r) => (r.status === "failed" || r.status === "timeout") && stack.gates.get(r.gate)?.blocking !== false);
  for (const { gate, status, diagnostics } of red) {
    events.emit("intake", "rejected", { subject: gate, reason: `gate.${status}:${gate}`,
      detail: `fails before the run (${diagnostics.length} problems): tasks are judged only on new problems, but fix the baseline first if you can` });
  }
  return red.map((r) => r.gate);
}

// A check whose tool asked for packages cannot prove anything, and a run on it would plan around a missing check. Stop,
// record what is needed so the app can offer to install it, and say so in words.
function requireTools(baseline: Results, store: RunStore, worktree: Worktree): void {
  const packages = packagesFrom([...baseline.values()].map((r) => r.reason));
  if (packages.length === 0) return;
  const gates = [...baseline.values()].filter((r) => r.reason?.startsWith(NEEDS)).map((r) => r.gate);
  store.updateRun({ repo: worktree.repo, setupNeeds: { packages } });
  throw new ConfigError(`${gates.join(", ")} cannot run yet: the project needs ${packages.join(", ")} installed. ` +
    `Install ${packages.length === 1 ? "it" : "them"} (Fix in the app), then build again.`);
}

/**
 * Pick up a run started earlier (resume and answer): its worktree, stack, baseline and event log.
 * @throws ConfigError when the run or its worktree is gone
 */
export function reattach({ config, store, env: parent, cacheDir }: SetupOptions): Setup {
  const run = store.readRun();
  const text = (key: string): string => (typeof run[key] === "string" ? run[key] : "");
  if (Object.keys(run).length === 0) throw new ConfigError(`no run ${store.runId}`);
  const root = text("worktree");
  if (root === "" || !isDir(root)) throw new ConfigError(`the worktree of run ${store.runId} is gone (${root})`);
  const env = gateEnv(parent, config.gateEnvAllow);
  const stack = config.stacks.get(text("stack"));
  if (stack === undefined) throw new ConfigError(`stack ${text("stack")} is no longer configured`);
  return {
    stack, store, events: new Events(store.eventsPath, store.runId), baseline: fs.existsSync(store.baselinePath) ? loadBaseline(store.baselinePath) : new Map(),
    worktree: new Worktree({ repo: text("repo"), root, branch: text("branch"), baseSha: text("baseSha"), git: new Git({ env, cacheDir }) }),
    runner: new Runner(root, env, config.limits.maxGateOutputBytes),
  };
}
