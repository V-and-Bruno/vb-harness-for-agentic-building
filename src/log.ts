// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join, sharingSafe } from "./fsx.ts";
import { clip, localStamp } from "./text.ts";

const TOKEN_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:Bearer|token)\s+[A-Za-z0-9._+/=-]{16,}/gi,
  /\bsk[-_][A-Za-z0-9_-]{16,}\b/g,
  /\bfigd_[A-Za-z0-9_-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g,
];
const MAX_DETAIL = 400;

/** @returns text with token-shaped substrings replaced by [REDACTED] */
export function redact(text: unknown): string {
  return TOKEN_PATTERNS.reduce((acc, re) => acc.replace(re, "[REDACTED]"), String(text ?? ""));
}

export interface LogEntry {
  action: string;
  outcome: string;
  detail?: string;
  run?: string;
  task?: string;
}

/**
 * Append-only action log at logs/YYYY-MM-DD.log (local date), one line per action:
 *   <UTC ISO time> run=<id> task=<id> action=<what> outcome=<result> detail="<short text>"
 * Details are single-line, capped and token-scrubbed, so a diff or a credential cannot land in a log.
 */
export class Log {
  readonly #dir: string;
  readonly #clock: () => Date;
  readonly #echo: ((line: string) => void) | null;

  /**
   * @param dir log folder, created on first write
   * @param options.echo also called with each line (the CLI prints it to stderr)
   */
  constructor(dir: string, options: { clock?: () => Date; echo?: ((line: string) => void) | null } = {}) {
    this.#dir = dir;
    this.#clock = options.clock ?? (() => new Date());
    this.#echo = options.echo ?? null;
  }

  /** @returns the line written */
  write({ action, outcome, detail = "", run = "-", task = "-" }: LogEntry): string {
    const time = this.#clock();
    const clean = clip(redact(detail).replace(/[\r\n\t]+/g, " "), MAX_DETAIL).replaceAll('"', "'");
    let line = `${time.toISOString()} run=${safe(run)} task=${safe(task)} action=${safe(action)} outcome=${safe(outcome)}`;
    if (clean !== "") line += ` detail="${clean}"`;
    fs.mkdirSync(this.#dir, { recursive: true });
    sharingSafe(() => fs.appendFileSync(join(this.#dir, `${localStamp(time).date}.log`), `${line}\n`));
    this.#echo?.(line);
    return line;
  }
}

function safe(value: string): string {
  return redact(value).replace(/[\s"']+/g, "_");
}
