// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

/** Base class for every error the harness raises on purpose. */
export class HarnessError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * A shape from outside (model JSON, config, cache, run state) did not match what its parser expects.
 * The message names the exact location, e.g. "tasks[2].files.modify: expected array of strings, got null".
 */
export class ParseError extends HarnessError {}

/** A subprocess could not be started because its executable was not found. */
export class CommandNotFoundError extends HarnessError {}

/** An argument was refused before reaching a subprocess (e.g. a cmd.exe metacharacter for a batch file). */
export class UnsafeArgumentError extends HarnessError {}

/** The server answered, but the answer is unusable (empty, cut off, not JSON, wrong shape). The run goes on. */
export class ModelOutputError extends HarnessError {
  /** A reason code from DESIGN.md section 10.3, e.g. "model.invalid_json". */
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/** The model server is down, busy or misconfigured (connection refused, timeout, HTTP 429/503, other errors). */
export class ModelUnavailableError extends HarnessError {}

/** The request does not fit the model's context. Callers trim or split; the client never trims silently. */
export class ContextOverflowError extends HarnessError {}

/** A task's required context (intent, acceptance, files) does not fit; the planner must split it. */
export class TaskTooLargeError extends HarnessError {}

/** A path was refused before any read or write (I2): outside the worktree, absolute, or protected. */
export class PathError extends HarnessError {
  /** "edit.outside_worktree" or "edit.protected_path". */
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/** A git command failed, or was not on the allowlist (DESIGN.md 9.2). */
export class GitError extends HarnessError {}

/** The configuration or the environment does not allow a run (exit code 2), e.g. no stack matches the repo. */
export class ConfigError extends HarnessError {}

/** @returns the message of anything thrown */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** @returns the system error code ("ENOENT"), or undefined */
export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}
