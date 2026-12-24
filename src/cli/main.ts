#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as readline from "node:readline/promises";
import { runCli } from "./cli.ts";

const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
let lines: AsyncIterator<string> | null = null;
let input: readline.Interface | null = null;

process.exitCode = await runCli(process.argv.slice(2), {
  out: (line = "") => void process.stdout.write(`${line}\n`),
  err: (line = "") => void process.stderr.write(`${line}\n`),
  env,
  async ask(question) {
    input ??= readline.createInterface({ input: process.stdin });
    lines ??= input[Symbol.asyncIterator]();
    process.stderr.write(question);
    const next = await lines.next();
    return next.done === true ? null : next.value.trim();
  },
});
(input as readline.Interface | null)?.close();
