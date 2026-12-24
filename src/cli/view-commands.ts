// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { checkSetup } from "../doctor.ts";
import { ConfigError } from "../errors.ts";
import { absolute, dirname, isDir, isFile, join } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { RUN_ID } from "../repo/worktree.ts";
import { writeReport } from "../report/render.ts";
import { isSettled, renderStatus, statusJson } from "../report/status.ts";
import { Notes } from "../state/notes.ts";
import { RunStore } from "../state/run-store.ts";
import { count } from "../text.ts";
import { EXIT_CONFIG, type Io, UsageError, parseFlags } from "./io.ts";

/** harness status [RUN_ID]: the newest run unless one is named. */
export async function statusCommand(args: readonly string[], io: Io): Promise<number> {
  const p = parseFlags(args, { config: { type: "string" }, json: { type: "boolean" }, watch: { type: "boolean" } });
  if (p.rest.length > 1) throw new UsageError(`unexpected argument ${JSON.stringify(p.rest[1])}`);
  const store = storeFor(p.value("config"), p.rest[0]);
  if (p.flag("json")) {
    io.out(JSON.stringify(statusJson(store), null, 2));
    return 0;
  }
  for (;;) {
    if (p.flag("watch") && process.stdout.isTTY) io.out("\x1b[H\x1b[2J");
    io.out(renderStatus(store));
    if (!p.flag("watch") || isSettled(store)) return 0;
    await sleep(1000);
  }
}

/** harness report RUN_ID: write report.md again and say where it is. */
export function reportCommand(args: readonly string[], io: Io): number {
  const p = parseFlags(args, { config: { type: "string" }, json: { type: "boolean" } });
  if (p.rest.length === 0) throw new UsageError("missing argument: RUN_ID");
  if (p.rest.length > 1) throw new UsageError(`unexpected argument ${JSON.stringify(p.rest[1])}`);
  const store = storeFor(p.value("config"), p.rest[0]);
  writeReport(store);
  io.out(p.flag("json") ? JSON.stringify({ run: store.runId, report: store.reportPath }, null, 2) : store.reportPath);
  return 0;
}

/**
 * harness steer RUN_ID TEXT: a note to a running agent-mode run, from another terminal. The agent reads it before its
 * next turn; when it has asked a question, the note is the answer.
 */
export function steerCommand(args: readonly string[], io: Io): number {
  const p = parseFlags(args, { config: { type: "string" } });
  const [id, ...words] = p.rest;
  if (id === undefined || words.length === 0) throw new UsageError("missing argument: RUN_ID and TEXT");
  const store = storeFor(p.value("config"), id);
  const run = store.readRun();
  if (run["mode"] !== "agent" || run["status"] !== "running") {
    throw new ConfigError(`run ${id} is ${String(run["status"] ?? "not started")}${run["mode"] === "agent" ? "" : " and not in agent mode"}; only a running agent-mode run reads notes`);
  }
  const seq = new Notes(store.dir).add(words.join(" "));
  const question = run["agentQuestion"];
  io.out(isObject(question) ? `note ${seq} answers the agent's question (${question["task"]}): ${question["text"]}` : `note ${seq} added; the agent reads it before its next turn`);
  return 0;
}

/** harness doctor [--repo PATH]: every reason a run would not start, in one list, each with what to do. */
export async function doctorCommand(args: readonly string[], io: Io): Promise<number> {
  const p = parseFlags(args, { config: { type: "string" }, json: { type: "boolean" }, repo: { type: "string" } });
  const repo = p.value("repo") ?? null;
  const checks = await checkSetup({ configPath: p.value("config") ?? "config.json", env: io.env, repo });
  const problems = checks.filter((c) => !c.ok).length;
  if (p.flag("json")) io.out(JSON.stringify({ ready: problems === 0, checks }, null, 2));
  else {
    for (const c of checks) {
      io.out(`  ${(c.ok ? "ok" : "FIX").padEnd(4)}  ${c.area.padEnd(10)} ${c.detail}`);
      if (c.command) io.out(`              cmd: ${c.command}`);
      if (c.fix && !c.ok) io.out(`              -> ${c.fix}`);
    }
    io.out(problems > 0 ? `Not ready: ${count(problems, "problem")} to fix.`
      : `Ready${repo === null ? " (give --repo PATH to check a repository too)" : ""}. Model output itself is only tested by a run.`);
  }
  return problems === 0 ? 0 : EXIT_CONFIG;
}

// The named run, or the newest one.
function storeFor(config = "config.json", id?: string): RunStore {
  const runs = join(dirname(absolute(config)), "runs");
  const newest = (): string => {
    const found = isDir(runs) ? fs.readdirSync(runs).filter((d) => RUN_ID.test(d) && isFile(join(runs, d, "run.json"))).sort().at(-1) : undefined;
    if (found === undefined) throw new ConfigError(`no runs in ${runs}`);
    return found;
  };
  const run = id ?? newest();
  const store = new RunStore(runs, run);
  if (!RUN_ID.test(run) || !store.exists()) throw new ConfigError(`no run ${run.slice(0, 64)}`);
  return store;
}
