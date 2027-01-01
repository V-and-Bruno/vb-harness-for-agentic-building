// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { Ladder, type Rung } from "../agent/ladder.ts";
import { Mailbox } from "../agent/mailbox.ts";
import { Session, type SessionResult, type SessionStep } from "../agent/session.ts";
import type { AgentSettings } from "../agent/settings.ts";
import { CHECK_TOOLS, Toolbox, type ToolboxOptions, isWriteTool } from "../agent/toolbox.ts";
import { ContextOverflowError, ModelOutputError } from "../errors.ts";
import { isFile, join, writeAtomic } from "../fsx.ts";
import type { Role } from "../model/profiles.ts";
import { tokensOf } from "../model/usage.ts";
import { acceptanceTests, deletable, readonlyTests, writable, writtenTests } from "../plan/plan.ts";
import { isFollowUp } from "../review/defects.ts";
import { isScoot } from "../scoot/stack.ts";
import { ScootTools } from "../scoot/tools.ts";
import { renderPrompt } from "../prompts.ts";
import type { Stage } from "../state/events.ts";
import { type Attempt, Blocked, type Failing } from "./attempt.ts";
import { type Example, type Mismatch, OPEN_EXAMPLES, callText, callable, deriveExamples, exampleLines, mismatchLines, tryExamples } from "./examples.ts";

const STOPPED_WHY = {
  silent: "It stopped calling tools without calling finish.",
  exhausted: "It used all of its tool calls.",
  stuck: "It kept repeating one call that gave the same result every time. Its approach does not work: question what it assumed, and check that what it wrote is valid.",
  overflow: "Its conversation grew too long to go on.",
};
const STOPPED_REASON = { silent: "agent.no_finish", exhausted: "agent.steps_exhausted", stuck: "agent.stuck", overflow: "model.context_overflow" };
type Stop = keyof typeof STOPPED_WHY;
const NEVER_INVENT = "Do not make the answer up. Leave this out if the question allows it, else say only what the user already told you, and name what is missing in finish.";
/** How much of the last attempt a recovery try is shown. */
const RESUME_CALLS = 10;
const RESUME_DIFF_CHARS = 6000;
/** How often the agent is told about results that do not match. An example can be wrong too. */
const MAX_EXAMPLE_NOTES = 2;
const EXAMPLE_CODE_CHARS = 8000;

/**
 * Agent mode: the task as an agent's work. It reads, edits and runs checks itself until it calls finish. Its finish is a
 * claim, not a result (I7): the harness then runs the task's checks, and sends any failure back to the same agent, which
 * keeps what it already read, until they pass or agent.maxRounds runs out.
 */
export class AgentWork {
  readonly #a: Attempt;
  readonly #settings: AgentSettings;
  readonly #mailbox: Mailbox;
  readonly #ladder: Ladder;
  /** a VB Scoot project: the framework asks and writes, the agent only answers */
  readonly #scoot: boolean;
  /** acceptance tests written apart from the implementer, out of its reach */
  #locked: string[] = [];
  #toolbox!: Toolbox;
  #session!: Session;
  /** the last stretch passed every check, the locked tests included, without calling finish */
  #proven = false;
  #testReviewed = false;
  #examples: Example[] = [];
  /** what did not match when the agent was last told */
  #told: string[] = [];

  constructor(attempt: Attempt) {
    const { store, events, config } = attempt.ctx;
    this.#a = attempt;
    this.#settings = config.agent;
    this.#scoot = isScoot(attempt.ctx.stack);
    this.#mailbox = new Mailbox({ store, events, taskId: attempt.task.id, timeoutSec: config.agent.askTimeoutSec, onWords: (words) => attempt.ctx.figma?.allow(words),
      ...(this.#scoot ? { unanswered: NEVER_INVENT } : {}) });
    this.#ladder = new Ladder(config.agent.maxRecoveries, config.roles.rescuer !== config.roles.implementer);
  }

  /** @throws Blocked, ModelUnavailableError */
  async run(): Promise<void> {
    const a = this.#a;
    const { maxSteps, maxRounds } = this.#settings;
    a.save("implementing");
    a.emit("task.implement", "stage_started");
    try {
      if (this.#settings.acceptanceTests) this.#locked = await this.#writeTests();
      const free = (list: readonly string[]): string[] => list.filter((p) => !this.#locked.includes(p));
      this.#toolbox = this.#makeToolbox({ tests: acceptanceTests(a.task), planned: free([...writable(a.task), ...a.task.files.delete]), deletable: free(deletable(a.task)),
        reserved: a.reserved, tryCode: !this.#scoot, ask: this.#mailbox.asker, runner: a.ctx.runner, figma: a.ctx.figma ?? null,
        scoot: this.#scoot ? new ScootTools({ root: a.ctx.worktree.root, runner: a.ctx.runner, protectedPaths: a.ctx.stack.protectedPaths }) : null });
      if (this.#scoot) await a.started();
      if (this.#settings.examples && !isFollowUp(a.task.id) && this.#locked.length === 0 && this.#toolbox.canTryCode) this.#examples = await this.#workOutExamples();
      this.#session = this.#newSession("implementer", "agent");
      const room = (await a.ctx.client.capabilities("implementer")).contextTokens;
      let result = await this.#stretch(this.#scoot ? renderPrompt("agent_scoot_user", { request: a.requestText(room) }) : renderPrompt("agent_task_user", { task: a.taskText(), request: a.requestText(room), done: a.done, examples: this.#exampleText() }), maxSteps);
      for (;;) {
        const failing = this.#proven ? [] : await a.runGates();
        let note: string;
        if (failing.length === 0) {
          if (await a.hasChanges()) {
            const wrong = await this.#checkExamples(maxRounds);
            if (wrong === null) return;
            note = wrong;
          } else {
            a.requireAnotherRound(maxRounds);
            note = this.#noChangesNote();
          }
        } else {
          if (await this.#reviewTests(failing, result)) continue;
          if (a.fixRounds >= maxRounds) {
            a.emit("task.fix", "rejected", { reason: "agent.rounds_exhausted", detail: `${a.fixRounds} rounds` });
            throw new Blocked("agent.rounds_exhausted", `the task's checks still fail after ${a.fixRounds} rounds`);
          }
          note = `The harness ran the task's checks and they fail. Fix the cause, run the checks again with ${this.#scoot ? "scoot_check" : "run_gate"}, then call finish.\n` + this.#problems(failing);
        }
        a.fixRounds += 1;
        a.save("fixing");
        a.emit("task.fix", "stage_started");
        result = await this.#stretch(note, maxSteps);
      }
    } finally {
      a.emit("task.implement", "stage_finished");
    }
  }

  // One stretch of the agent's work. Stopping without finishing goes to the recovery ladder: unfinished work is not
  // offered to the checks as if it were done, unless an acceptance test written apart from the implementer judges it, or
  // it is complete by all the harness can see.
  // @returns the agent's summary, or null when its work was proven without one
  async #stretch(prompt: string, steps: number): Promise<string | null> {
    const a = this.#a;
    this.#proven = false;
    let result: SessionResult | null = null;
    try {
      result = await this.#session.run(prompt, steps);
    } catch (error) {
      if (error instanceof ModelOutputError) {
        a.emit("task.implement", "rejected", { reason: error.reason, detail: error.message });
        throw new Blocked(error.reason, error.message);
      }
      if (!(error instanceof ContextOverflowError)) throw error;
      // A new conversation starts small, so this is a stall like any other: the ladder gets its tries.
      a.emit("task.implement", "rejected", { reason: "model.context_overflow", detail: error.message });
    } finally {
      this.#record(this.#toolbox);
    }
    a.save("applied");
    if (result !== null && result.stopped === null) return result.finished;
    // "enough" is only for investigations; work on files does not end that way.
    const stop: Stop = result === null ? "overflow" : result.stopped === "enough" || result.stopped === null ? "silent" : result.stopped;
    let failing: Failing[] | null = null;
    if (result !== null && this.#locked.length > 0) {
      // A test written apart from the implementer is better evidence than its word.
      failing = await a.runGates();
      this.#proven = failing.length === 0 && a.lastGates.some((c) => a.ctx.stack.gates.get(c.gate)?.scope === "tests" && c.current.status === "passed");
      if (this.#proven) {
        a.emit("task.implement", "accepted", { subject: "passed its acceptance test without calling finish", detail: STOPPED_REASON[stop] });
        return null;
      }
    }
    if (result !== null && (await this.#isComplete(failing))) {
      this.#proven = true;
      a.emit("task.implement", "accepted", { subject: "complete without calling finish", detail: `${STOPPED_REASON[stop]}; its checks pass, and it only repeated them` });
      return null;
    }
    if (result !== null) {
      a.save("implementing");
      a.emit("task.implement", "rejected", { reason: STOPPED_REASON[stop], detail: `${this.#toolbox.calls.length} tool calls; ${result.text.trim().slice(0, 200)}` });
    }
    return this.#recover(stop, result?.text ?? "", failing);
  }

  // finish is a claim, and so is its absence: what counts is what the harness sees. The work is there, every file the plan
  // creates or deletes too, the agent did nothing but look at it and check it since, and all checks pass.
  async #isComplete(known: Failing[] | null): Promise<boolean> {
    const a = this.#a;
    const isThere = (rel: string): boolean => isFile(join(a.ctx.worktree.root, rel));
    if (this.#scoot || !this.#toolbox.isSettled || !a.task.files.create.every(isThere) || a.task.files.delete.some(isThere) || !(await a.hasChanges())) return false;
    return (known ?? (await a.runGates())).length === 0;
  }

  // The next try after an agent stopped, each different from the last. The files stay; the conversation does not, since
  // a long one that has stalled tends to stall again.
  async #recover(stop: Stop, said: string, known: Failing[] | null): Promise<string | null> {
    const a = this.#a;
    const reason = STOPPED_REASON[stop];
    const rung = this.#ladder.next();
    if (rung === null) {
      const tried = this.#ladder.used.length === 0 ? "" : `; also tried: ${this.#ladder.used.join(", ")}`;
      throw new Blocked(reason, `the agent stopped after ${this.#toolbox.calls.length} tool calls without finishing${tried}`);
    }
    a.emit("task.implement", "retried", { subject: `recovery: ${rung.name}`, detail: reason });
    const prompt = await this.#resumePrompt(stop, said, rung, known);
    a.save("implementing");
    this.#session = this.#newSession(rung.role, `agent.${rung.name.replaceAll(" ", "-")}`);
    return this.#stretch(prompt, Math.ceil(this.#settings.maxSteps * rung.share));
  }

  // What a new conversation needs from the last one, written by the harness from its own records: a model that has just
  // stalled is a poor witness to its own progress.
  async #resumePrompt(stop: Stop, said: string, rung: Rung, known: Failing[] | null): Promise<string> {
    const a = this.#a;
    let checks: string | null = null;
    if (rung.checks) {
      const failing = known ?? (await a.runGates());
      checks = failing.length === 0 ? a.fence("All of the task's checks pass.") : this.#problems(failing);
    }
    const calls = this.#toolbox.calls.slice(-RESUME_CALLS).map((c) => `${c.tool} ${c.args["path"] ?? c.args["name"] ?? ""}: ${c.ok ? "ok" : "failed"}: ${c.outcome}`);
    const diff = await a.ctx.worktree.patch(1);
    const shown = diff.length > RESUME_DIFF_CHARS ? `${diff.slice(0, RESUME_DIFF_CHARS)}\n[diff cut at ${RESUME_DIFF_CHARS} characters]` : diff;
    const orNull = (text: string): string | null => (text.trim() === "" ? null : a.fence(text));
    return renderPrompt("agent_resume_user", { task: a.taskText(), request: a.requestText(), done: a.done, why: STOPPED_WHY[stop], lastWords: orNull(said.trim().slice(0, 600)),
      files: this.#scoot ? "the answers so far; scoot_next shows where to go on" : [...a.touched].sort().join(", "), diff: this.#scoot ? null : orNull(shown), calls: orNull(calls.join("\n")), checks });
  }

  // --- acceptance tests written by a separate agent ---

  // A separate agent writes the task's test from the request before the code exists, on the tester role: an implementer's
  // own tests share its misreading (an eval task passed every check with the wrong class name). Without a test gate a
  // test proves nothing, and one that was not finished stays the implementer's to write.
  // @returns the tests now out of the implementer's reach
  async #writeTests(): Promise<string[]> {
    const a = this.#a;
    const paths = writtenTests(a.task);
    if (paths.length === 0 || ![...a.ctx.stack.gates.values()].some((g) => g.scope === "tests")) return [];
    a.emit("task.implement", "accepted", { subject: "writing the acceptance test" });
    const toolbox = await this.#testAgent("acceptance", paths, false, renderPrompt("agent_acceptance_user", { task: a.taskText(), request: a.requestText(), done: a.done }));
    if (toolbox.finished !== null && paths.every((p) => isFile(join(a.ctx.worktree.root, p)))) return paths;
    a.emit("task.implement", "rejected", { subject: "acceptance test", reason: "agent.no_acceptance_test", detail: "the implementer writes it" });
    return [];
  }

  // Halfway through the rounds, a test the code still fails gets one independent look: it was written before the code, by
  // a model that can be wrong too, and nobody else may change it. Its author may correct it only against the request.
  // @returns whether the test changed, so the checks must run again
  async #reviewTests(failing: readonly Failing[], claim: string | null): Promise<boolean> {
    const a = this.#a;
    if (this.#locked.length === 0 || this.#testReviewed || a.fixRounds < Math.max(Math.floor(this.#settings.maxRounds / 2), 1)) return false;
    if (!failing.some((f) => f.check.gate?.scope === "tests")) return false;
    this.#testReviewed = true;
    const before = new Map(this.#locked.map((p) => [p, a.read(p)]));
    const toolbox = await this.#testAgent("acceptance-review", this.#locked, true, renderPrompt("agent_acceptance_review_user", {
      tests: this.#locked.join(", "), task: a.taskText(), request: a.requestText(), failure: this.#problems(failing), claim: claim === null ? null : a.fence(claim.slice(0, 600)) }));
    let changed = false;
    for (const [rel, was] of before) {
      const now = a.read(rel);
      if (was !== null && now === null) {
        writeAtomic(join(a.ctx.worktree.root, rel), was);
        a.emit("task.implement", "rejected", { subject: "acceptance test", reason: "agent.tool_error", detail: `restored deleted acceptance test: ${rel}` });
      } else if (now !== null && was?.equals(now) !== true) changed = true;
    }
    a.emit("task.implement", "accepted", { subject: changed ? "acceptance test corrected" : "acceptance test kept", detail: toolbox.finished ?? "" });
    return changed;
  }

  // --- results the request asks for ---

  async #workOutExamples(): Promise<Example[]> {
    const a = this.#a;
    const files = callable(writable(a.task));
    const request = a.requestText();
    if (files.length === 0 || request === null) return [];
    const code = files.map((f) => `${f}:\n${a.read(f)?.toString("utf8") ?? "(does not exist yet)"}`).join("\n\n");
    const shown = code.length > EXAMPLE_CODE_CHARS ? `${code.slice(0, EXAMPLE_CODE_CHARS)}\n[code cut at ${EXAMPLE_CODE_CHARS} characters]` : code;
    const { examples, disagreed } = await deriveExamples({ client: a.ctx.client, label: a.task.id, request, task: a.taskText(), code: a.fence(shown), files });
    a.emit("task.implement", "accepted", { subject: `worked out ${examples.length} expected results`, ...(disagreed === 0 ? {} : { detail: `${disagreed} left out: two readings of the request did not agree` }) });
    return examples;
  }

  #exampleText(): string | null { return this.#examples.length === 0 ? null : this.#a.fence(exampleLines(this.#examples)); }

  // Passing checks say nothing about a wrong sum. What does not match goes back to the agent. An example is a model's word
  // too, so it never blocks the task: what stays open after that is shown as not confirmed.
  // @returns what to tell the agent, or null when the work is taken as it is
  async #checkExamples(maxRounds: number): Promise<string | null> {
    const a = this.#a;
    if (this.#examples.length === 0) return null;
    const { runner, worktree, stack, store } = a.ctx;
    const tried = await tryExamples({ runner, root: worktree.root, examples: this.#examples, protectedPaths: stack.protectedPaths, request: store.readRequest() ?? "" });
    if (tried.skipped !== null) {
      a.emit("task.gates", "skipped", { subject: "expected results", detail: `could not be tried: ${tried.skipped}` });
      return null;
    }
    const lines = mismatchLines(tried.mismatches);
    this.#saveOpen(tried.mismatches);
    if (tried.mismatches.length === 0) {
      a.emit("task.gates", "accepted", { subject: "expected results", detail: `${tried.matched} match` });
      return null;
    }
    a.emit("task.gates", "rejected", { subject: "expected results", reason: "agent.example_mismatch", detail: lines });
    if (this.#told.length >= MAX_EXAMPLE_NOTES || this.#told.includes(lines) || a.fixRounds >= maxRounds) return null;
    this.#told.push(lines);
    return "The project's checks pass, but the harness made the calls below and the results are not what the request asks for. Read the request again and work each result out by hand. " +
      `If the code is wrong, fix it, then call finish. If an example contradicts the request, leave the code as it is and say so in finish.\n${a.fence(lines)}`;
  }

  #saveOpen(open: readonly Mismatch[]): void {
    this.#a.ctx.store.writeTaskFile(this.#a.task.id, OPEN_EXAMPLES, open.map((m) => ({ file: m.example.file, problem: `${callText(m.example)}: ${mismatchLines([m]).split(" must give ").at(-1)}` })));
  }

  // A test agent that fails costs the task nothing: the work goes on without its test, or with the test unchanged.
  async #testAgent(name: string, paths: readonly string[], withChecks: boolean, prompt: string): Promise<Toolbox> {
    const a = this.#a;
    const toolbox = this.#makeToolbox({ tests: paths, planned: paths, only: paths, runner: withChecks ? a.ctx.runner : null });
    const system = renderPrompt("agent_acceptance_system", { tests: paths.join(", "), notes: a.ctx.stack.reviewNotes });
    const session = new Session({ client: a.ctx.client, role: "tester", system, toolbox, label: `${a.task.id}.${name}`, onStep: (s) => this.#emitStep(s, toolbox) });
    try {
      await session.run(prompt, Math.ceil(this.#settings.maxSteps / 2));
    } catch (error) {
      if (!(error instanceof ModelOutputError || error instanceof ContextOverflowError)) throw error;
      a.emit("task.implement", "rejected", { subject: "acceptance test", reason: error instanceof ModelOutputError ? error.reason : "model.context_overflow", detail: error.message });
    } finally {
      this.#record(toolbox);
      a.save("applied");
    }
    return toolbox;
  }

  // --- helpers ---

  #makeToolbox(options: Partial<ToolboxOptions>): Toolbox {
    const { worktree, stack, map } = this.#a.ctx;
    return new Toolbox({ root: worktree.root, stack, settings: this.#settings, worktree, map, writable: true, helpers: this.#helpers(), ...options });
  }

  // The models the user lets others ask, besides the one doing the work.
  #helpers(): ToolboxOptions["helpers"] {
    const { client, config } = this.#a.ctx;
    const names = config.helpers.filter((n) => n !== config.roles.implementer);
    if (names.length === 0) return null;
    return { names, ask: (name, question) => client.askProfile(name, { system: renderPrompt("chat_helper"), user: question }, `${this.#a.task.id}.ask`) };
  }

  #newSession(role: Role, name: string): Session {
    const { client, stack } = this.#a.ctx;
    const system = this.#scoot ? renderPrompt("agent_scoot_system") : renderPrompt("agent_task_system", { rules: this.#rules(), gates: [...stack.gates.keys()].join(", "), tryCode: this.#toolbox.canTryCode, notes: stack.reviewNotes });
    return new Session({ client, role, system, toolbox: this.#toolbox, label: `${this.#a.task.id}.${name}`, onStep: (s) => this.#emitStep(s, this.#toolbox), inbox: this.#mailbox });
  }

  #rules(): string {
    const { task } = this.#a;
    const free = (list: readonly string[]): string[] => list.filter((p) => !this.#locked.includes(p));
    return renderPrompt("agent_rules", { files: free(writable(task)).join(", "), tests: free(writtenTests(task)), readonlyTests: readonlyTests(task), locked: this.#locked,
      deletes: task.files.delete.join(", "), maxFiles: this.#settings.maxFilesPerTask });
  }

  #problems(failing: readonly Failing[]): string {
    return this.#a.fence(this.#a.problems(this.#a.diagnostics(failing)));
  }

  #noChangesNote(): string {
    if (this.#scoot) return "The harness found no changes: no question was answered yet. Call scoot_next, answer it from the request, and go on until it says the site is ready. Then call finish.";
    const how = this.#a.task.files.delete.length === 0 ? "" : " (delete_file removes a file)";
    return `The harness found no changes: the task made no changes to its files (${this.#a.declaredFiles()}). Passing checks do not finish a task that changes ` +
      `nothing. Make the change the task asks for${how}, run the checks with run_gate, then call finish.`;
  }

  #record(toolbox: Toolbox): void {
    toolbox.touched.forEach((p) => this.#a.touched.add(p));
    toolbox.created.forEach((p) => this.#a.created.add(p));
  }

  // Events for the progress view: reading tools under gather, writing tools under apply, checks and commands under
  // gates, model turns under implement.
  #emitStep(step: SessionStep, toolbox: Toolbox): void {
    const a = this.#a;
    if (step.kind === "turn") {
      const { model, profile, usage, ms } = step.reply;
      a.emit("task.implement", "accepted", { subject: "agent turn", model, profile, tokens: tokensOf(usage), ms });
      return;
    }
    const stage: Stage = isWriteTool(step.tool) ? "task.apply" : CHECK_TOOLS.includes(step.tool) ? "task.gates" : "task.gather";
    if (step.ok) a.emit(stage, "accepted", { subject: `${step.tool}: ${step.outcome}`.slice(0, 160) });
    else a.emit(stage, "rejected", { subject: step.tool.slice(0, 40), reason: "agent.tool_error", detail: step.outcome });
    this.#record(toolbox);
  }
}
