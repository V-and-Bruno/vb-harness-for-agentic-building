// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { parseArgs } from "node:util";
import type { Config } from "../config.ts";
import { HarnessError, ModelOutputError, ParseError, codeOf, messageOf } from "../errors.ts";
import type { Env } from "../exec.ts";
import { basename, join } from "../fsx.ts";
import { Log } from "../log.ts";
import { Client } from "../model/client.ts";
import { Gateway } from "../model/gateway.ts";
import { Http } from "../model/http.ts";
import { Probe } from "../model/probe.ts";
import { Pipeline } from "../pipeline.ts";
import { Assistants } from "../providers/assistants.ts";
import { Records } from "../state/records.ts";

export const EXIT_CONFIG = 2;

/** Where a command reads and writes. Results go to out; progress, questions and errors to err. */
export interface Io {
  out(line?: string): void;
  err(line?: string): void;
  env: Env;
  /** @returns the next line typed, trimmed, or null when input ended */
  ask(question: string): Promise<string | null>;
}

/** Wrong use of the command line: exit code 2, like a wrong config. */
export class UsageError extends HarnessError {}

type Flag = { type: "string" | "boolean"; short?: string };
interface Parsed { rest: string[]; flag(name: string): boolean; value(name: string): string | undefined }

/**
 * @param flags the flags a command takes
 * @throws UsageError for a flag it does not take
 */
export function parseFlags(args: readonly string[], flags: Record<string, Flag>): Parsed {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: flags, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((messageOf(error).split(". ", 1)[0] ?? "").toLowerCase());
  }
  const { values, positionals } = parsed;
  return { rest: positionals, flag: (name) => values[name] === true, value: (name) => (typeof values[name] === "string" ? values[name] : undefined) };
}

/** @returns value when it is one of allowed. @throws UsageError */
export function choice<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new UsageError(`invalid argument: --${name} ${value} (use ${allowed.join(", ")})`);
  return found;
}

/** @throws ParseError when the file is missing */
export function readText(path: string): string {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") throw new ParseError(`${basename(path)}: file not found`);
    throw error;
  }
}

/** @throws ParseError when the file is missing or not JSON */
export function readJsonArg(path: string): unknown {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ParseError(`${basename(path)}: not valid JSON (${error.message.split("\n", 1)[0]})`);
    throw error;
  }
}

/** Print an expected error and give its exit code. @throws anything else: a bug should be seen */
export function failed(command: string, error: unknown, io: Io): number {
  if (!(error instanceof HarnessError)) throw error;
  io.err(`harness ${command}: ${error.message}`);
  return error instanceof ModelOutputError ? 1 : EXIT_CONFIG;
}

/** @returns a pipeline whose runs, logs and caches live under home. @param echo progress lines, or null for none */
export function pipelineFor(config: Config, home: string, env: Env, echo: ((line: string) => void) | null): Pipeline {
  const http = new Gateway(new Http(), new Assistants({ env, dir: join(home, ".cache") }));
  const probe = new Probe({ http, cacheDir: join(home, ".cache"), env });
  const log = new Log(join(home, "logs"), { echo });
  return new Pipeline({ config, home, env, clientFor: (store) =>
    new Client({ config, http, env, probe: (profile) => probe.call(profile), log, records: new Records(store.recordsDir, { transcripts: config.recordTranscripts === true }), runId: store.runId }) });
}
