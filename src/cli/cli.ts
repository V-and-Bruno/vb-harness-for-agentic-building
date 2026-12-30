// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { VERSION } from "../version.ts";
import { demoCommand, evalCommand } from "./demo-commands.ts";
import { initCommand } from "./init.ts";
import { EXIT_CONFIG, type Io, failed } from "./io.ts";
import { runCommand } from "./run-commands.ts";
import { taskmasterCommand } from "./taskmaster-command.ts";
import { uiCommand } from "./ui-command.ts";
import { doctorCommand, reportCommand, statusCommand, steerCommand } from "./view-commands.ts";

const DOCS_URL = "https://vb-harness.vandbruno.net";
const CONFIG = "[--config FILE]";
const RUN_OPTIONS = `${CONFIG} [--review full|light|off] [--mode pipeline|agent] [--json]`;

interface Command { text: string; usage: string; run: (args: readonly string[], io: Io) => number | Promise<number> }

/** Every command, in the order someone new needs them. */
const COMMANDS: ReadonlyMap<string, Command> = new Map([
  ["ui", { text: "the local app (the default with no command)", usage: `[--port 4567] ${CONFIG} [--no-open] [--lan [ADDRESS]]`, run: (args, io) => uiCommand(args, io) }],
  ["demo", { text: "watch a whole run on a sample project, no model needed", usage: `${CONFIG} [--json]`, run: demoCommand }],
  ["init", { text: "write config.json, asking a few questions", usage: CONFIG, run: (args, io) => initCommand(args, io) }],
  ["doctor", { text: "check that everything a run needs is ready", usage: `[--repo PATH] ${CONFIG} [--json]`, run: doctorCommand }],
  ["run", { text: "plan and build a request in a repository",
    usage: `--repo PATH [--request FILE] [--from-plan FILE] [--plan-only] [--dry-run] [--require-green-baseline] ${RUN_OPTIONS}`, run: (args, io) => runCommand("run", args, io) }],
  ["status", { text: "where a run is: tasks, current step, rejections", usage: `[RUN_ID] [--watch] ${CONFIG} [--json]`, run: statusCommand }],
  ["answer", { text: "answer a run's blocking questions", usage: `RUN_ID [--answers FILE] [--accept-changes] ${RUN_OPTIONS}`, run: (args, io) => runCommand("answer", args, io) }],
  ["resume", { text: "continue a stopped run", usage: `RUN_ID [--accept-changes] ${RUN_OPTIONS}`, run: (args, io) => runCommand("resume", args, io) }],
  ["repair", { text: "fix the mistakes that the review of a finished run proved", usage: `RUN_ID [--accept-changes] ${RUN_OPTIONS}`, run: (args, io) => runCommand("repair", args, io) }],
  ["steer", { text: "send a note to a running agent-mode run", usage: `RUN_ID TEXT... ${CONFIG}`, run: steerCommand }],
  ["report", { text: "write a run's report.md", usage: `RUN_ID ${CONFIG} [--json]`, run: reportCommand }],
  ["taskmaster", { text: "your page for other sessions: read it, ask for changes",
    usage: `[read | add TEXT [--under HEADING] | change OLD NEW | remove TEXT | check REQUEST] [--from WHO] [--why TEXT] ${CONFIG} [--json]`, run: taskmasterCommand }],
  ["eval", { text: "run the evaluation tasks", usage: `[--profile-map FILE] [--tasks GLOB] [--out DIR] [--keep] ${CONFIG} [--json]`, run: (args, io) => evalCommand(args, io) }],
] satisfies [string, Command][]);

const HELP = `Usage: harness [--version] [--help] <command> [options]

Commands:
${[...COMMANDS].map(([name, { text }]) => `    ${name.padEnd(10)} ${text}`).join("\n")}

"harness <command> --help" shows a command's options.
Documentation: ${DOCS_URL}`;

/**
 * Run one command line.
 * @param argv without the program's name
 * @returns the exit code: 0 done, 1 something was not done, 2 wrong use or setup, 3 waiting for answers (DESIGN.md 5.5)
 */
export async function runCli(argv: readonly string[], io: Io): Promise<number> {
  const [name = "ui", ...args] = argv;
  if (name === "--version" || name === "-v") {
    io.out(VERSION);
    return 0;
  }
  if (name === "--help" || name === "-h" || name === "help") {
    io.out(HELP);
    return 0;
  }
  const command = COMMANDS.get(name);
  if (command === undefined) {
    io.err(`harness: unknown ${name.startsWith("-") ? "option" : "command"} ${JSON.stringify(name)}`);
    io.err(HELP);
    return EXIT_CONFIG;
  }
  if (args.includes("--help") || args.includes("-h")) {
    io.out(`Usage: harness ${name} ${command.usage}\n\n${command.text}`);
    return 0;
  }
  try {
    return await command.run(args, io);
  } catch (error) {
    return failed(name, error, io);
  }
}
