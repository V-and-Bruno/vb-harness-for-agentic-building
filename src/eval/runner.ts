// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { type Config, parseConfig } from "../config.ts";
import { ConfigError, GitError, HarnessError, ParseError, messageOf } from "../errors.ts";
import type { Env } from "../exec.ts";
import { basename, absolute, dirname, isDir, isFile, join, walk, writeAtomic } from "../fsx.ts";
import { gateEnv } from "../gates/env.ts";
import { Runner } from "../gates/runner.ts";
import { type Json, isObject } from "../parse.ts";
import type { Pipeline, RunResult } from "../pipeline.ts";
import { Git } from "../repo/git.ts";
import { globMatch } from "../repo/glob.ts";
import { resolveInWorktree } from "../repo/paths.ts";
import { Worktree } from "../repo/worktree.ts";
import { allReviews, loadRun } from "../report/sources.ts";
import { RunStore } from "../state/run-store.ts";

/** One eval task: eval/tasks/<id>/ with request.md, repo.ref and hidden/ (DESIGN.md 12). */
export interface EvalTask { id: string; dir: string; request: string; repo: string; commit: string; hidden: string[] }

/** What one task scored under one profile mapping. */
export interface Score {
  task: string; mapping: string; status: string; solved: boolean; noFix: boolean; regressions: number; findings: number; claims: number; fixRounds: number;
  tokens: number; ms: number; roles: Record<string, { tokens: number; ms: number }>; note: string;
}

/**
 * Nobody watches an eval run, so a planner's blocking question gets this reply instead of ending the task unsolved. It
 * adds no information: the plan is still the model's.
 */
export const NO_ONE_TO_ASK = "Nobody can answer during this evaluation. Choose the option that best fits the request and the repository, and continue.";
const MAX_ANSWER_ROUNDS = 2;
const MAPPING = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * @param pattern task folders, e.g. "eval/tasks/*" (a wildcard in the last part only)
 * @param root the eval folder, against which repo.ref paths resolve
 */
export function loadTasks(pattern: string, root: string, env: Env): EvalTask[] {
  const parent = dirname(absolute(pattern));
  const dirs = isDir(parent) ? fs.readdirSync(parent).filter((d) => globMatch(basename(pattern), d) && isDir(join(parent, d))).sort() : [];
  return dirs.map((id) => {
    const dir = join(parent, id);
    const read = (name: string): string => {
      if (!isFile(join(dir, name))) throw new ConfigError(`${id}: ${name} is missing`);
      return fs.readFileSync(join(dir, name), "utf8");
    };
    const [repo, commit, ...more] = read("repo.ref").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
    if (repo === undefined || commit === undefined || more.length > 0) throw new ConfigError(`${id}/repo.ref: expected a path and a commit`);
    return { id, dir, request: read("request.md"), repo: resolveRepo(repo, root, env, id), commit, hidden: walk(join(dir, "hidden")) };
  });
}

function resolveRepo(spec: string, root: string, env: Env, id: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\/|^[\w.-]+@[\w.-]+:/i.test(spec)) throw new ConfigError(`${id}/repo.ref: ${spec} is a remote; clone it yourself and point repo.ref at the local path`);
  const path = spec.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (_, name: string) => {
    const value = env[name];
    if (!value) throw new ConfigError(`${id}/repo.ref: set ${name} to the prepared repository`);
    return value;
  });
  return absolute(/^(?:[A-Za-z]:|\/|\\)/.test(path) ? path : join(root, path));
}

export interface EvalOptions {
  /** the base config, which mappings override */
  raw: Json;
  env: Env;
  /** where each mapping's runs go */
  outDir: string;
  pipelineFor: (config: Config, home: string) => Pipeline;
  /** keep worktrees for inspection */
  keep?: boolean;
}

/**
 * Run the tasks under each profile mapping and score them from the runs' own files. Hidden tests are copied into the
 * worktree only after the run finishes.
 * @param mappings name -> {"roles": {...}, "profiles": {...}}; names starting with "_" are comments
 */
export async function runEval(o: EvalOptions, mappings: Json, tasks: readonly EvalTask[]): Promise<Map<string, Score[]>> {
  const configs = Object.entries(mappings).filter(([name]) => !name.startsWith("_")).map(([name, over]) => {
    if (!isObject(over)) throw new ParseError(`profile map ${JSON.stringify(name)}: expected an object`);
    if (!MAPPING.test(name)) throw new ParseError(`profile map ${JSON.stringify(name)}: invalid name (use letters, digits, '.', '_' or '-')`);
    return [name, parseConfig(merged(o.raw, over), o.env)] as const;
  });
  const out = new Map<string, Score[]>();
  for (const [name, config] of configs) {
    const scores: Score[] = [];
    for (const task of tasks) scores.push(await score(o, name, config, task));
    out.set(name, scores);
  }
  return out;
}

function merged(raw: Json, over: Json): Json {
  const of = (cfg: Json, key: string): Json => (isObject(cfg[key]) ? cfg[key] : {});
  const profiles = { ...of(raw, "profiles") };
  for (const [name, p] of Object.entries(of(over, "profiles"))) profiles[name] = isObject(profiles[name]) && isObject(p) ? { ...profiles[name], ...p } : p;
  return { ...raw, profiles, roles: { ...of(raw, "roles"), ...of(over, "roles") } };
}

async function score(o: EvalOptions, mapping: string, config: Config, task: EvalTask): Promise<Score> {
  const started = performance.now();
  const git = new Git({ env: gateEnv(o.env, config.gateEnvAllow), cacheDir: join(o.outDir, ".cache") });
  try {
    if (task.commit !== "HEAD") {
      const head = (await git.run(["rev-parse", "HEAD"], task.repo)).trim();
      if (!head.startsWith(task.commit)) throw new ConfigError(`repo.ref pins ${task.commit.slice(0, 12)}, the repository is at ${head.slice(0, 12)}`);
    }
    const home = join(o.outDir, mapping);
    const pipeline = o.pipelineFor(config, home);
    let result: RunResult = await pipeline.start({ repo: task.repo, request: task.request });
    let rounds = 0;
    for (; result.status === "waiting" && rounds < MAX_ANSWER_ROUNDS; rounds += 1) result = await pipeline.answer(result.runId, result.questions.map(() => NO_ONE_TO_ASK));
    const store = new RunStore(join(home, "runs"), result.runId);
    const { solved, note } = await hiddenTests(o, config, task, store.readRun(), git);
    return scoreOf(mapping, task, store, result.status, solved, Math.round(performance.now() - started),
      [note, ...(rounds > 0 ? [`questions answered for it: ${rounds}`] : [])].filter((s) => s !== "").join("; "));
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error;
    return { task: task.id, mapping, status: "error", solved: false, noFix: false, regressions: 0, findings: 0, claims: 0, fixRounds: 0, tokens: 0, ms: 0, roles: {},
      note: messageOf(error).replace(/\s+/g, " ").slice(0, 120).replaceAll("|", "/") };
  }
}

// Copy hidden/ into the finished worktree and run the stack's test gate on just those files.
async function hiddenTests(o: EvalOptions, config: Config, task: EvalTask, run: Json, git: Git): Promise<{ solved: boolean; note: string }> {
  const root = String(run["worktree"] ?? "");
  if (!["done", "failed"].includes(String(run["status"])) || !isDir(root)) return { solved: false, note: `run ${String(run["status"])}` };
  try {
    const stack = config.stacks.get(String(run["stack"]));
    const gates = [...(stack?.gates.values() ?? [])].filter((g) => g.scope === "tests");
    const gate = gates.find((g) => g.phase === "task") ?? gates[0];
    if (stack === undefined || gate === undefined) return { solved: false, note: "the stack has no test gate" };
    if (task.hidden.length === 0) return { solved: false, note: "no hidden tests" };
    for (const path of task.hidden) writeAtomic(resolveInWorktree(root, path, stack.protectedPaths), fs.readFileSync(join(task.dir, "hidden", path)));
    const r = await new Runner(root, gateEnv(o.env, config.gateEnvAllow), config.limits.maxGateOutputBytes).run(gate, { tests: task.hidden });
    const solved = r.status === "passed";
    return { solved, note: solved ? "" : r.status === "skipped" && r.reason !== null ? `hidden tests skipped (${r.reason})` : `hidden tests ${r.status}` };
  } finally {
    if (o.keep !== true) await removeWorktree(run, git);
  }
}

async function removeWorktree(run: Json, git: Git): Promise<void> {
  try {
    await new Worktree({ repo: String(run["repo"]), root: String(run["worktree"]), branch: String(run["branch"]), baseSha: String(run["baseSha"]), git }).remove(true);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
  }
}

function scoreOf(mapping: string, task: EvalTask, store: RunStore, status: string, solved: boolean, ms: number, note: string): Score {
  const data = loadRun(store);
  const fixRounds = [...data.states.values()].reduce((n, s) => n + s.fixRounds, 0);
  const reviews = allReviews(data).map(([, r]) => r);
  const findings = reviews.reduce((n, r) => n + r.findings.length, 0);
  // Claims a test could decide: the confirmed ones, and those whose test did not fail.
  const undecided = reviews.flatMap((r) => r.questions).filter((q) => q.reason?.startsWith("confirm.") && q.reason !== "confirm.test_not_writable").length;
  const roles: Score["roles"] = {};
  for (const c of data.calls) {
    const role = (roles[c.role] ??= { tokens: 0, ms: 0 });
    role.tokens += c.tokensIn + c.tokensOut;
    role.ms += c.ms;
  }
  return { task: task.id, mapping, status, solved, noFix: solved && fixRounds === 0, regressions: data.integration.filter((c) => c.verdict === "regressed").length, findings,
    claims: findings + undecided, fixRounds, tokens: Object.values(roles).reduce((n, r) => n + r.tokens, 0), ms, roles, note };
}

/** @returns one markdown table per mapping, then tokens and time per role */
export function evalTable(results: ReadonlyMap<string, readonly Score[]>): string {
  const yes = (b: boolean): string => (b ? "yes" : "no");
  const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;
  return [...results].flatMap(([name, scores]) => {
    const sum = (of: (s: Score) => number): number => scores.reduce((n, s) => n + of(s), 0);
    const claims = sum((s) => s.claims);
    const roles = [...new Set(scores.flatMap((s) => Object.keys(s.roles)))].sort();
    return [`## Mapping: ${name}`, "", "| Task | Solved | Solved without fixes | Regressions | Findings confirmed | Fix rounds | Tokens | Time | Note |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...scores.map((s) => `| ${s.task} | ${yes(s.solved)} | ${yes(s.noFix)} | ${s.regressions} | ${s.findings}/${s.claims} | ${s.fixRounds} | ${s.tokens} | ${seconds(s.ms)} | ${s.note} |`),
      `| **all** | ${sum((s) => Number(s.solved))}/${scores.length} | ${sum((s) => Number(s.noFix))}/${scores.length} | ${sum((s) => s.regressions)} | ` +
        `${claims === 0 ? "-" : `${Math.round((100 * sum((s) => s.findings)) / claims)}%`} | ${sum((s) => s.fixRounds)} | ${sum((s) => s.tokens)} | ${seconds(sum((s) => s.ms))} | |`, "",
      "| Role | Tokens | Time |", "| --- | --- | --- |",
      ...roles.map((r) => `| ${r} | ${sum((s) => s.roles[r]?.tokens ?? 0)} | ${seconds(sum((s) => s.roles[r]?.ms ?? 0))} |`), ""];
  }).join("\n");
}
