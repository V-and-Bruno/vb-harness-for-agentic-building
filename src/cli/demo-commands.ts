// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { fileURLToPath } from "node:url";
import { type Config, parseConfig } from "../config.ts";
import { runDemo } from "../demo.ts";
import { ConfigError, ParseError } from "../errors.ts";
import { evalTable, loadTasks, runEval } from "../eval/runner.ts";
import { absolute, dirname, join, slash } from "../fsx.ts";
import { isObject } from "../parse.ts";
import type { Pipeline } from "../pipeline.ts";
import { branchOf } from "../repo/worktree.ts";
import { type Io, UsageError, parseFlags, pipelineFor, readJsonArg } from "./io.ts";

const EVAL_ROOT = slash(fileURLToPath(new URL("../../eval", import.meta.url)));

/** harness demo: a whole run on a bundled project with a scripted model, in demo/ next to the config. */
export async function demoCommand(args: readonly string[], io: Io): Promise<number> {
  const p = parseFlags(args, { config: { type: "string" }, json: { type: "boolean" } });
  const dir = join(dirname(absolute(p.value("config") ?? "config.json")), "demo");
  const { site, result, store } = await runDemo({ dir, env: io.env, pipelineFor: (config, home, env) => pipelineFor(config, home, env, io.err),
    onReady: (path) => io.err(`harness demo: a scripted model builds a request in ${path}; no real model runs.`) });
  if (p.flag("json")) io.out(JSON.stringify({ run: result.runId, status: result.status, exitCode: result.exitCode, project: site, report: store.reportPath }, null, 2));
  else {
    io.out(`demo run ${result.runId}: ${result.status}`);
    for (const t of result.outcome?.tasks ?? []) io.out(`  ${t.id.padEnd(4)} ${t.status.padEnd(8)} fix rounds: ${t.fixRounds}`);
    io.out(`  report: ${store.reportPath}`);
    io.out(`  project: ${site} (branch ${branchOf(result.runId)})`);
    io.out("Next: connect a real model with `harness` (the app) or `harness init`, then `harness doctor --repo PATH`.");
  }
  return result.exitCode;
}

/**
 * harness eval: run the eval tasks under each profile mapping and print a table per mapping (DESIGN.md 12). It needs a
 * model server; run it by hand, never in CI.
 * @returns 0 when every task ran, 1 when one could not
 */
export async function evalCommand(args: readonly string[], io: Io, given?: (config: Config, home: string) => Pipeline): Promise<number> {
  const p = parseFlags(args, { config: { type: "string" }, "profile-map": { type: "string" }, tasks: { type: "string" }, out: { type: "string" }, keep: { type: "boolean" }, json: { type: "boolean" } });
  const configPath = p.value("config") ?? "config.json";
  const pattern = p.value("tasks") ?? join(EVAL_ROOT, "tasks/*");
  // A shell may expand the wildcard, so the first task is the flag's value and the others arrive as plain arguments.
  if (p.rest.length > 0 && p.value("tasks") === undefined) throw new UsageError(`unexpected argument ${JSON.stringify(p.rest[0])}`);
  const raw = readJsonArg(configPath);
  if (!isObject(raw)) throw new ParseError("the config must be a JSON object");
  parseConfig(raw, io.env);
  const map = p.value("profile-map");
  const mappings = map === undefined ? { config: {} } : readJsonArg(map);
  if (!isObject(mappings) || Object.keys(mappings).length === 0) throw new ParseError("profile map: expected an object of mappings");
  const tasks = [pattern, ...p.rest].flatMap((t) => loadTasks(t, EVAL_ROOT, io.env));
  if (tasks.length === 0) throw new ConfigError(`no eval tasks match ${[pattern, ...p.rest].join(", ")}`);
  const results = await runEval({ raw, env: io.env, outDir: absolute(p.value("out") ?? join(dirname(absolute(configPath)), "eval-out")), keep: p.flag("keep"),
    pipelineFor: given ?? ((config, home) => pipelineFor(config, home, io.env, io.err)) }, mappings, tasks);
  io.out(p.flag("json") ? JSON.stringify(Object.fromEntries(results), null, 2) : evalTable(results));
  return [...results.values()].flat().some((s) => s.status === "error") ? 1 : 0;
}
