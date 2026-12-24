// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ContextOverflowError, ModelOutputError } from "../errors.ts";
import { join, readTextOrNull, writeAtomic } from "../fsx.ts";
import type { Stack } from "../gates/gate.ts";
import type { Runner } from "../gates/runner.ts";
import type { Client } from "../model/client.ts";
import { renderPrompt } from "../prompts.ts";
import type { Worktree } from "../repo/worktree.ts";
import type { Events } from "../state/events.ts";
import type { RunStore } from "../state/run-store.ts";
import { clip } from "../text.ts";
import { Session } from "./session.ts";
import { Toolbox } from "./toolbox.ts";

export interface InvestigateOptions {
  client: Client;
  config: Config;
  store: RunStore;
  worktree: Worktree;
  stack: Stack;
  runner: Runner;
  events: Events;
  request: string;
}

/**
 * Before planning in agent mode: an agent that can read, search and run the project's checks, but not change files,
 * explores the repository for the request. Its findings go to the planner as model output (fenced, I9), so plans start
 * from the code as it is. They are kept in the run's investigation.md, which a resumed run reuses.
 * @returns the findings, or null when the agent found nothing to hand in
 */
export async function investigate({ client, config, store, worktree, stack, runner, events, request }: InvestigateOptions): Promise<string | null> {
  const file = join(store.dir, "investigation.md");
  const saved = readTextOrNull(file);
  if (saved !== null) return saved;
  const subject = "investigation";
  const toolbox = new Toolbox({ root: worktree.root, stack, settings: config.agent, runner, worktree });
  const checks = [...stack.gates.values()].filter((g) => g.scope !== "touched").map((g) => g.name).join(", ");
  events.emit("map", "stage_started", { subject });
  const session = new Session({
    client, role: "planner", system: renderPrompt("agent_investigate_system", { checks }), toolbox, label: "investigate",
    onStep: (s) => {
      if (s.kind !== "tool") return;
      if (s.ok) events.emit("map", "accepted", { subject: `${s.tool}: ${s.outcome}`.slice(0, 160) });
      else events.emit("map", "rejected", { subject: s.tool.slice(0, 40), reason: "agent.tool_error", detail: clip(s.outcome, 300) });
    },
  });
  try {
    const { finished, text } = await session.run(renderPrompt("agent_investigate_user", { request }), config.agent.maxInvestigateSteps);
    events.emit("map", "stage_finished", { subject, detail: `${session.steps} tool calls${finished === null ? ", stopped without finishing" : ""}` });
    const findings = finished ?? text.trim();
    if (findings === "") return null;
    writeAtomic(file, findings);
    return findings;
  } catch (error) {
    if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
    events.emit("map", "rejected", { subject, reason: error instanceof ModelOutputError ? error.reason : "model.context_overflow", detail: clip(error.message, 300) });
    return null;
  }
}
