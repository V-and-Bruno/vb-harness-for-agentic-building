// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigError, ParseError, messageOf } from "../errors.ts";
import { isDir, isFile, readJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import type { Pipeline } from "../pipeline.ts";
import { renderReport } from "../report/render.ts";
import { loadRun, stringsOf } from "../report/sources.ts";
import { Events, readEvents } from "../state/events.ts";
import { isAlive } from "../state/lock.ts";
import { Notes } from "../state/notes.ts";
import { reasonText } from "../state/reasons.ts";
import { RunStore, newRunId } from "../state/run-store.ts";
import type { ModelChoice } from "./chats.ts";
import type { EventSink } from "./http.ts";

const RUN_ID = /^r\d{8}-\d{6}-[0-9a-f]{4}$/;
/** Nothing happens in these until the user acts. */
const WAITING = ["waiting", "planned"];
const FINISHED = ["done", "failed", "stopped", "plan_rejected"];
const POLL_MS = 250;
const PING_MS = 15_000;
const MAX_FINISHED_JOBS = 64;

/**
 * What a run with no saved status says: a build that ended at intake before it wrote run.json. Its card would wait for
 * ever, and nothing can resume it.
 */
export const LOST = "this build ended before it saved its status, so its reason was not kept; start it again";

export interface BuildsOptions {
  runsDir: string;
  /** made when a run starts, so config changes apply */
  pipeline: (choice?: ModelChoice | null) => Pick<Pipeline, "start" | "answer" | "resume" | "repair">;
  /** what the build card needs beyond run.json: one-click fixes, whether there is a preview */
  extras?: (run: Json) => Promise<Json>;
  pollMs?: number;
}

interface Job { stopping: boolean; running: boolean; error: string | null }
type Work = (stop: () => boolean) => Promise<unknown>;

/**
 * Build mode (DESIGN.md 11.3, 11.5): a message becomes a pipeline run in the background. Its events stream to the browser,
 * replayed from any number, so a reload loses nothing.
 */
export class Builds {
  readonly #o: BuildsOptions;
  readonly #jobs = new Map<string, Job>();
  readonly #choices = new Map<string, ModelChoice>();

  constructor(options: BuildsOptions) {
    this.#o = options;
  }

  /** @returns whether this object knows the run; a run that has just begun has no folder yet */
  has(id: string): boolean { return this.#jobs.has(id) || (RUN_ID.test(id) && isDir(this.#open(id).dir)); }

  /** @returns the run id. @throws ParseError when the request is empty or the repository is not a folder */
  start(request: string, repo: string, choice?: ModelChoice | null): string {
    if (request.trim() === "") throw new ParseError("write what to build");
    if (!isDir(repo)) throw new ParseError(`the repository ${repo.slice(0, 200)} is not a folder`);
    return this.begin((runId, stop) => {
      if (choice != null) this.#choices.set(runId, choice);
      return this.#o.pipeline(choice).start({ repo, request, runId, stop });
    });
  }

  /** @returns the request for a new build: when the run waits for an answer, with what it was asked and what it asked back */
  withQuestion(id: string, text: string): string {
    if (this.status(id) !== "waiting") return text;
    const store = this.store(id);
    const questions = stringsOf(store.readRun()["questions"]);
    return `${store.readRequest() ?? ""}\n\n## You asked\n\n${questions.map((q) => `- ${q}`).join("\n")}\n\n## The user wrote back\n\n${text}\n\n(If this answers a question, do the request above with it. If it asks for something else, do only that.)`;
  }

  /** Run something that makes a run with the given id, such as the demo. */
  begin(work: (runId: string, stop: () => boolean) => Promise<unknown>): string {
    const id = newRunId();
    this.#background(id, (stop) => work(id, stop));
    return id;
  }

  /** Answer a run's blocking questions. @throws ConfigError, ParseError */
  answer(id: string, answers: unknown): void {
    const questions = stringsOf(this.store(id).readRun()["questions"]);
    if (!Array.isArray(answers) || !answers.every((a) => typeof a === "string")) throw new ParseError("answers must be a list of strings");
    if (questions.length === 0) throw new ConfigError(`run ${id} is not waiting for answers`);
    if (answers.length !== questions.length) throw new ConfigError(`${questions.length} questions need ${questions.length} answers`);
    this.#background(id, (stop) => this.#o.pipeline(this.#choices.get(id)).answer(id, answers, { stop }));
  }

  /** Go on with a stopped or failed run where it left off; finished tasks are kept. @throws ConfigError */
  resume(id: string): string {
    const { status, error } = this.info(id);
    if (error === LOST) throw new ConfigError(LOST);
    if (status !== "stopped" && status !== "failed") throw new ConfigError(`run ${id} cannot be resumed (status: ${String(status)}); only a stopped or failed run can`);
    this.#background(id, (stop) => this.#o.pipeline(this.#choices.get(id)).resume(id, { stop }));
    return id;
  }

  /** Go on with a finished run to fix the mistakes a test proved. @throws ConfigError */
  repair(id: string): string {
    const { status, defects } = this.store(id).readRun();
    if (status !== "done" || !Array.isArray(defects) || defects.length === 0) throw new ConfigError(`run ${id} has nothing to repair`);
    this.#background(id, (stop) => this.#o.pipeline(this.#choices.get(id)).repair(id, { stop }));
    return id;
  }

  /** Ask a run going in this process to stop between tasks. @returns whether one was going. @throws ConfigError */
  stop(id: string): boolean {
    const job = this.#jobs.get(id);
    if (job === undefined) this.store(id); // a build that has just begun has no files yet
    if (job?.running !== true) return false;
    job.stopping = true;
    return true;
  }

  /** whether any build runs now */
  get isBusy(): boolean { return [...this.#jobs.values()].some((j) => j.running); }

  isRunning(id: string): boolean { return this.#jobs.get(id)?.running === true; }

  /** A note to a running agent-mode run, or the answer to its question. @returns the note's number */
  note(id: string, text: unknown): number {
    const store = this.store(id);
    const { mode, status } = store.readRun();
    if (mode !== "agent" || status !== "running") {
      throw new ConfigError(`run ${id} is ${String(status ?? "not started")}${mode === "agent" ? "" : " and not in agent mode"}; only a running agent-mode run reads notes`);
    }
    return new Notes(store.dir).add(String(text ?? ""));
  }

  /** @returns report.md. @throws ConfigError */
  report(id: string): string { return renderReport(loadRun(this.store(id))); }

  /** @returns run.json as the app shows it (see #shown). @throws ConfigError when there is no such run */
  info(id: string): Json {
    const store = this.#open(id);
    if (!RUN_ID.test(id) || !(store.exists() || isFile(store.eventsPath))) throw new ConfigError(`no run ${id.slice(0, 40)}`);
    return this.#shown(store);
  }

  /** @returns the run's status, or null when there is no such run or it says nothing yet */
  status(id: string): string | null {
    try {
      const { status } = this.info(id);
      return typeof status === "string" ? status : null;
    } catch {
      return null;
    }
  }

  /** When a waiting run asked its question; 0 for a run from before that was noted. */
  askedAt(id: string): number { return Date.parse(String(this.#open(id).readRun()["askedAt"] ?? "")) || 0; }

  /** Whether a build is still going: not finished, and not waiting for the user. */
  isGoing(id: string): boolean {
    const status = this.status(id);
    return status !== null && !FINISHED.includes(status) && !WAITING.includes(status);
  }

  /** Send events after a number, then follow the run until it stops changing. */
  async events(id: string, after: number, sink: EventSink): Promise<void> {
    if (!RUN_ID.test(id)) throw new ConfigError(`no run ${id.slice(0, 40)}`);
    const store = this.#open(id);
    let [seq, seen, sent, failed, extrasFor, lastSent] = [after, "", "", false, "", performance.now()];
    let extras: Json = {};
    const send = (name: string, data: unknown, number?: number): void => {
      sink.event(name, data, number);
      lastSent = performance.now();
    };
    while (!sink.closed) {
      // Read before the events: a run that has just ended has written its last event by then.
      const job = this.#jobs.get(id);
      const running = job?.running === true;
      const error = job?.error ?? null;
      const run = this.#shown(store);
      const stat = fs.statSync(store.eventsPath, { throwIfNoEntry: false });
      const sig = stat === undefined ? "" : `${stat.size} ${stat.mtimeMs}`;
      if (sig !== seen) {
        for (const e of readEvents(store.eventsPath, seq)) {
          send("event", { ...e, reasonText: e.reason ? reasonText(e.reason) : null }, e.seq);
          seq = e.seq;
        }
        seen = sig;
      }
      const key = JSON.stringify([run["status"], run["repo"], run["worktree"], run["setupNeeds"]]);
      if (key !== extrasFor) [extras, extrasFor] = [await (this.#o.extras?.(run) ?? {}), key];
      const { status = null, questions, questionOptions, askedAt, exitCode, branch, agentQuestion, mode, error: why, edits, defects, unchecked } = run;
      const view = { status, questions, questionOptions, askedAt, exitCode, branch, agentQuestion, mode, error: why, edits, defects, unchecked, tasks: tasksOf(store), stopping: running && job?.stopping === true, ...extras };
      const text = JSON.stringify(view);
      if (text !== sent) {
        send("run", view);
        sent = text;
      }
      if (error !== null && !failed) {
        send("failed", { error });
        failed = true;
      }
      if (!running && (error !== null || FINISHED.includes(String(status)) || WAITING.includes(String(status)))) return send("end", { status });
      if (performance.now() - lastSent > PING_MS) send("ping", {});
      await sleep(this.#o.pollMs ?? POLL_MS);
    }
  }

  /** @returns the run's files. @throws ConfigError when there is no such run */
  store(id: string): RunStore {
    const store = this.#open(id);
    if (!RUN_ID.test(id) || !store.exists()) throw new ConfigError(`no run ${id.slice(0, 40)}`);
    return store;
  }

  #open(id: string): RunStore { return new RunStore(this.#o.runsDir, id); }

  // run.json, but a run nobody works on any more (the app or terminal that ran it was closed) says "stopped", or "failed"
  // when it never saved a status at all.
  #shown(store: RunStore): Json {
    const run = store.readRun();
    if (![undefined, null, "running", "planning", "starting"].includes(run["status"] as string) || this.isRunning(store.runId) || isHeld(store)) return run;
    if (run["status"] == null) return { ...run, status: "failed", exitCode: 2, error: LOST };
    return { ...run, status: "stopped", interrupted: true };
  }

  #background(id: string, work: Work): void {
    if (this.isRunning(id)) throw new ConfigError(`run ${id} is busy`);
    const done = [...this.#jobs].filter(([old, j]) => !j.running && old !== id);
    for (const [old] of done.slice(0, Math.max(0, done.length - MAX_FINISHED_JOBS))) {
      this.#jobs.delete(old);
      const status = String(this.#open(old).readRun()["status"] ?? "");
      if (status === "done" || status === "plan_rejected") this.#choices.delete(old);
    }
    const job: Job = { stopping: false, running: true, error: null };
    this.#jobs.delete(id); // so the map stays in order of start
    this.#jobs.set(id, job);
    void (async () => {
      try {
        await work(() => job.stopping);
      } catch (error) {
        job.error = messageOf(error).slice(0, 500);
        this.#crashed(id, job.error);
      } finally {
        job.running = false;
      }
    })();
  }

  // A run that raised would otherwise stay "running" for ever: record the error and mark it failed.
  #crashed(id: string, message: string): void {
    const store = this.#open(id);
    if (!store.exists() || FINISHED.includes(String(store.readRun()["status"]))) return;
    new Events(store.eventsPath, id).emit("report", "rejected", { reason: "harness.crashed", detail: message });
    store.updateRun({ status: "failed", exitCode: 1, error: message });
  }
}

// Whether a live process (such as the command line) works on the run.
function isHeld(store: RunStore): boolean {
  try {
    const holder = readJson(store.lockPath);
    return isObject(holder) && typeof holder["pid"] === "number" && isAlive(holder["pid"]);
  } catch {
    return false;
  }
}

// The plan as the progress view needs it. Titles are the model's; the page shows them as text.
function tasksOf(store: RunStore): Json[] {
  try {
    const plan = readJson(store.planPath);
    const tasks = isObject(plan) && Array.isArray(plan["tasks"]) ? plan["tasks"].filter(isObject) : [];
    return tasks.map((t) => ({ id: t["id"], title: t["title"], dependsOn: stringsOf(t["dependsOn"]) }));
  } catch {
    return []; // no plan yet
  }
}
