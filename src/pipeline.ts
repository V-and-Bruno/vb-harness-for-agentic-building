// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import fs from "node:fs";
import { investigate } from "./agent/investigator.ts";
import type { Config } from "./config.ts";
import { ConfigError, GitError, ModelOutputError, ParseError } from "./errors.ts";
import type { Env } from "./exec.ts";
import { Designs, figmaLinks } from "./figma/designs.ts";
import type { Download } from "./figma/download.ts";
import { FigmaSource } from "./figma/source.ts";
import { FigmaTools } from "./figma/tools.ts";
import { absolute, isFile, join, readJson, writeJson } from "./fsx.ts";
import type { Results } from "./gates/baseline.ts";
import { isoSeconds } from "./text.ts";
import { type Diagnostic, danglingTestsOption } from "./gates/gate.ts";
import { type Setup, discard, intake, observe, reattach } from "./intake.ts";
import type { Client } from "./model/client.ts";
import { Http, type HttpLike } from "./model/http.ts";
import type { Json } from "./parse.ts";
import { type Issue, checkPlan, testGates, unavailableGates } from "./plan/checks.ts";
import { type Plan, parsePlan, planJson } from "./plan/plan.ts";
import { Planner } from "./plan/planner.ts";
import { planRepairs, readDefects, writeDefects } from "./review/defects.ts";
import { renderPrompt } from "./prompts.ts";
import { RepoMap } from "./repo/map.ts";
import { RUN_ID } from "./repo/worktree.ts";
import { isScoot, scootConfig, scootPlan } from "./scoot/stack.ts";
import { Run, type RunOutcome } from "./run.ts";
import { stringsOf } from "./report/sources.ts";
import { checkIdentity, currentIdentity } from "./state/identity.ts";
import { acquireLock } from "./state/lock.ts";
import { RunStore, newRunId } from "./state/run-store.ts";
import { EDIT_SET_SCHEMA } from "./task/edits.ts";
import { roomFor } from "./task/gather.ts";

export const EXIT_WAITING = 3;

/** How a command on a run ended. */
export interface RunResult {
  runId: string;
  /** the run's status: planned, plan_rejected, waiting, dry_run, done, failed or stopped */
  status: string;
  exitCode: number;
  outcome: RunOutcome | null;
  /** blocking questions, when waiting */
  questions: string[];
  /** plan problems, when the plan was rejected */
  issues: Issue[];
  planPath: string | null;
  /** why it failed before any task ran */
  error: string | null;
  /** what a dry run found */
  dryRun: Json | null;
}

export interface PipelineOptions {
  config: Config;
  /** where runs/ lives (next to the config file) */
  home: string;
  /** the process environment */
  env: Env;
  /** records go into the run's folder */
  clientFor: (store: RunStore) => Client;
  /** how linked designs are fetched */
  figmaHttp?: HttpLike;
  /** how pictures of them are fetched */
  figmaDownload?: Download;
}

export interface GoOptions {
  /** true ends the run "stopped" at the next safe point (see Run.execute) */
  stop?: (() => boolean) | undefined;
}

export interface StartOptions extends GoOptions {
  repo: string;
  /** feature request text; with a plan it is still the context the implementer, fixer and reviewers see */
  request?: string | null;
  /** a plan in its JSON form (--from-plan) */
  plan?: unknown;
  /** stop after planning */
  planOnly?: boolean;
  /** a new run id chosen by the caller (the app shows it before intake ends) */
  runId?: string;
  /** stop after intake, the baseline and the checks of a given plan: no model call */
  dryRun?: boolean;
}

/** Continue although the harness version or prompts changed (state/identity.ts). */
export interface ContinueOptions extends GoOptions { acceptChanges?: boolean }

/** A run in progress, held by this process. */
interface Session { store: RunStore; setup: Setup; client: Client; stop: (() => boolean) | undefined; config: Config }

/**
 * The run lifecycle behind harness run, answer and resume: intake, planning (with blocking questions), execution, and
 * picking a stopped run up again. One process per run at a time (harness.lock).
 */
export class Pipeline {
  readonly config: Config;
  readonly #o: PipelineOptions;
  readonly #runsDir: string;
  readonly #cacheDir: string;
  readonly #figma: FigmaSource;

  constructor(options: PipelineOptions) {
    const { config, home } = options;
    // Agent mode plans larger tasks: an agent reads and checks its way through them instead of answering once.
    this.config = config.mode === "agent" ? { ...config, limits: { ...config.limits, maxFilesPerTask: config.agent.maxFilesPerTask } } : config;
    this.#o = options;
    this.#runsDir = join(home, "runs");
    this.#cacheDir = join(home, ".cache");
    this.#figma = new FigmaSource({ env: options.env, tokenEnv: config.figmaTokenEnv, http: options.figmaHttp ?? new Http(), download: options.figmaDownload });
  }

  /** @throws GitError, ConfigError, ParseError, ModelUnavailableError */
  async start(o: StartOptions): Promise<RunResult> {
    const hasPlan = o.plan != null;
    if (o.request == null && !hasPlan) throw new TypeError("give a request, a plan, or both");
    const store = new RunStore(this.#runsDir, o.runId ?? newRunId());
    if (o.runId !== undefined && store.exists()) throw new ConfigError(`run ${o.runId} already exists`);
    return this.#locked(store, async () => {
      const setup = await this.#intake(store, o.repo);
      const config = this.#configFor(setup);
      store.updateRun({ ...this.#produced(config), figmaLinks: linksOf(o.request ?? "") });
      const request = await this.#withDesign(store, setup, o.request ?? null);
      if (o.dryRun === true) return this.#dryRun(setup, request, o.plan ?? null);
      const red = stringsOf(store.readRun()["baselineFailing"]);
      if (config.requireGreenBaseline && red.length > 0) {
        if (hasPlan) writeJson(store.planPath, normalizedPlan(o.plan));
        await discard(setup.worktree);
        return this.#redBaseline(store, red, setup.baseline, hasPlan);
      }
      const session = this.#session(store, setup, o);
      store.updateRun({ planOnly: o.planOnly === true });
      if (request !== null) store.writeRequest(request);
      if (!hasPlan) return this.#planAndRun(session, request ?? "", []);
      const plan = parsePlan(o.plan, setup.worktree.root);
      return this.#planned(session, plan, this.#checkGiven(setup, plan, request, await this.#editBudget(session.client, session.config)));
    });
  }

  /**
   * Record answers to the blocking questions, replan with them, and continue.
   * @param answers one per blocking question, in order
   * @throws ConfigError when the run is not waiting, the number of answers is wrong, or what produced the run changed
   */
  answer(runId: string, answers: readonly string[], o: ContinueOptions = {}): Promise<RunResult> {
    const store = this.#storeFor(runId);
    return this.#locked(store, async () => {
      const run = store.readRun();
      if (run["status"] !== "waiting") throw new ConfigError(`run ${runId} is not waiting for answers (status: ${String(run["status"])})`);
      const questions = stringsOf(run["questions"]);
      if (answers.length !== questions.length) throw new ConfigError(`run ${runId} has ${questions.length} blocking questions; got ${answers.length} answers`);
      const session = this.#pickUp(store, run, o);
      const pairs = [...answersOf(run), ...questions.map((q, i): [string, string] => [q, answers[i] ?? ""])];
      const questionRounds = (typeof run["questionRounds"] === "number" ? run["questionRounds"] : answersOf(run).length) + 1;
      store.updateRun({ answers: pairs, questionRounds, questions: [], questionOptions: [], status: "planning" });
      return this.#planAndRun(session, requestOf(store), pairs);
    });
  }

  /** @returns the blocking questions a waiting run asks. @throws ConfigError when there is no such run */
  questions(runId: string): string[] {
    return stringsOf(this.#storeFor(runId).readRun()["questions"]);
  }

  /**
   * Continue a stopped or crashed run where it left off.
   * @throws ConfigError when the run is unknown, a dry run, locked by another process, or what produced it changed
   */
  resume(runId: string, o: ContinueOptions = {}): Promise<RunResult> {
    const store = this.#storeFor(runId);
    return this.#locked(store, async () => {
      const run = store.readRun();
      const { status } = run;
      if (status === "waiting") return waiting(store);
      if (status === "stopped" && stringsOf(run["questions"]).length > 0) return ask(store);
      if (status === "dry_run") throw new ConfigError(`run ${runId} was a dry run and has no worktree; start a new run without --dry-run`);
      const session = this.#pickUp(store, run, o);
      if (status === "planning" || !isFile(store.planPath)) return this.#planAndRun(session, requestOf(store), answersOf(run));
      const { setup, client } = session;
      const plan = parsePlan(readJson(store.planPath), setup.worktree.root);
      if (status !== "planned" && status !== "plan_rejected") return this.#execute(session, plan, true);
      store.updateRun({ planOnly: false });
      return this.#planned(session, plan, this.#checkGiven(setup, plan, store.readRequest(), await this.#editBudget(client, session.config)));
    });
  }

  /**
   * Go on with a finished run to fix the mistakes its review proved. Each becomes one more task with its failing test; one
   * that does not work is undone, and the run stays finished.
   * @throws ConfigError as resume, and when there is nothing to repair
   */
  repair(runId: string, o: ContinueOptions = {}): Promise<RunResult> {
    const store = this.#storeFor(runId);
    return this.#locked(store, async () => {
      const run = store.readRun();
      const defects = readDefects(store);
      if (run["status"] !== "done" || defects.length === 0) throw new ConfigError(`run ${runId} has no proven mistakes to repair`);
      const session = this.#pickUp(store, run, o);
      const plan = planRepairs(store, parsePlan(readJson(store.planPath), session.setup.worktree.root), defects);
      writeJson(store.planPath, planJson(plan));
      writeDefects(store, []); // each is with its task now
      store.updateRun({ defects: [], status: "running" });
      return this.#execute(session, plan, true);
    });
  }

  // --- the steps ---

  async #intake(store: RunStore, repo: string): Promise<Setup> {
    try {
      return await intake({ config: this.config, repo, store, env: this.#o.env, cacheDir: this.#cacheDir });
    } catch (error) {
      if (error instanceof GitError || error instanceof ConfigError) {
        // Keep the reason: without run.json the app and `harness status` had nothing to show for a run that never got
        // past intake (a field run's three attempts left only "stage_started").
        store.updateRun({ status: "failed", exitCode: 2, error: error.message, stage: "intake", repo: absolute(repo), mode: this.config.mode });
      }
      throw error;
    }
  }

  // After intake and not earlier: the app can only show why a run failed once the run exists. No model was called yet.
  async #withDesign(store: RunStore, setup: Setup, request: string | null): Promise<string | null> {
    if (request === null) return null;
    try {
      return await new Designs(this.#figma).expand(request);
    } catch (error) {
      if (error instanceof ConfigError) {
        store.updateRun({ status: "failed", exitCode: 1, error: error.message, stage: "intake" });
        await discard(setup.worktree);
      }
      throw error;
    }
  }

  #configFor({ stack }: Setup): Config { return isScoot(stack) ? scootConfig(this.config) : this.config; }

  #session(store: RunStore, given: Setup, { stop }: GoOptions): Session {
    // A site that is not ready fails its own check before the run too. That excuses nothing here: the check must pass.
    const setup = isScoot(given.stack) ? { ...given, baseline: new Map([...given.baseline].filter(([, r]) => r.status === "skipped")) } : given;
    return { store, setup, client: observe(this.#o.clientFor(store), setup.events), stop, config: this.#configFor(setup) };
  }

  // Each accepted change becomes an event (the report lists them), and the run takes the current identity, so the next
  // resume compares against what ran last.
  #pickUp(store: RunStore, run: Json, o: ContinueOptions): Session {
    const setup = reattach({ config: this.config, store, env: this.#o.env, cacheDir: this.#cacheDir });
    const config = this.#configFor(setup);
    const warnings = checkIdentity(run["identity"], currentIdentity(config), o.acceptChanges === true);
    for (const w of warnings) setup.events.emit("intake", "accepted", { subject: "identity", detail: w.slice(0, 300) });
    store.updateRun(this.#produced(config));
    return this.#session(store, setup, o);
  }

  /** @returns what produces the run, for run.json */
  #produced(config: Config): Json {
    return { identity: currentIdentity(config), review: config.review, mode: config.mode };
  }

  // Plan with the model, then go on as planned. A planner that never produced a usable plan ends the run "failed" with
  // the reason, so status, the report and --json say what happened instead of leaving it "planning".
  async #planAndRun(session: Session, request: string, answers: [string, string][]): Promise<RunResult> {
    const { store, setup, client, config } = session;
    if (session.stop?.() === true) {
      fs.rmSync(store.planPath, { force: true }); // a plan from before the user's answers must not come back
      return stoppedEarly(store);
    }
    if (isScoot(setup.stack)) return this.#planned(session, scootPlan(), []);
    const map = new RepoMap(setup.worktree.root, { cacheDir: this.#cacheDir, protectedPaths: setup.stack.protectedPaths });
    try {
      const findings = config.mode === "agent" && config.agent.investigate ? await investigate({ ...setup, client, config, request }) : null;
      const answeredRounds = typeof store.readRun()["questionRounds"] === "number" ? (store.readRun()["questionRounds"] as number) : answers.length;
      const { plan, issues } = await new Planner({ client, config, events: setup.events })
        .plan({ request, root: setup.worktree.root, stack: setup.stack, map, answers, answeredRounds, findings, unavailable: unavailableGates(setup.baseline) });
      return await this.#planned(session, plan, issues, map);
    } catch (error) {
      if (!(error instanceof ModelOutputError)) throw error;
      const message = `planning failed: ${error.message}. Check your planner model/profile, simplify the request, or pass --from-plan.`.slice(0, 500);
      store.updateRun({ status: "failed", exitCode: 1, error: message });
      return result(store, "failed", 1, { error: message });
    }
  }

  // After planning: stop on problems, on blocking questions or for --plan-only; otherwise run the tasks.
  async #planned(session: Session, plan: Plan, issues: Issue[], map?: RepoMap): Promise<RunResult> {
    const { store, setup } = session;
    const { planPath } = store;
    writeJson(planPath, planJson(plan));
    if (issues.length > 0) {
      const error = `plan rejected (${issues.length} problem(s)); edit ${planPath} and run harness resume ${store.runId}`;
      store.updateRun({ status: "plan_rejected", exitCode: 1, error });
      return result(store, "plan_rejected", 1, { issues, planPath, error });
    }
    const asked = plan.questions.filter((q) => q.blocking);
    const questions = asked.map((q) => q.text);
    if (questions.length > 0) {
      for (const q of questions) setup.events.emit("plan", "question", { detail: q.slice(0, 300) });
      store.updateRun({ questions, questionOptions: asked.map((q) => q.options) });
      return session.stop?.() === true ? stoppedEarly(store) : ask(store); // who has just said stop is asked when the run goes on
    }
    if (store.readRun()["planOnly"] === true) {
      store.updateRun({ status: "planned", exitCode: 0 });
      return result(store, "planned", 0, { planPath });
    }
    return this.#execute(session, plan, false, map);
  }

  async #execute({ store, setup, client, stop, config }: Session, plan: Plan, resume: boolean, map?: RepoMap): Promise<RunResult> {
    const outcome = await new Run({ config, client, setup, cacheDir: this.#cacheDir, stop, map, figma: new FigmaTools(this.#figma, ...stringsOf(store.readRun()["figmaLinks"])) }).execute(plan, resume);
    return result(store, String(store.readRun()["status"]), outcome.exitCode, { outcome, planPath: store.planPath });
  }

  /** @returns the implementer's room for a task, or null in agent mode where files are read in ranges */
  #editBudget(client: Client, config = this.config): Promise<number | null> {
    if (config.mode === "agent") return Promise.resolve(null);
    const rules = renderPrompt("edit_rules", { files: "", tests: [], readonlyTests: [], deletes: "", rewriteBytes: config.limits.wholeFileRewriteMaxBytes });
    return roomFor(client, "implementer", renderPrompt("implement_system", { rules }), EDIT_SET_SCHEMA);
  }

  // A plan from a file (or edited after --plan-only) is checked like a planner's, without replanning.
  #checkGiven({ worktree, stack, baseline, events }: Setup, plan: Plan, request: string | null, budget: number | null): Issue[] {
    const issues = checkPlan(plan, { root: worktree.root, maxFiles: this.config.limits.maxFilesPerTask, protectedPaths: stack.protectedPaths, gates: [...stack.gates.keys()],
      budget, unavailable: unavailableGates(baseline), testGates: testGates(stack), request });
    for (const { task, reason, message } of issues) events.emit("plan.check", "rejected", { reason, detail: message.slice(0, 300), ...(task === null ? {} : { task }) });
    return issues;
  }

  // Intake and the baseline have run; a given plan is checked too, except against the context budget, which needs the
  // model. Nothing is planned or implemented, and the worktree is removed again (the branch stays, like every run's).
  async #dryRun(setup: Setup, request: string | null, rawPlan: unknown): Promise<RunResult> {
    const { store, stack, worktree, baseline, events } = setup;
    const plan = rawPlan === null ? null : parsePlan(rawPlan, worktree.root);
    const issues = plan === null ? [] : this.#checkGiven(setup, plan, request, null);
    if (request !== null) store.writeRequest(request);
    const red = stringsOf(store.readRun()["baselineFailing"]);
    const { requireGreenBaseline } = this.config;
    const dryRun: Json = {
      stack: stack.name, baseSha: worktree.baseSha, branch: worktree.branch, baselineFailing: red, requireGreenBaseline,
      gates: [...baseline.values()].map((r) => ({ gate: r.gate, status: r.status, problems: r.diagnostics.length, reason: r.reason, argv: r.argv,
        firstLine: r.status === "failed" || r.status === "timeout" ? firstLine(r.diagnostics[0]) : null })),
      warnings: [...stack.gates.values()].flatMap((gate) => {
        const option = danglingTestsOption(gate);
        return option === null ? [] : [`gate ${gate.name}: option ${option} before {tests} has no value when {tests} is empty (baseline/integration); add suiteArgv or remove ${option}`];
      }),
      next: plan !== null ? `run the plan's ${plan.tasks.length} task(s)` : request !== null ? "plan the request with the model" : null,
    };
    const exitCode = issues.length > 0 ? 1 : requireGreenBaseline && red.length > 0 ? 2 : 0;
    await worktree.remove(true);
    events.emit("intake", "accepted", { subject: "dry run", detail: "stopped after intake and the checks: no model was called" });
    store.updateRun({ status: "dry_run", exitCode, dryRun });
    return result(store, "dry_run", exitCode, { issues, dryRun });
  }

  // requireGreenBaseline: the run stops after intake, before any model call, and says which checks were red and the
  // first problem of each, in words a newcomer can act on.
  #redBaseline(store: RunStore, red: readonly string[], baseline: Results, hasPlan: boolean): RunResult {
    const lines = red.map((gate) => {
      const first = baseline.get(gate)?.diagnostics[0];
      const where = first?.file == null ? "" : `${first.file}${first.line === null ? "" : `:${first.line}`}: `;
      return `- ${gate}: ${where}${firstLine(first) ?? ""}`;
    });
    const planPath = hasPlan ? store.planPath : null;
    const error = "Your project's own checks already fail before any change, so this careful run stops here (requireGreenBaseline):\n" +
      `${lines.join("\n")}${planPath === null ? "" : `\nYour plan was saved to ${planPath}.`}\n` +
      "Fix them in the project, or choose Balanced (Settings → How runs work): it builds anyway and judges each task only on new problems.";
    store.updateRun({ status: "failed", exitCode: 2, error });
    return result(store, "failed", 2, { planPath, error });
  }

  // --- helpers ---

  #storeFor(runId: string): RunStore {
    if (!RUN_ID.test(runId)) {
      throw new ConfigError(`run id ${JSON.stringify(runId)}: expected 1-64 characters starting with a letter or digit (letters, digits, - or _)`);
    }
    const store = new RunStore(this.#runsDir, runId);
    if (!store.exists()) throw new ConfigError(`no run ${runId} under runs/`);
    return store;
  }

  async #locked<T>(store: RunStore, work: () => Promise<T>): Promise<T> {
    const release = acquireLock(store.lockPath);
    if (release === null) throw new ConfigError(`run ${store.runId} is in use by another harness process`);
    try {
      return await work();
    } finally {
      release();
    }
  }
}

function result(store: RunStore, status: string, exitCode: number, fields: Partial<RunResult> = {}): RunResult {
  return { runId: store.runId, status, exitCode, outcome: null, questions: [], issues: [], planPath: null, error: null, dryRun: null, ...fields };
}

// Stopped before the first task: resume plans again, or goes on from the plan that is there.
function stoppedEarly(store: RunStore): RunResult {
  store.updateRun({ status: "stopped", exitCode: 2 });
  return result(store, "stopped", 2);
}

function ask(store: RunStore): RunResult {
  store.updateRun({ status: "waiting", askedAt: isoSeconds(new Date()), exitCode: EXIT_WAITING });
  return waiting(store);
}

function waiting(store: RunStore): RunResult {
  return result(store, "waiting", EXIT_WAITING, { questions: stringsOf(store.readRun()["questions"]), planPath: store.planPath });
}

function firstLine(d: Diagnostic | undefined): string | null {
  const line = d?.message.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return line?.slice(0, 200) ?? null;
}

// The links the user wrote, kept apart from the request: that also holds the design's own text, which nobody trusts.
function linksOf(request: string): string[] {
  try {
    return figmaLinks(request).map((l) => l.url);
  } catch (error) {
    if (error instanceof ConfigError) return []; // said when the design is read
    throw error;
  }
}

function requestOf(store: RunStore): string {
  const request = store.readRequest();
  if (request === null) throw new ConfigError(`run ${store.runId} has no request.md to plan from`);
  return request;
}

function answersOf(run: Json): [string, string][] {
  return (Array.isArray(run["answers"]) ? run["answers"] : []).flatMap((pair) => {
    const [question, answer] = stringsOf(pair);
    return question === undefined || answer === undefined ? [] : [[question, answer] as [string, string]];
  });
}

// A plan that does not parse is kept as given: the user can correct the file.
function normalizedPlan(raw: unknown): unknown {
  try {
    return planJson(parsePlan(raw));
  } catch (error) {
    if (error instanceof ParseError) return raw;
    throw error;
  }
}
