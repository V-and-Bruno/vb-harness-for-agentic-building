// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { isDir, join, writeJson } from "../fsx.ts";

/** What is kept about one model attempt: metadata only, never API keys or headers (I12). */
export interface RecordFields {
  role: string;
  label: string;
  profile?: string | null;
  model?: string | null;
  prompt_hash?: string | null;
  usage?: { in: number; out: number; thinking: number; cached?: number } | null;
  ms?: number | null;
  finish_reason?: string | null;
  outcome: string;
  error_class?: string | null;
  status?: number | null;
  error?: string | null;
}

/** Writes runs/<runId>/records/<n>-<role>-<label>.json, one file per model attempt (DESIGN.md 10.1). */
export class Records {
  readonly #dir: string;
  readonly #transcriptPath: string | null;
  #count: number;

  constructor(dir: string, options: { transcripts?: boolean } = {}) {
    this.#dir = dir;
    this.#transcriptPath = options.transcripts ? join(dir, "..", "transcripts.jsonl") : null;
    // Continue numbering past existing records, so a resumed run never overwrites earlier attempts.
    const numbers = isDir(dir) ? fs.readdirSync(dir).map((f) => Number(/^(\d+)-.*\.json$/.exec(f)?.[1] ?? 0)) : [];
    this.#count = Math.max(0, ...numbers);
  }

  /** @returns the path of the record written */
  write(fields: RecordFields): string {
    this.#count += 1;
    const path = join(this.#dir, `${String(this.#count).padStart(4, "0")}-${slug(fields.role)}-${slug(fields.label)}.json`);
    writeJson(path, fields);
    return path;
  }

  /** Opt-in: append one redacted model turn to transcripts.jsonl for local fine-tuning datasets. Never logs headers/keys (I12). */
  writeTranscript(entry: Record<string, unknown>): void {
    if (this.#transcriptPath === null) return;
    fs.mkdirSync(join(this.#transcriptPath, ".."), { recursive: true });
    fs.appendFileSync(this.#transcriptPath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
}
