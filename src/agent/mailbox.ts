// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Events } from "../state/events.ts";
import { type Note, Notes } from "../state/notes.ts";
import type { RunStore } from "../state/run-store.ts";
import { clip } from "../text.ts";

const POLL_MS = 1000;

export interface MailboxOptions {
  store: RunStore;
  events: Events;
  taskId: string;
  /** how long a question waits; 0 turns asking off */
  timeoutSec: number;
  sleep?: (ms: number) => Promise<void>;
  /** what an agent does when no answer came; by default it decides itself */
  unanswered?: string;
  /** gets everything the user writes to the agent */
  onWords?: (words: string) => void;
}

/**
 * The user's side of a running agent: their notes reach the agent between turns, and an agent's question waits for their
 * answer. Which notes the agent has seen is kept in run.json ("notesRead"), so a note reaches the agent once, across
 * tasks and after a resume.
 */
export class Mailbox {
  readonly #o: MailboxOptions;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: MailboxOptions) {
    this.#o = options;
    this.#sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  /** @returns the ask callback for the toolbox, or null when asking is turned off */
  get asker(): ((question: string) => Promise<string>) | null {
    return this.#o.timeoutSec > 0 ? (question) => this.ask(question) : null;
  }

  /** @returns notes the agent has not seen yet; they stay unread until commit */
  peek(): Note[] {
    const upTo = this.#o.store.readRun()["notesRead"];
    return new Notes(this.#o.store.dir).read(typeof upTo === "number" ? upTo : 0);
  }

  /** Mark notes as seen and record their events. @param answering the notes answer the agent's question */
  commit(notes: readonly Note[], answering = false): void {
    const last = notes.at(-1);
    if (last === undefined) return;
    this.#o.store.updateRun({ notesRead: last.seq });
    for (const n of notes) {
      this.#o.onWords?.(n.text);
      this.#emit("accepted", "note from the user", `${answering ? "[answers agent question] " : ""}${n.text}`);
    }
  }

  /**
   * Put the agent's question to the user and wait for a note. The question is in run.json ("agentQuestion") and in the
   * events while it waits.
   * @returns the answer, or what to do without one
   */
  async ask(question: string): Promise<string> {
    const { store, taskId, timeoutSec } = this.#o;
    store.updateRun({ agentQuestion: { task: taskId, text: question } });
    this.#emit("question", "agent question", question);
    try {
      for (let waited = 0; waited < timeoutSec * 1000; waited += POLL_MS) {
        const notes = this.peek();
        if (notes.length > 0) {
          this.commit(notes, true);
          return `The user answered: ${notes.map((n) => n.text).join("\n")}`;
        }
        await this.#sleep(POLL_MS);
      }
      const wait = timeoutSec < 120 ? `${timeoutSec} seconds` : `${Math.round(timeoutSec / 60)} minutes`;
      this.#emit("skipped", "agent question timed out", `no answer within ${wait}: ${clip(question, 200)}`);
      return `No answer came within ${wait}. ${this.#o.unanswered ?? "Decide yourself, carefully, and say in finish what you assumed."}`;
    } finally {
      store.updateRun({ agentQuestion: null });
    }
  }

  #emit(kind: "accepted" | "question" | "skipped", subject: string, detail: string): void {
    this.#o.events.emit("task.implement", kind, { task: this.#o.taskId, subject, detail: clip(detail, 300) });
  }
}
