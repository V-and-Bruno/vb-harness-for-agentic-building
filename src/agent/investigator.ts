// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ConfigError, ContextOverflowError, ModelOutputError, ModelUnavailableError } from "../errors.ts";
import { join, readTextOrNull, writeAtomic } from "../fsx.ts";
import type { Stack } from "../gates/gate.ts";
import type { Runner } from "../gates/runner.ts";
import type { Client } from "../model/client.ts";
import { renderPrompt } from "../prompts.ts";
import type { Worktree } from "../repo/worktree.ts";
import type { Events } from "../state/events.ts";
import type { RunStore } from "../state/run-store.ts";
import { clip } from "../text.ts";
import { DEFAULT_EVIDENCE_TOKENS, type EvidenceCall, MIN_EVIDENCE_TOKENS, buildFindingsFromEvidence as buildEvidence } from "./evidence.ts";
import { Session } from "./session.ts";
import { Toolbox } from "./toolbox.ts";

export type { EvidenceCall };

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

/** Of the planner's prompt room. Code takes more tokens than the estimate says, and the reply needs its room too. */
const EVIDENCE_SHARE = 0.2;

const ANNOUNCEMENT_START = /^(?:i(?:'ll| will| am going to|'m going to)|let me|now (?:i(?:'ll| will)|let me)|first,? (?:i(?:'ll| will)|let me)|next,? (?:i(?:'ll| will)|let me)|starting by|i need to)\b/i;
const FILE_OR_CODE_REF = /(?:^|[\s(`"'\[])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+|`[^`]{3,}`|\bline\s+\d+\b|\b[a-z][A-Za-z0-9_]*\(\)/i;

/**
 * Detect short intention-only text ("I'll start by exploring the repository...") that carries no concrete finding.
 */
export function isAnnouncementOnly(text: string): boolean {
  const clean = text.trim();
  if (clean === "") return true;
  if (FILE_OR_CODE_REF.test(clean)) return false;
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 2 && clean.length <= 260 && ANNOUNCEMENT_START.test(clean)) return true;
  return clean.length < 24;
}

/**
 * Build deterministic investigation findings directly from the request and recorded tool calls (no model involvement).
 * Drops announcement-only summaries and delegates scoring/ranking to the shared evidence builder.
 */
export function buildFindingsFromEvidence(
  calls: readonly EvidenceCall[],
  summary: string | null,
  budgetTokens: number = DEFAULT_EVIDENCE_TOKENS,
  request: string = "",
): string {
  const usable = summary !== null && !isAnnouncementOnly(summary) ? summary : null;
  return buildEvidence(calls, usable, budgetTokens, request);
}

/**
 * Before planning in agent mode: an agent that can read, search and run the project's checks, but not change files,
 * explores the repository for the request. Its findings go to the planner as model output (fenced, I9), so plans start
 * from the code as it is. They are kept in the run's investigation.md, which a resumed run reuses.
 * When it stops without calling finish, the harness asks once without tools for a short summary and always builds
 * deterministic findings from the recorded tool calls (never handing on only a last chat announcement).
 * @returns the findings, or null when nothing was recorded or summarized
 */
export async function investigate({ client, config, store, worktree, stack, runner, events, request }: InvestigateOptions): Promise<string | null> {
  const file = join(store.dir, "investigation.md");
  const saved = readTextOrNull(file);
  if (saved !== null) return saved;
  const subject = "investigation";
  const evidence: EvidenceCall[] = [];
  const toolbox = new Toolbox({ root: worktree.root, stack, settings: config.agent, runner, worktree });
  const origCall = toolbox.call.bind(toolbox);
  toolbox.call = async (name, args) => {
    const out = await origCall(name, args);
    if (name !== "finish") {
      evidence.push({ tool: name, args: typeof args === "object" && args !== null && !Array.isArray(args) ? { ...args } : {}, output: out });
    }
    return out;
  };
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
  const roomBudget = async (): Promise<number> => {
    try {
      const room = await client.promptRoom("planner");
      return Math.max(MIN_EVIDENCE_TOKENS, Math.floor(room * EVIDENCE_SHARE));
    } catch (err) {
      if (err instanceof ModelUnavailableError || err instanceof ConfigError || err instanceof ContextOverflowError) {
        return DEFAULT_EVIDENCE_TOKENS;
      }
      throw err;
    }
  };
  try {
    const { finished } = await session.run(renderPrompt("agent_investigate_user", { request }), config.agent.maxInvestigateSteps);
    events.emit("map", "stage_finished", { subject, detail: `${session.steps} tool calls${finished === null ? ", stopped without finishing" : ""}` });
    if (finished !== null && finished.trim() !== "") {
      writeAtomic(file, finished);
      return finished;
    }
    let summary: string | null = null;
    if (evidence.length > 0) {
      try {
        summary = await session.summarize(renderPrompt("agent_investigate_summary", { request }));
      } catch (err) {
        if (!(err instanceof ModelOutputError || err instanceof ContextOverflowError)) throw err;
      }
    }
    const usable = summary !== null && !isAnnouncementOnly(summary) ? summary : null;
    const findings = buildFindingsFromEvidence(evidence, usable, await roomBudget(), request);
    if (findings === "") return null;
    writeAtomic(file, findings);
    return findings;
  } catch (error) {
    if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
    events.emit("map", "rejected", { subject, reason: error instanceof ModelOutputError ? error.reason : "model.context_overflow", detail: clip(error.message, 300) });
    if (evidence.length > 0) {
      const findings = buildFindingsFromEvidence(evidence, null, await roomBudget(), request);
      if (findings !== "") {
        writeAtomic(file, findings);
        return findings;
      }
    }
    return null;
  }
}
