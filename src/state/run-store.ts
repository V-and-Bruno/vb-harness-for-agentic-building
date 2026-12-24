// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import { codeOf } from "../errors.ts";
import { isFile, join, readJson, readTextOrNull, writeAtomic, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { localStamp } from "../text.ts";

/** @returns e.g. "r20261016-142233-a1b2" */
export function newRunId(now: Date = new Date()): string {
  return `r${localStamp(now).compact}-${randomBytes(2).toString("hex")}`;
}

/** Files of one run under runs/<runId>/ (DESIGN.md 10.1). Every write is atomic. */
export class RunStore {
  readonly runId: string;
  readonly dir: string;

  constructor(runsDir: string, runId: string) {
    this.runId = runId;
    this.dir = join(runsDir, runId);
  }

  get eventsPath(): string { return join(this.dir, "events.jsonl"); }
  get recordsDir(): string { return join(this.dir, "records"); }
  get planPath(): string { return join(this.dir, "plan.json"); }
  get baselinePath(): string { return join(this.dir, "baseline.json"); }
  get lockPath(): string { return join(this.dir, "harness.lock"); }
  get finalReviewPath(): string { return join(this.dir, "final_review.json"); }
  get reportPath(): string { return join(this.dir, "report.md"); }

  /** @returns the folder of one task's files */
  taskDir(id: string): string { return join(this.dir, "tasks", id); }

  /** Save the feature request as request.md. */
  writeRequest(text: string): void { writeAtomic(join(this.dir, "request.md"), text); }

  /** @returns the feature request, or null */
  readRequest(): string | null { return readTextOrNull(join(this.dir, "request.md")); }

  /** @returns whether the run has a run.json */
  exists(): boolean { return isFile(join(this.dir, "run.json")); }

  /** Replace run.json. */
  writeRun(data: Json): void { writeJson(join(this.dir, "run.json"), data); }

  /** @returns run.json, or {} when there is none yet */
  readRun(): Json { return readObject(join(this.dir, "run.json")) ?? {}; }

  /** Merge fields into run.json. @returns the new content */
  updateRun(fields: Json): Json {
    const data = { ...this.readRun(), ...fields };
    this.writeRun(data);
    return data;
  }

  /** @param data state, fixRounds, commit, reason, touched, created */
  writeTaskState(id: string, data: Json): void { writeJson(join(this.taskDir(id), "state.json"), data); }

  /** @returns a task's state.json, or null */
  readTaskState(id: string): Json | null { return readObject(join(this.taskDir(id), "state.json")); }

  /**
   * Write one of a task's files, e.g. "gates-1.json" or "blocked.patch".
   * @param content text as it is, or data written as JSON
   * @returns the path written
   */
  writeTaskFile(id: string, name: string, content: string | object): string {
    const path = join(this.taskDir(id), name);
    if (typeof content === "string") writeAtomic(path, content);
    else writeJson(path, content);
    return path;
  }
}

function readObject(path: string): Json | null {
  try {
    const value = readJson(path);
    return isObject(value) ? value : null;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}
