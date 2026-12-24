// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import type { Role } from "../model/profiles.ts";
import { TaskTooLargeError } from "../errors.ts";
import { isFile } from "../fsx.ts";
import type { Client } from "../model/client.ts";
import { MESSAGE_OVERHEAD, estimate } from "../model/tokens.ts";
import type { Json } from "../parse.ts";
import type { Task } from "../plan/plan.ts";
import type { RepoMap } from "../repo/map.ts";
import { resolveInWorktree } from "../repo/paths.ts";
import { type InjectionHit, detectInjection, fence } from "../untrusted.ts";

/** One-sentence file summary, or null when none could be made. */
export type Summarize = (path: string, content: string) => Promise<string | null>;

export interface Bundle {
  /** prompt-ready text blocks, each already fenced */
  sections: string[];
  /** their estimated tokens */
  tokens: number;
  /** what did not fit */
  omitted: string[];
  /** instruction-like text found in the repository content of the sections */
  suspicious: InjectionHit[];
}

export interface GatherOptions {
  task: Pick<Task, "id" | "files">;
  root: string;
  /** tokens available for the task text and the bundle */
  budget: number;
  /** protectedPaths: never read into a prompt */
  protectedPaths: readonly string[];
  /** the fenced task description, counted against the budget */
  taskText: string;
  /** text the prompt sends anyway (diagnostics and the diff in a fix round), counted before anything optional */
  reserved?: readonly string[];
  /** one-line summaries of completed tasks */
  done?: readonly string[];
  map?: RepoMap | null;
  /** without it only cached summaries are used */
  summarize?: Summarize | null;
  nonce?: string;
}

const MAX_SUMMARIES = 6;
const MIN_SUMMARY_TOKENS = 20;

/**
 * Context for the implementer and fixer (DESIGN.md 7), in priority order: the task text; the files it changes, in full;
 * the files it reads, in full or as a signature; signatures of their direct imports and importers, then their
 * summaries; completed tasks.
 * @throws TaskTooLargeError when the task and the files it changes do not fit
 */
export async function gather(o: GatherOptions): Promise<Bundle> {
  const { task, root, budget, protectedPaths, map = null, done = [], nonce } = o;
  const required = requiredSections(o);
  const packer = new Packer(budget, required.tokens, required.sections);
  for (const rel of task.files.read) {
    const signature = map?.signature(rel) ?? null;
    if (packer.add(rel, fileSection(root, rel, protectedPaths, nonce), signature !== null) || signature === null) continue;
    packer.add(rel, `Signature of ${rel} (the full file did not fit):\n${fence(signature, nonce)}`);
  }
  if (map !== null) {
    const own = new Set([...task.files.modify, ...task.files.create, ...task.files.read]);
    const related = [...new Set([...own].flatMap((rel) => map.related(rel)))].filter((rel) => !own.has(rel));
    for (const rel of related) packer.add(`signature of ${rel}`, `Signature of ${rel}:\n${fence(map.signature(rel), nonce)}`);
    await addSummaries(map, related, o.summarize ?? null, packer, nonce);
  }
  if (done.length > 0) packer.add("completed tasks", `Completed tasks:\n${fence(done.join("\n"), nonce)}`);
  const suspicious = detectInjection(packer.sections.map((s) => [(s.split("\n", 1)[0] ?? "").trim().replace(/:$/, ""), s] as const));
  return { sections: packer.sections, tokens: packer.used, omitted: [...new Set(packer.omitted)], suspicious };
}

/**
 * The part of the context a task cannot do without: also the plan check's "does it fit" test.
 * @throws TaskTooLargeError
 */
export function requiredSections({ task, root, budget, protectedPaths, taskText, reserved = [], nonce }: GatherOptions): { sections: string[]; tokens: number } {
  const sections = [...new Set([...task.files.modify, ...task.files.create])].map((rel) => fileSection(root, rel, protectedPaths, nonce));
  const total = (list: readonly string[]): number => list.reduce((n, s) => n + estimate(s), 0);
  const used = estimate(taskText) + total(sections);
  const held = total(reserved);
  if (used + held > budget) {
    throw new TaskTooLargeError(`split ${task.id}: its files need ~${used} tokens${held > 0 ? ` (plus ~${held} reserved)` : ""}, the budget is ${budget}`);
  }
  return { sections, tokens: used + held };
}

/** @returns tokens left for a task and its context: the role's context minus system prompt, schema and reserved output */
export async function roomFor(client: Client, role: Role, system: string, schema: Json | null): Promise<number> {
  return (await client.promptRoom(role)) - MESSAGE_OVERHEAD * 2 - estimate(system) - (schema === null ? 0 : estimate(JSON.stringify(schema)));
}

// Adds sections in priority order until one does not fit; that one and every later one are omitted, so the lowest
// priorities are trimmed first.
class Packer {
  readonly sections: string[];
  readonly omitted: string[] = [];
  used: number;
  full = false;
  readonly #budget: number;

  constructor(budget: number, used: number, sections: readonly string[]) {
    this.#budget = budget;
    this.used = used;
    this.sections = [...sections];
  }

  get remaining(): number { return this.#budget - this.used; }

  /** @param hasSmaller the caller has a smaller form to try next, so a miss does not end the packing */
  add(name: string, text: string, hasSmaller = false): boolean {
    const cost = estimate(text);
    if (this.full || cost > this.remaining) {
      if (this.full || !hasSmaller) this.omit(name);
      return false;
    }
    this.sections.push(text);
    this.used += cost;
    return true;
  }

  /** Leave a section out; packing ends here. */
  omit(name: string): void {
    this.full = true;
    this.omitted.push(name);
  }
}

async function addSummaries(map: RepoMap, related: readonly string[], summarize: Summarize | null, packer: Packer, nonce?: string): Promise<void> {
  const lines: string[] = [];
  const section = (): string => `Summaries of related files:\n${fence(lines.join("\n"), nonce)}`;
  for (const rel of related.slice(0, MAX_SUMMARIES)) {
    if (packer.full || packer.remaining < MIN_SUMMARY_TOKENS) return packer.omit("summaries");
    if (summarize !== null && lines.length > 0 && estimate(section()) >= packer.remaining) break;
    const text = await map.summary(rel, summarize ?? undefined);
    if (text !== null) lines.push(`${rel}: ${text}`);
  }
  if (lines.length > 0) packer.add("summaries", section());
}

/** @returns "File <path>:" and the fenced content, or a note for a file that does not exist yet. @throws PathError */
export function fileSection(root: string, rel: string, protectedPaths: readonly string[], nonce?: string): string {
  const full = resolveInWorktree(root, rel, protectedPaths);
  if (!isFile(full)) return `File ${rel}: does not exist yet (the task creates it).`;
  return `File ${rel}:\n${fence(fs.readFileSync(full, "utf8"), nonce)}`;
}
