// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// The message for a task's commit: "<type>: <title>" in Conventional Commits form when the plan gave a type, then a
// trailer from the config template.

export const PLACEHOLDERS = ["model", "version", "checks", "gates"] as const;
export const DEFAULT_TRAILER = "Gates passed: {gates}";

/** The parts of a plan task a commit message needs. */
export interface CommitTask {
  id: string;
  title: string;
  type: string | null;
}

export interface CommitParts {
  task: CommitTask;
  /** the trailer template (config commit.trailer) */
  template: string;
  /** the implementer's model id */
  model: string;
  version: string;
  /** gates that passed for this task */
  gates: readonly string[];
}

/** @returns the full commit message */
export function buildCommitMessage({ task, template, model, version, gates }: CommitParts): string {
  const values = new Map([["model", model], ["version", version], ["checks", String(gates.length)], ["gates", gates.join(", ")]]);
  // "{checks} checks passed" reads "1 check passed" for one: the noun after the count follows it.
  const counted = template.replace(/\{checks\} (check|gate)s\b/g, (_, noun: string) => `{checks} ${noun}${gates.length === 1 ? "" : "s"}`);
  const trailer = counted.replace(/\{(\w+)\}/g, (whole, name: string) => values.get(name) ?? whole).trimEnd();
  const own = `Harness-Task: ${task.id}`;
  return `${commitSubject(task)}\n\n${trailer === "" ? own : `${trailer}\n${own}`}`;
}

/** @returns whether a commit (its full message and subject line) belongs to task */
export function commitMatchesTask(message: string, subject: string, task: CommitTask): boolean {
  const trailers = message.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("Harness-Task:"));
  if (trailers.length > 0) return trailers.includes(`Harness-Task: ${task.id}`);
  return subject === commitSubject(task) || subject.startsWith(`${task.id}: `);
}

/** @returns "feat: add the badge" with a type, "T1: Add the badge" without */
export function commitSubject(task: CommitTask): string {
  if (task.type === null) return `${task.id}: ${task.title}`;
  const prefix = `${task.type}:`;
  let title = task.title;
  if (title.toLowerCase().startsWith(prefix.toLowerCase())) title = title.slice(prefix.length).trimStart();
  if (/^[A-Z][a-z]/.test(title)) title = title.charAt(0).toLowerCase() + title.slice(1);
  return `${task.type}: ${title}`;
}
