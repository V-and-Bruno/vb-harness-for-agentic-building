// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { HarnessError, ParseError } from "../errors.ts";
import { dirname, join, readTextOrNull } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { clip, isoSeconds } from "../text.ts";
import { withGuard } from "./lock.ts";

const MAX_CHARS = 4000;

export interface Note { seq: number; at: string; text: string }

/**
 * Notes from the user to a running agent-mode run, in runs/<runId>/notes.jsonl: steering ("use the existing Button
 * component") and answers to an agent's question. Written by `harness steer` and the app, read by the run between agent
 * turns. A note is the user's own words, so the agent sees it as an instruction, not as untrusted data.
 */
export class Notes {
  readonly #path: string;

  /** @param dir the run's folder */
  constructor(dir: string) {
    this.#path = join(dir, "notes.jsonl");
  }

  /** @returns the note's number. @throws ParseError for an empty note */
  add(text: string, now: Date = new Date()): number {
    const clean = text.trim();
    if (clean === "") throw new ParseError("the note is empty");
    fs.mkdirSync(dirname(this.#path), { recursive: true });
    // Numbered under a guard, so two notes sent at once (the app and harness steer) never share a number.
    const seq = withGuard(`${this.#path}.guard`, 5000, () => {
      const next = this.read().reduce((max, n) => Math.max(max, n.seq), 0) + 1;
      const existing = readTextOrNull(this.#path) ?? "";
      const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
      fs.appendFileSync(this.#path, `${lead}${JSON.stringify({ seq: next, at: isoSeconds(now), text: clip(clean, MAX_CHARS) })}\n`);
      return next;
    });
    if (seq === null) throw new HarnessError("the run's notes are busy; send the note again");
    return seq;
  }

  /** @returns the notes with a higher number than after */
  read(after = 0): Note[] {
    return (readTextOrNull(this.#path) ?? "").split("\n").flatMap((line) => {
      try {
        const note: unknown = line === "" ? null : JSON.parse(line);
        return isObject(note) && typeof note["seq"] === "number" && note["seq"] > after ? [note as unknown as Note] : [];
      } catch {
        return [];
      }
    });
  }
}
