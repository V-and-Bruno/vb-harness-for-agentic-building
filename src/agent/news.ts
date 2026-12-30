// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { CHECK_TOOLS } from "./toolbox.ts";

/** So many calls in a row that show nothing new end an investigation. */
const QUIET_CALLS = 3;

/**
 * Notices when an investigation learns nothing any more. A line of code counts once, whether it was read or found by a
 * search; so does a name in a folder, and the outcome of a check. What was seen stays seen after the conversation dropped
 * it, as the findings are built from every call.
 */
export class News {
  readonly #seen = new Set<string>();
  #quiet = 0;
  #hasRead = false;

  /** @param output what the tool returned, without a fence */
  add(tool: string, args: Readonly<Record<string, unknown>>, output: string): void {
    const before = this.#seen.size;
    for (const line of linesOf(tool, args, output)) this.#seen.add(line);
    const isNew = this.#seen.size > before;
    if (isNew && tool === "read_file") this.#hasRead = true;
    this.#quiet = isNew ? 0 : this.#quiet + 1;
  }

  /** Never before some code was read: until then, quiet calls are searches in the wrong place. */
  get isOver(): boolean { return this.#hasRead && this.#quiet >= QUIET_CALLS; }
}

function linesOf(tool: string, args: Readonly<Record<string, unknown>>, output: string): string[] {
  if (/^\s*(?:error:|no match\b|no definition\b)/i.test(output)) return [];
  if (CHECK_TOOLS.includes(tool)) return [`${tool} ${output.split("\n", 1)[0]?.replace(/\d+/g, "#")}`]; // the times differ at each run
  const [head = "", ...rest] = output.split(/\r?\n/);
  if (tool === "read_file") {
    const path = /^(.+?) lines \d+-\d+ of \d+/.exec(head)?.[1] ?? String(args["path"] ?? "");
    return rest.flatMap((l) => {
      const m = /^\s*(\d+)\|(.*)$/.exec(l);
      return m === null || m[2]?.trim() === "" ? [] : [`${path}:${m[1]}: ${m[2]?.trim()}`];
    });
  }
  return output.split(/\r?\n/).flatMap((l) => {
    const hit = /^(.+?):(\d+): ?(.*)$/.exec(l.trim());
    if (hit !== null) return [`${hit[1]}:${hit[2]}: ${hit[3]?.trim()}`];
    return l.trim() === "" || l === head || l.startsWith("(") ? [] : [`${tool === "list_dir" ? head : ""}${l.trim()}`];
  });
}
