// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { CommandNotFoundError, ParseError, UnsafeArgumentError } from "../errors.ts";
import * as exec from "../exec.ts";
import { gateEnv, looksSecret } from "../gates/env.ts";
import { isObject } from "../parse.ts";
import { sameName } from "../text.ts";

export type ProviderKind = "lmstudio" | "ollama";

interface Action { args: readonly string[]; takesModel: boolean; timeoutSec: number }
const MODEL = /^[\w.:/@-]{1,200}$/;
/** Variables the provider tools read for their own settings, plus proxy, TLS and home variables. */
const TOOL_ENV = /^(?:OLLAMA|LMS|LMSTUDIO|LM_STUDIO)_/i;
const PASS_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "HOMEDRIVE", "HOMEPATH"];

const action = (args: string, timeoutSec: number, takesModel = false): Action => ({ args: args.split(" "), takesModel, timeoutSec });
/**
 * The provider commands onboarding may run after a click (DESIGN.md 11.2): a fixed list of subcommands with model names
 * checked before they reach argv. There is no other way to run a command from the app.
 */
export const ACTIONS: ReadonlyMap<string, ReadonlyMap<string, Action>> = new Map([
  ["lmstudio", new Map([
    ["server_start", action("server start", 60)], ["ls", action("ls --json", 30)], ["load", action("load -y", 600, true)],
    ["unload_all", action("unload --all", 30)], ["ps", action("ps", 30)],
  ])],
  ["ollama", new Map([["list", action("list", 30)], ["pull", action("pull", 3600, true)], ["ps", action("ps", 30)]])],
]);

/** What an action did. output is what the tool printed, trimmed. */
export interface ActionOutcome { ok: boolean; output: string }

/**
 * @param model for load and pull
 * @returns the argv after the tool
 * @throws ParseError for anything not on the list
 */
export function actionArgv(kind: string, name: string, model: unknown = null): string[] {
  const spec = find(kind, name);
  if (!spec.takesModel) return [...spec.args];
  if (typeof model !== "string" || !MODEL.test(model)) throw new ParseError(`model name ${JSON.stringify(String(model).slice(0, 60))} is not allowed`);
  return [...spec.args, model];
}

function find(kind: string, name: string): Action {
  const spec = ACTIONS.get(kind)?.get(name);
  if (spec === undefined) throw new ParseError(`no provider action ${kind}/${name}`);
  return spec;
}

/**
 * @param o.cli the tool's argv prefix, from detection
 * @param o.env the harness's environment; the tool gets a filtered copy
 * @throws ParseError
 */
export async function runAction(o: { cli: readonly string[]; kind: string; action: string; env: exec.Env; cwd: string; model?: unknown }): Promise<ActionOutcome> {
  const args = actionArgv(o.kind, o.action, o.model);
  try {
    const r = await exec.run([...o.cli, ...args], { cwd: o.cwd, env: toolEnv(o.env), timeoutSec: find(o.kind, o.action).timeoutSec, maxOutput: 262_144 });
    if (o.kind === "lmstudio" && o.action === "ls" && r.success) return { ok: true, output: r.stdout };
    return { ok: r.success, output: `${r.stdout}\n${r.stderr}`.trim().slice(-4000) };
  } catch (error) {
    if (error instanceof CommandNotFoundError || error instanceof UnsafeArgumentError) return { ok: false, output: error.message };
    throw error;
  }
}

/** The tool's own settings on top of the gates' base environment; anything that looks like a key stays behind (I5, I12). */
export function toolEnv(env: exec.Env): exec.Env {
  return gateEnv(env, Object.keys(env).filter((k) => (TOOL_ENV.test(k) || PASS_ENV.some((p) => sameName(p, k))) && !looksSecret(k)));
}

/** @returns the models LM Studio has downloaded, from `lms ls --json`, without embedding models */
export function lmStudioModels(output: string): string[] {
  return firstArray(output).filter(isObject).filter((m) => m["type"] !== "embedding").map((m) => m["modelKey"] ?? m["path"])
    .filter((k): k is string => typeof k === "string").map((k) => k.replaceAll("\\", "/")).filter((k) => MODEL.test(k));
}

// The first JSON array in output, past lines such as "[WARN] ..." the tool may print before it.
function firstArray(output: string): unknown[] {
  for (let start = output.indexOf("["); start >= 0; start = output.indexOf("[", start + 1)) {
    for (let end = output.lastIndexOf("]"); end > start; end = output.lastIndexOf("]", end - 1)) {
      try {
        const value: unknown = JSON.parse(output.slice(start, end + 1));
        if (Array.isArray(value)) return value;
      } catch {
        if (/^\[\s*[A-Za-z]/.test(output.slice(start, start + 20))) break; // a log prefix, not JSON
      }
    }
  }
  return [];
}
