// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Env } from "../../src/exec.ts";
import { runCli } from "../../src/cli/cli.ts";
import type { Io } from "../../src/cli/io.ts";
import { Sink } from "./helpers.ts";

/** An Io that answers questions from a list, then ends. */
export function fakeIo(env: Env, answers: string[] = []): { io: Io; out: Sink; err: Sink } {
  const [out, err, left] = [new Sink(), new Sink(), [...answers]];
  return { out, err, io: { out: out.line, err: err.line, env, ask: async (question) => {
    err.line(question);
    return left.shift() ?? null;
  } } };
}

/** Run a command line. @returns [exit code, stdout, stderr] */
export async function cli(args: string[], o: { env?: Env; answers?: string[] } = {}): Promise<[number, string, string]> {
  const { io, out, err } = fakeIo(o.env ?? (process.env as Env), o.answers);
  const code = await runCli(args, io);
  return [code, out.text, err.text];
}
