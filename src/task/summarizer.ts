// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ContextOverflowError, ModelOutputError, ModelUnavailableError } from "../errors.ts";
import type { Client } from "../model/client.ts";
import { BYTES_PER_TOKEN, estimate } from "../model/tokens.ts";
import { renderPrompt } from "../prompts.ts";
import { fence, instructionLike } from "../untrusted.ts";
import { roomFor } from "./gather.ts";

/**
 * One-sentence file summaries from the summarizer role, for the context map (DESIGN.md 5.2). A summary is a nicety: any
 * model problem gives null and the prompt goes without it.
 */
export class Summarizer {
  /** set once the model did not answer; no further call is made */
  unavailable = false;
  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  /** @param taskId for the records; null outside a task */
  async summarize(path: string, content: string, taskId: string | null = null): Promise<string | null> {
    if (this.unavailable) return null;
    try {
      const system = renderPrompt("summarize_system");
      const room = await roomFor(this.#client, "summarizer", system, null);
      const max = Math.max((room - estimate(path) - 50) * BYTES_PER_TOKEN, 0);
      const bytes = Buffer.from(content);
      const body = bytes.length > max ? `${bytes.subarray(0, max).toString("utf8")}\n[the rest of the file is cut]` : content;
      const label = `${taskId === null ? "" : `${taskId}.`}summary:${path}`;
      const { text } = await this.#client.complete("summarizer", { system, user: renderPrompt("summarize_user", { path, content: fence(body) }) }, { label });
      return instructionLike(text) ? null : text;
    } catch (error) {
      if (error instanceof ModelUnavailableError) this.unavailable = true;
      else if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
      return null;
    }
  }
}
