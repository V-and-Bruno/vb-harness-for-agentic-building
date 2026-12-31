// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REVIEW_MODES, RUN_MODES, loadConfig } from "../config.ts";
import { ParseError } from "../errors.ts";
import { absolute, dirname } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import * as parse from "../parse.ts";
import type { Pipeline, RunResult } from "../pipeline.ts";
import { branchOf } from "../repo/worktree.ts";
import { stringsOf } from "../report/sources.ts";
import { type Io, UsageError, choice, parseFlags, pipelineFor, readJsonArg, readText } from "./io.ts";

const COMMON = { config: { type: "string" }, json: { type: "boolean" }, review: { type: "string" }, mode: { type: "string" } } as const;
const CONTINUE = { ...COMMON, "accept-changes": { type: "boolean" } } as const;
const FLAGS = {
  run: { ...COMMON, repo: { type: "string" }, request: { type: "string" }, "from-plan": { type: "string" }, "plan-only": { type: "boolean" }, "dry-run": { type: "boolean" }, "require-green-baseline": { type: "boolean" } },
  answer: { ...CONTINUE, answers: { type: "string" } },
  resume: CONTINUE,
  repair: CONTINUE,
} as const;

/** harness run, answer, resume and repair. Progress goes to err, the result to out. @returns the exit code (DESIGN.md 5.5) */
export async function runCommand(name: keyof typeof FLAGS, args: readonly string[], io: Io): Promise<number> {
  const p = parseFlags(args, FLAGS[name]);
  const review = choice("review", p.value("review"), REVIEW_MODES);
  const mode = choice("mode", p.value("mode"), RUN_MODES);
  const [id, extra] = p.rest;
  const unexpected = name === "run" ? id : extra;
  if (unexpected !== undefined) throw new UsageError(`unexpected argument ${JSON.stringify(unexpected)}`);
  if (name === "run" && p.value("repo") === undefined) throw new UsageError("missing argument: --repo PATH");
  if (name === "run" && p.value("request") === undefined && p.value("from-plan") === undefined) throw new UsageError("give --request, --from-plan, or both");
  if (name !== "run" && id === undefined) throw new UsageError("missing argument: RUN_ID");

  const configPath = p.value("config") ?? "config.json";
  const loaded = loadConfig(configPath, io.env);
  const config = { ...loaded, ...(review ? { review } : {}), ...(mode ? { mode } : {}), ...(p.flag("require-green-baseline") ? { requireGreenBaseline: true } : {}) };
  const pipeline = pipelineFor(config, dirname(absolute(configPath)), io.env, io.err);
  const result = await (name === "run" ? start(pipeline, p) : name === "resume" || name === "repair" ? pipeline[name](id ?? "", { acceptChanges: p.flag("accept-changes") })
    : pipeline.answer(id ?? "", await answers(p.value("answers"), pipeline.questions(id ?? ""), io), { acceptChanges: p.flag("accept-changes") }));
  if (p.flag("json")) io.out(JSON.stringify(resultJson(result), null, 2));
  else resultLines(result).forEach((l) => io.out(l));
  return result.exitCode;
}

function start(pipeline: Pipeline, p: ReturnType<typeof parseFlags>): Promise<RunResult> {
  const request = p.value("request");
  const plan = p.value("from-plan");
  return pipeline.start({ repo: p.value("repo") ?? "", request: request === undefined ? null : readText(request), plan: plan === undefined ? null : readJsonArg(plan),
    planOnly: p.flag("plan-only"), dryRun: p.flag("dry-run") || pipeline.config.dryRun });
}

async function answers(file: string | undefined, questions: readonly string[], io: Io): Promise<string[]> {
  if (file !== undefined) return parse.strings(readJsonArg(file), "answers");
  const out: string[] = [];
  for (const q of questions) {
    io.err(`Q: ${q}`);
    const answer = await io.ask("A: ");
    if (answer === null) throw new ParseError("no answer received (end of input)");
    out.push(answer);
  }
  return out;
}

function resultLines(r: RunResult): string[] {
  const { outcome } = r;
  return [
    `run ${r.runId}: ${r.status}`, ...(r.error === null ? [] : [`  ${r.error}`]),
    ...r.questions.map((q, i) => `  question ${i + 1}: ${q}`), ...(r.questions.length > 0 ? [`  answer with: harness answer ${r.runId}`] : []),
    ...r.issues.map((i) => `  plan problem: ${i.message}`),
    ...(["planned", "plan_rejected"].includes(r.status) ? [`  plan: ${r.planPath}`] : []),
    ...(r.dryRun === null ? [] : dryRunLines(r.dryRun)),
    ...(outcome === null ? [] : [
      `  branch: ${branchOf(r.runId)}`,
      ...outcome.tasks.map((t) => {
        const extra = t.status !== "done" ? (t.reason ?? t.detail) : t.commit ? `commit ${t.commit.slice(0, 7)}` : "no changes";
        return `  ${t.id.padEnd(6)} ${t.status.padEnd(8)} ${extra} (fix rounds: ${t.fixRounds})`;
      }),
      ...outcome.integration.map((c) => `  integration ${c.gate}: ${c.verdict}`),
      ...outcome.defects.map((d) => `  still wrong, a test shows it: ${d.file}:${d.line} ${d.problem}${d.tried ? " (a repair did not work)" : ""}`),
      ...(outcome.defects.length > 0 && r.status === "done" ? [`  repair with: harness repair ${r.runId}`] : []),
      ...(outcome.unchecked.count === 0 ? [] : [
        `  not checked: ${outcome.unchecked.count} ${outcome.unchecked.count === 1 ? "point" : "points"} (${outcome.unchecked.why})`,
        ...outcome.unchecked.items.map((u) => `    - ${u.file}:${u.line} ${u.problem}`),
      ]),
    ]),
  ];
}

// What a dry run found, for people.
function dryRunLines(found: Json): string[] {
  const gates = Array.isArray(found["gates"]) ? found["gates"].filter(isObject) : [];
  const failing = stringsOf(found["baselineFailing"]);
  return [
    `  stack: ${found["stack"]}, base ${String(found["baseSha"]).slice(0, 12)} (no model was called)`,
    ...gates.flatMap((g) => {
      const detail = g["status"] === "failed" ? `${g["problems"]} problem(s) before the run: tasks are judged only on new ones` : g["status"] === "passed" ? "" : String(g["reason"] ?? "");
      return [`  gate ${String(g["gate"]).padEnd(10)} ${String(g["status"]).padEnd(8)} ${detail}`.trimEnd(), ...(g["firstLine"] ? [`    first line: ${g["firstLine"]}`] : [])];
    }),
    ...(found["requireGreenBaseline"] === true && failing.length > 0 ? [`  a real run would stop here: requireGreenBaseline and ${failing.join(", ")} already fail`] : []),
    ...(found["next"] ? [`  next, a real run would ${found["next"]}`] : []),
    ...gates.filter((g) => stringsOf(g["argv"]).length > 0).map((g) => `  command ${g["gate"]}: ${stringsOf(g["argv"]).join(" ")}`),
    ...stringsOf(found["warnings"]).map((w) => `  warning: ${w}`),
  ];
}

function resultJson(r: RunResult): Json {
  const { outcome } = r;
  return {
    run: r.runId, status: r.status, exitCode: r.exitCode, questions: r.questions, issues: r.issues, plan: r.planPath, error: r.error,
    ...(r.dryRun === null ? {} : { dryRun: r.dryRun }),
    ...(outcome === null ? {} : { branch: branchOf(r.runId), tasks: outcome.tasks, integration: outcome.integration.map((c) => ({ gate: c.gate, verdict: c.verdict })), unchecked: outcome.unchecked.count }),
  };
}
