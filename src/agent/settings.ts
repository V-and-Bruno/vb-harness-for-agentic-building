// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import * as parse from "../parse.ts";

const KEYS = ["maxSteps", "maxRounds", "maxFilesPerTask", "investigate", "maxInvestigateSteps", "commands",
  "askTimeoutSec", "maxRecoveries", "acceptanceTests", "examples"] as const;
const COMMAND_KEYS = ["argv", "description", "params", "timeoutSec"] as const;
const PARAM_KINDS = ["path", "word"] as const;
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const HOLE = /^\{([a-z][a-z0-9_]*)\}$/;

/**
 * A command the agent may run, declared in config (I3): fixed argv, where an argument that is exactly "{name}" is
 * filled from a declared parameter. The model chooses the command by name and gives parameter values; it never
 * supplies a command string.
 */
export interface AgentCommand {
  name: string;
  description: string;
  argv: readonly string[];
  /** name -> "path" (a file in the repository) or "word" (letters, digits and . _ : / @ - only) */
  params: ReadonlyMap<string, (typeof PARAM_KINDS)[number]>;
  timeoutSec: number;
}

/** The "agent" block of config.json. */
export interface AgentSettings {
  /** tool calls per task */
  maxSteps: number;
  /** how often the harness may send a task back after its own gates or review found a problem */
  maxRounds: number;
  /** replaces maxFilesPerTask in agent mode */
  maxFilesPerTask: number;
  /** explore the repository before planning, within maxInvestigateSteps */
  investigate: boolean;
  maxInvestigateSteps: number;
  commands: ReadonlyMap<string, AgentCommand>;
  /** how long a task agent's question waits for the user's answer (0: the agent cannot ask) */
  askTimeoutSec: number;
  /** how many further tries a task gets when its agent stops without finishing (see ladder.ts) */
  maxRecoveries: number;
  /** a separate agent writes each task's test from the request before the code exists */
  acceptanceTests: boolean;
  /** results are worked out from the request before the code exists, and checked when the agent finishes */
  examples: boolean;
}

/** @throws ParseError */
export function parseAgentSettings(raw: unknown = {}): AgentSettings {
  const h = parse.object(raw, "agent");
  parse.knownKeys(h, KEYS, "agent");
  const get = (key: (typeof KEYS)[number], fallback: unknown): unknown => parse.field(h, key, fallback);
  return {
    maxSteps: parse.int(get("maxSteps", 60), "agent.maxSteps", 1),
    maxRounds: parse.int(get("maxRounds", 6), "agent.maxRounds", 1),
    maxFilesPerTask: parse.int(get("maxFilesPerTask", 12), "agent.maxFilesPerTask", 1),
    investigate: parse.bool(get("investigate", true), "agent.investigate"),
    maxInvestigateSteps: parse.int(get("maxInvestigateSteps", 30), "agent.maxInvestigateSteps", 1),
    commands: parse.mapOf(get("commands", {}), "agent.commands", parseCommand),
    askTimeoutSec: parse.int(get("askTimeoutSec", 900), "agent.askTimeoutSec", 0),
    maxRecoveries: parse.int(get("maxRecoveries", 3), "agent.maxRecoveries", 0),
    acceptanceTests: parse.bool(get("acceptanceTests", false), "agent.acceptanceTests"),
    examples: parse.bool(get("examples", true), "agent.examples"),
  };
}

function parseCommand(name: string, raw: unknown): AgentCommand {
  const path = `agent.commands.${name}`;
  if (!NAME.test(name)) throw new ParseError(`${path}: a name of lowercase letters, digits and _`);
  const h = parse.object(raw, path);
  parse.knownKeys(h, COMMAND_KEYS, path);
  const argv = parse.strings(h["argv"], `${path}.argv`);
  const program = argv[0] ?? "";
  if (program.trim() === "") throw new ParseError(`${path}.argv: at least the program`);
  const params = parse.mapOf(parse.field(h, "params", {}), `${path}.params`, (param, kind) => {
    if (!NAME.test(param)) throw new ParseError(`${path}.params.${param}: a name of lowercase letters, digits and _`);
    return parse.oneOf(kind, `${path}.params.${param}`, PARAM_KINDS);
  });
  if (/[{}]/.test(program)) throw new ParseError(`${path}.argv: the program cannot be a parameter`);
  argv.forEach((arg, i) => {
    if (/\{[a-z][a-z0-9_]*\}/.test(arg) && !HOLE.test(arg)) {
      throw new ParseError(`${path}.argv[${i}]: parameter placeholders must be whole {name} arguments, got ${JSON.stringify(arg)}`);
    }
  });
  const holes = argv.flatMap((arg) => HOLE.exec(arg)?.[1] ?? []);
  const unknown = holes.find((name) => !params.has(name));
  if (unknown !== undefined) throw new ParseError(`${path}.argv: {${unknown}} is not declared in params`);
  const unused = [...params.keys()].find((name) => !holes.includes(name));
  if (unused !== undefined) throw new ParseError(`${path}.params: ${unused} is declared but never used in argv`);
  return {
    name, argv: [...argv], params,
    description: parse.str(parse.field(h, "description", name), `${path}.description`),
    timeoutSec: parse.int(parse.field(h, "timeoutSec", 300), `${path}.timeoutSec`, 1),
  };
}
