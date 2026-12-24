// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as process from "node:process";
import { type Config, loadConfig } from "./config.ts";
import { ConfigError, GitError, ParseError } from "./errors.ts";
import { type Env, envLookup, resolveExecutable } from "./exec.ts";
import { basename, dirname, isDir, isFile, join } from "./fsx.ts";
import { gateEnv } from "./gates/env.ts";
import { type Gate, baselineArgv, danglingTestsOption } from "./gates/gate.ts";
import { Gateway } from "./model/gateway.ts";
import { Http, type HttpLike } from "./model/http.ts";
import { EMBEDDING_ID } from "./model/probe.ts";
import type { Profile } from "./model/profiles.ts";
import { Assistants, toolOf } from "./providers/assistants.ts";
import { detectCustom } from "./providers/detect.ts";
import { checkReadiness } from "./readiness.ts";
import { Git } from "./repo/git.ts";
import { topLevel } from "./repo/worktree.ts";
import { sameName } from "./text.ts";

/** One check of the setup. */
export interface Check {
  area: "node" | "git" | "config" | "model" | "repository" | "gate";
  /** false for a problem */
  ok: boolean;
  /** what was found */
  detail: string;
  /** what to do, or null */
  fix: string | null;
  /** the command of a project check */
  command?: string;
}

/** The first Node release that runs TypeScript sources and has everything the harness uses. */
const MIN_NODE = "22.18.0";

const good = (area: Check["area"], detail: string): Check => ({ area, ok: true, detail, fix: null });
const bad = (area: Check["area"], detail: string, fix: string | null): Check => ({ area, ok: false, detail, fix });

/**
 * harness doctor and the app's Check setup: every reason a run would not start, found in one pass, each with what to
 * do. Nothing is written, installed or started, and no model is asked to generate. Keys are never read into the output,
 * only whether the named variable is set (I12).
 * @param o.repo the repository to check, or null to skip those checks
 * @returns in a stable order: tools, config, models, repository, gates
 */
export async function checkSetup(o: { configPath: string; env: Env; repo?: string | null; http?: HttpLike; nodeVersion?: string }): Promise<Check[]> {
  const { configPath, env, repo = null, http = new Gateway(new Http(), new Assistants({ env, dir: join(dirname(configPath), ".cache") })), nodeVersion = process.versions.node } = o;
  const git = resolveExecutable("git", { path: envLookup(env, "PATH"), pathext: envLookup(env, "PATHEXT") });
  const out = [
    isAtLeast(nodeVersion, MIN_NODE) ? good("node", `Node.js ${nodeVersion}`) : bad("node", `Node.js ${nodeVersion}`, `install Node.js ${MIN_NODE} or newer`),
    git === null ? bad("git", "git was not found on PATH", "install git") : good("git", `git found (${git})`),
  ];
  let config: Config;
  try {
    config = loadConfig(configPath, env);
  } catch (error) {
    if (!(error instanceof ParseError || error instanceof ConfigError)) throw error;
    return [...out, bad("config", error.message, "run `harness init`, or fix the file")];
  }
  out.push(good("config", basename(configPath)), ...(await checkModels(config, env, http, basename(configPath))));
  if (repo !== null) out.push(...(await checkRepository(config, repo, env)));
  return out;
}

export function isReady(checks: readonly Check[]): boolean {
  return checks.every((c) => c.ok);
}

function isAtLeast(version: string, min: string): boolean {
  const [a, b] = [version, min].map((v) => v.split(".").map((n) => Number.parseInt(n, 10)));
  for (let i = 0; i < 3; i += 1) {
    const d = (a?.[i] ?? 0) - (b?.[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

// Each profile a role uses, and every fallback of one: its server answers, the model is there, the key is set.
async function checkModels(config: Config, env: Env, http: HttpLike, file: string): Promise<Check[]> {
  const who = new Map<string, string>();
  const roles = Object.entries(config.roles);
  for (const name of new Set(roles.map(([, n]) => n))) {
    who.set(name, `${name} (${roles.filter(([, n]) => n === name).map(([role]) => role).join(", ")})`);
  }
  for (const name of who.keys()) { // grows while it is walked: a fallback may have a fallback
    const fallback = config.profiles.get(name)?.fallback;
    if (fallback && !who.has(fallback)) {
      const users = [...config.profiles.values()].filter((p) => p.fallback === fallback && who.has(p.name)).map((p) => p.name);
      who.set(fallback, `${fallback} (fallback for ${users.join(", ")})`);
    }
  }
  return Promise.all([...who].map(async ([name, label]) => {
    const profile = config.profiles.get(name);
    if (profile === undefined) return bad("model", `${label}: no such profile`, `fix roles in ${file}`);
    const key = profile.apiKeyEnv === null ? undefined : envLookup(env, profile.apiKeyEnv);
    if (profile.apiKeyEnv !== null && !key) return bad("model", `${label}: ${profile.apiKeyEnv} is not set`, `set the environment variable ${profile.apiKeyEnv} to the server's key`);
    return checkModel(profile, label, key, http, file);
  }));
}

async function checkModel(profile: Profile, who: string, key: string | undefined, http: HttpLike, file: string): Promise<Check> {
  const { baseUrl, model } = profile;
  const found = await detectCustom(http, baseUrl, key);
  if (!found.up) {
    const wrongPath = /HTTP 404|unexpected response/i.test(found.error ?? "") && !baseUrl.endsWith("/v1");
    return bad("model", `${who}: ${baseUrl} did not answer (${(found.error ?? "").slice(0, 160)})`,
      wrongPath ? `try ${baseUrl}/v1 (OpenAI-compatible endpoints usually end in /v1), or fix baseUrl in ${file}` : `start the model server, or fix baseUrl in ${file}`);
  }
  if (found.models.length === 0) return bad("model", `${who}: ${baseUrl} lists no model`, "load a model on the server");
  if (model !== "auto" && toolOf(baseUrl) === null && !found.models.includes(model)) {
    return bad("model", `${who}: ${model} is not among the server's models (${found.models.slice(0, 5).join(", ")})`, `load ${model} on the server, or choose one it lists`);
  }
  const selected = found.models.find((id) => !EMBEDDING_ID.test(id)) ?? found.models[0];
  return good("model", `${who}: ${model === "auto" ? `auto, ${found.models.length} model(s) listed (selects ${selected})` : model} at ${baseUrl}`);
}

async function checkRepository(config: Config, repo: string, env: Env): Promise<Check[]> {
  const scrubbed = gateEnv(env, config.gateEnvAllow);
  const git = new Git({ env: scrubbed });
  try {
    const top = await topLevel(repo, git);
    const { problems, stack } = await checkReadiness(config, top, git);
    const out = problems.map((p) => bad("repository", p.message, repositoryFix(p.message)));
    if (out.length === 0) out.push(good("repository", `${top}: git, clean, stack ${stack?.name}`));
    return [...out, ...[...(stack?.gates.values() ?? [])].map((g) => checkGate(g, top, scrubbed))];
  } catch (error) {
    if (error instanceof GitError) return [bad("repository", error.message, "give the folder of a git repository")];
    throw error;
  }
}

function repositoryFix(message: string): string | null {
  if (/uncommitted changes/i.test(message)) return "commit or stash your changes before running";
  if (/is missing/i.test(message)) return "install the project's dependencies";
  return /detached|branch/i.test(message) ? "check out a branch before running" : null;
}

// A gate's command is on PATH or a path; for `npx -- tool`, the tool is in node_modules/.bin.
function checkGate(gate: Gate, top: string, env: Env): Check {
  const [command = ""] = gate.argv;
  const shown = { command: baselineArgv(gate).join(" ") };
  const found = resolveExecutable(command, { path: envLookup(env, "PATH"), pathext: envLookup(env, "PATHEXT") }) !== null || isFile(join(top, command)) || isFile(command);
  if (!found) return { ...bad("gate", `${gate.name}: ${command} was not found`, `install ${command}, or change the gate's argv`), ...shown };
  const at = gate.argv.indexOf("--");
  const tool = at > 0 && sameName(basename(command).replace(/\.\w+$/, ""), "npx") ? gate.argv[at + 1] : undefined;
  // Without node_modules the dependency check above already says what to run.
  if (tool !== undefined && isDir(join(top, "node_modules")) && ![tool, `${tool}.cmd`].some((n) => isFile(join(top, "node_modules", ".bin", n)))) {
    return { ...shown, area: "gate", ok: !gate.blocking, detail: `${gate.name}: ${tool} is not installed in the project`,
      fix: `add ${tool} to the project's dependencies and install them${gate.blocking ? "" : " (this gate does not block)"}` };
  }
  const option = danglingTestsOption(gate);
  if (option !== null) {
    return { ...shown, ...bad("gate", `${gate.name}: option ${option} before {tests} has no value when {tests} is empty (baseline/integration)`,
      `add suiteArgv for baseline and integration, or remove ${option} before {tests}`) };
  }
  return { ...good("gate", `${gate.name}: ${tool ?? basename(command)} found`), ...shown };
}
