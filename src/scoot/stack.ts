// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { AgentSettings } from "../agent/settings.ts";
import type { Config } from "../config.ts";
import { type Stack, parseStack } from "../gates/gate.ts";
import type { Json } from "../parse.ts";
import { type Plan, parsePlan } from "../plan/plan.ts";

// VB Scoot: a web framework that asks one small question after another and writes the code itself. A model drives it with
// a few commands, so a build there needs no plan, no code tools and no review: its own checks say when the site is ready.

/** The file every VB Scoot project has. */
const PROJECT_FILE = "vbs.json";
const NAME = "scoot";
/** --offline --no: the project's own copy, never a download (I10). */
const VBS = ["npx", "--offline", "--no", "--", "vbs"];
/** A site takes many small answers, where other tasks take a few larger edits. */
const MIN_STEPS = 200;

const STACK: Stack = parseStack(NAME, {
  detect: [PROJECT_FILE],
  framework: { name: "vb-scoot" },
  packageManager: "npm",
  dependencyDirs: ["node_modules"],
  protectedPaths: [".env*", "**/.env*", "package-lock.json"],
  gates: {
    doctor: { argv: [...VBS, "doctor"], costRank: 2, timeoutSec: 300 },
    build: { argv: [...VBS, "build"], costRank: 5, timeoutSec: 900 },
  },
  // doctor looks for mistakes, and an empty site has none: only build says that there are no pages yet.
  alwaysGates: ["doctor", "build"],
  preview: [...VBS, "dev", "--port", "{port}"],
});

/** @returns the stacks with VB Scoot first, unless the config has its own for it. It is built in, so older configs have it too. */
export function withScoot(stacks: ReadonlyMap<string, Stack>): ReadonlyMap<string, Stack> {
  return stacks.has(NAME) || [...stacks.values()].some(isScoot) ? stacks : new Map([[NAME, STACK], ...stacks]);
}

export function isScoot(stack: Stack): boolean { return stack.detect.includes(PROJECT_FILE); }

/** How a build runs in a VB Scoot project, whatever is set for others: one agent that answers, judged by the framework's checks. */
export function scootConfig(config: Config): Config {
  const agent: AgentSettings = { ...config.agent, maxSteps: Math.max(config.agent.maxSteps, MIN_STEPS), acceptanceTests: false, examples: false };
  return { ...config, mode: "agent", review: "off", requireGreenBaseline: false, agent };
}

/** The whole plan: the framework knows the steps. */
export function scootPlan(): Plan {
  const task: Json = { id: "T1", title: "Build the site with VB Scoot", intent: "Answer the questions of VB Scoot until it says that the site is ready.",
    files: { modify: [PROJECT_FILE] }, acceptance: [{ kind: "gate", gate: "doctor" }, { kind: "gate", gate: "build" }], type: "feat" };
  return parsePlan({ tasks: [task] });
}
