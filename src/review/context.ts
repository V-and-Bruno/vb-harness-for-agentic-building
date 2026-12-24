// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { ContextOverflowError, ModelOutputError } from "../errors.ts";
import type { Retriever } from "../evidence/retrieve.ts";
import type { Framework } from "../evidence/version.ts";
import type { Client } from "../model/client.ts";
import type { RepoMap } from "../repo/map.ts";
import type { EventFields, Events, Kind, Stage } from "../state/events.ts";
import type { Finding, Level } from "./findings.ts";
import type { Citation } from "./gate.ts";
import { FetchTools } from "./tools.ts";
import type { Verdict } from "./verify.ts";

/** What the steps of one review share. */
export interface ReviewContext {
  client: Client;
  config: Config;
  events: Events;
  /** task id for events, null in the final review */
  task: string | null;
  /** prefix of model call labels */
  label: string;
  /** worktree root */
  root: string;
  protectedPaths: readonly string[];
  map: RepoMap | null;
  framework: Framework;
  retriever: Retriever | null;
  /** the stack's reviewNotes */
  notes: readonly string[];
}

/** A candidate after verification. An accepted claim is still not a finding: only a failing test makes one (I8). */
export interface Claim {
  id: string;
  finding: Finding;
  outcome: "accept" | "reject" | "abstain";
  /** the reason code that decided it */
  reason: string | null;
  reasons: string[];
  severity: Level;
  verdict: Verdict | null;
  citations: Citation[];
}

export function emit(ctx: ReviewContext, stage: Stage, kind: Kind, fields: EventFields = {}): void {
  ctx.events.emit(stage, kind, { ...fields, ...(ctx.task === null ? {} : { task: ctx.task }), ...(fields.detail == null ? {} : { detail: fields.detail.slice(0, 300) }) });
}

/** @returns new tools: each conversation has its own record of what it saw */
export function fetchTools(ctx: ReviewContext): FetchTools {
  return new FetchTools({ root: ctx.root, protectedPaths: ctx.protectedPaths, map: ctx.map, retriever: ctx.retriever });
}

/**
 * A review step that a bad reply may end without ending the review.
 * @returns the reason code and message, for a failure of the model's reply
 * @throws the error itself when it is any other kind, such as a model that is not reachable
 */
export function replyFailure(error: unknown): { reason: string; message: string } {
  if (error instanceof ModelOutputError) return { reason: error.reason, message: error.message.slice(0, 200) };
  if (error instanceof ContextOverflowError) return { reason: "model.context_overflow", message: error.message.slice(0, 200) };
  throw error;
}
