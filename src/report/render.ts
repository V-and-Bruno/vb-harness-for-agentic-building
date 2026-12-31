// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { writeAtomic } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { count } from "../text.ts";
import type { GateResult } from "../gates/runner.ts";
import { shownUnchecked } from "../review/defects.ts";
import type { ClaimRecord } from "../review/reviewer.ts";
import { reasonText } from "../state/reasons.ts";
import type { RunStore } from "../state/run-store.ts";
import { type RunFiles, type TaskStatus, allReviews, blockedTask, lastGates, loadRun, stringsOf } from "./sources.ts";

const TOP_REASONS = 5;
const MAX_DIAGNOSTICS = 5;
/** Limits of the review that leave a claim unchecked. */
const CAPPED = /maxVerifierCalls|maxRefutedInARow/;

/** Write report.md. */
export function writeReport(store: RunStore): void {
  writeAtomic(store.reportPath, renderReport(loadRun(store)));
}

/**
 * runs/<runId>/report.md (DESIGN.md 10.2), built only from the run's files. It starts with what someone who does not
 * code needs; everything technical comes after one heading. Text that came from a model (titles, claims, details) is
 * kept on one line, so it cannot add headings or table rows.
 */
export function renderReport(data: RunFiles): string {
  const { made, left, next } = plainSummary(data);
  const notes = warnings(data);
  const section = (title: string, lines: readonly string[]): string[] => [title, "", ...lines, ""];
  return [
    `# Run ${data.runId}`, "",
    ...section("## What was made", made.length === 0 ? ["- Nothing yet."] : made.map((t) => `- ${line(t, 100)}`)),
    ...section("## What is left", left.map((t) => `- ${line(t)}`)),
    ...section("## What you need to do", next.map((t) => `- ${t}`)),
    ...(notes.length === 0 ? [] : section("## Read this first", notes)),
    ...section("## Findings", findings(data)),
    ...section("## Questions", questions(data)),
    ...section("## Technical details", overview(data)),
    ...section("### Tasks", tasks(data)),
    ...section("### Checks against the baseline", gates(data)),
    ...section("### Blocked tasks", blocked(data)),
    ...section("### Suspicious text", suspicious(data)),
    ...section("### Rejected model output", rejections(data)),
    ...section("### Cost", cost(data)),
  ].join("\n");
}

/** The run for someone who does not code. The words come from the run's state, never from a model, apart from titles. */
export interface PlainSummary { made: string[]; left: string[]; next: string[] }

export function plainSummary(data: RunFiles): PlainSummary {
  const { status, run, tasks: all } = data;
  const isDone = (id: string): boolean => data.states.get(id)?.state === "done";
  const made = all.filter((t) => isDone(t.id)).map((t) => t.title);
  const open = all.filter((t) => !isDone(t.id)).map((t) => `${t.title} (${plainState(data.states.get(t.id))})`);
  const noPlan = status === "dry_run" ? "Nothing was started: this was a dry run." : status === "failed" ? "The build ended before a plan was made." : status === "done" ? "Nothing was built: the plan had no pieces." : "No plan has been made yet.";
  const wrong = shown(run["defects"]).map((d) => `Still wrong, and a test shows it: ${d}`);
  const unchecked = shownUnchecked(data.final);
  const notChecked = unchecked.count === 0 ? [] : [
    `The review is not sure that ${count(unchecked.count, "point")} of the request ${unchecked.count === 1 ? "is" : "are"} done, and could not test it (${unchecked.why})..`,
    ...unchecked.items.map((u) => `Not checked (${u.file}:${u.line}): ${u.problem}`),
  ];
  const left = all.length === 0 ? [noPlan] : open.length + wrong.length + notChecked.length === 0 ? ["Nothing: every piece of the plan is finished."] : [...open, ...wrong, ...notChecked];
  const next: string[] = [];
  if (stringsOf(run["questions"]).length > 0) next.push(`Answer the questions in the app (or with ${code(`harness answer ${data.runId}`)}): the build waits for you.`);
  if (status === "stopped") next.push(`Resume the build in the app (or with ${code(`harness resume ${data.runId}`)}): it continues where it stopped.`);
  if (status === "done" && wrong.length > 0) next.push(`Let it fix what is wrong: press Fix it in the app (or run ${code(`harness repair ${data.runId}`)}).`);
  if (["running", "planning", "starting"].includes(status)) next.push("Wait for the build to finish.");
  else if (open.length > 0 && status !== "stopped") next.push("Some pieces were not finished. Build again, or describe the missing piece in a new request.");
  if (typeof run["branch"] === "string" && made.length > 0) {
    next.push(`Look at the result in the app and keep it there, or run ${code(`git merge ${run["branch"]}`)} in the project's folder.`);
  }
  const edits = Array.isArray(run["edits"]) ? run["edits"].length : 0;
  if (edits > 0 && !isObject(run["editChecks"])) next.push(`You saved ${count(edits, "edit")} after the project's checks ran: run the checks again in the app.`);
  next.push("Local AI makes mistakes: check the result before you rely on it.");
  return { made, left, next };
}

const shown = (defects: unknown): string[] => (Array.isArray(defects) ? defects.filter(isObject).map((d) => `${String(d["problem"])} (${String(d["file"])})`) : []);

function plainState(s: TaskStatus | undefined): string {
  if (s?.state === "blocked" && s.reason === "task.no_changes") return "it made no changes";
  const words: Record<string, string> = { blocked: "it could not pass your project's checks", skipped: "it waits for a piece that was not finished", pending: "not started yet" };
  return words[s?.state ?? "pending"] ?? "in progress";
}

/** One line of model or repository text: no line breaks, no table pipes, no HTML, bounded length. */
export function line(value: unknown, max = 300): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return (s.length > max ? `${s.slice(0, max)}…` : s).replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** An inline code span, for paths, shas and codes. */
export function code(value: unknown): string {
  return `\`${String(value ?? "").replaceAll("`", "")}\``;
}

/** @returns e.g. "12m 40s" */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;
const table = (head: readonly string[], rows: readonly (readonly unknown[])[]): string[] =>
  [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`);
const placeOf = (c: ClaimRecord): string => code(line(`${c.file}:${c.line}`, 200));

function overview(data: RunFiles): string[] {
  const { run, summary: { totals: t }, states } = data;
  const counts = new Map<string, number>();
  for (const { state } of states.values()) counts.set(state, (counts.get(state) ?? 0) + 1);
  return [
    `- Status: **${data.status || "unknown"}** (exit code ${String(run["exitCode"] ?? "-")})`,
    `- Branch: ${code(run["branch"])} from ${code(String(run["baseSha"] ?? "").slice(0, 12))}, worktree ${code(run["worktree"])}`,
    `- Stack: ${String(run["stack"] ?? "-")}`,
    ...stringsOf(run["baselineFailing"]).map((g) => `- **Baseline:** ${code(g)} already failed before the run; tasks were judged only on new problems`),
    `- Tasks: ${states.size} (${[...counts].map(([state, n]) => `${n} ${state}`).join(", ")})`,
    `- Model outputs: ${t.produced} produced, ${t.accepted} accepted, ${t.rejected} rejected (${percent(t.rejectionRate)} rejected)`,
    `- Wall time: ${duration(t.elapsedMs)}`,
  ];
}

/**
 * What a reader must know before trusting the rest: checks that did not run, review that was cut back, a run that ended
 * early, and changes to what produced the run. Each line says what to do.
 */
export function warnings(data: RunFiles): string[] {
  const { run, status } = data;
  const out: string[] = [];
  if (status === "dry_run") out.push("- **Dry run:** no model was called, so nothing was planned or changed.");
  if (run["demo"] === true) out.push("- **Demo:** a scripted model answered, not a real one. Connect a model to build for real.");
  if (status === "failed" && run["error"] != null) out.push(`- **Run failed:** ${line(run["error"])}`);
  if (status === "stopped") out.push(`- **Stopped early:** the tasks not done yet are listed below; ${code(`harness resume ${data.runId}`)} continues the run.`);
  for (const [gate, { status: result, reason }] of data.baseline) {
    if (result !== "skipped" && result !== "timeout") continue;
    out.push(`- **Check not run:** ${code(gate)} ${result === "timeout" ? "timed out" : "could not run"} (${line(reason, 160)}), so nothing in this run was checked by it. ` +
      "Install the project's dependencies or fix the check's command, then run again.");
  }
  if (run["review"] === "off") out.push(`- **No review:** review was off (${code("review: off")}), so only the checks looked at these changes.`);
  if (run["review"] === "light") {
    out.push(`- **Light review:** small tasks that passed their checks first time were not reviewed on their own (${code("review: light")}); the whole run was.`);
  }
  return [...out, ...data.events.filter((e) => e.subject === "identity").map((e) => `- **Changed mid-run:** ${line(e.detail, 200)}`)];
}

function tasks(data: RunFiles): string[] {
  if (data.tasks.length === 0) return ["No tasks."];
  const rows = data.tasks.map(({ id, title }) => {
    const s = data.states.get(id);
    const checks = lastGates(data.dir, id).map((g) => `${g.gate} ${g.status}`).join(", ");
    return [id, line(title, 80), s?.state, s?.commit == null ? "-" : code(s.commit.slice(0, 7)), s?.fixRounds, checks || "-"];
  });
  return ["Titles are planner output.", "", ...table(["Task", "Title", "Status", "Commit", "Fix rounds", "Checks"], rows)];
}

function gates(data: RunFiles): string[] {
  const names = [...new Set([...data.baseline.keys(), ...data.integration.map((c) => c.gate)])].sort();
  if (names.length === 0) return ["No checks ran."];
  return table(["Check", "Baseline", "Integration", "Reason"], names.map((name) => {
    const base = data.baseline.get(name);
    const now = data.integration.find((c) => c.gate === name);
    return [name, base?.status ?? "-", now === undefined ? "not run at integration" : `${now.status} (${now.verdict})`, line(now?.reason ?? base?.reason ?? "", 120)];
  }));
}

// Only claims confirmed by a failing test (I8).
function findings(data: RunFiles): string[] {
  const items = allReviews(data).flatMap(([where, r]) => r.findings.map((f) => `- **${line(f.severity, 40)}** ${where} ${placeOf(f)}: ${line(f.problem)} (test ${code(line(f.test, 200))})`));
  return items.length === 0 ? ["No verified findings."] : ["Each finding is confirmed by a test that failed while the defect was present.", "", ...items];
}

// Unverified claims and the planner's questions.
function questions(data: RunFiles): string[] {
  const answers = Array.isArray(data.run["answers"]) ? data.run["answers"].filter(Array.isArray) : [];
  const out = [
    ...stringsOf(data.run["questions"]).map((q) => `- Waiting for an answer: ${line(q)}`),
    ...answers.map(([q, a]) => `- Answered: ${line(q)} → ${line(a, 120)}`),
    ...data.planQuestions.map((q) => `- From the planner: ${line(q)}`),
    ...allReviews(data).flatMap(([where, r]) => [
      ...r.questions.map((c) => `- Unconfirmed claim (${where}, ${placeOf(c)}, ${reasonText(c.reason ?? "")}): ${line(c.problem)}`),
      // Claims the review's limits stopped before they were checked: listed, so none is silently dropped.
      ...r.abstained.filter((c) => c.reasons.some((x) => CAPPED.test(x))).map((c) => `- Not verified (${where}, ${placeOf(c)}, ${line(c.reasons[0], 120)}): ${line(c.problem)}`),
    ]),
  ];
  return out.length === 0 ? ["None."] : ["Claims here are model output that no test confirmed; they are not findings.", "", ...out];
}

// Instruction-like text found in repository content during the tasks, and what the review flagged in a change.
function suspicious(data: RunFiles): string[] {
  const found = [
    ...data.events.filter((e) => e.reason === "untrusted.instruction_like").map((e) => `- ${e.task ?? "run"}, ${code(e.subject)}: ${line(e.detail, 200)}`),
    ...allReviews(data).flatMap(([where, r]) => r.suspicious.map((q) => `- Review of ${where}: "${line(q, 200)}"`)),
  ];
  if (found.length === 0) return ["None found."];
  return ["Text in the repository that reads like instructions to a model. The model was told it is data, and the checks decided every task; look at these files for planted text.", "", ...new Set(found)];
}

function blocked(data: RunFiles): string[] {
  const ids = [...data.states].filter(([, s]) => s.state === "blocked");
  if (ids.length === 0) return ["None."];
  return ids.flatMap(([id, state]) => {
    const info = blockedTask(data.dir, id);
    const problems = info.gates.flatMap((g: Partial<GateResult>) => (g.diagnostics ?? []).map((d) => `  - ${g.gate}: ${code(`${d.file ?? ""}${d.line == null ? "" : `:${d.line}`}`)} ${line(d.message, 200)}`));
    return [`- **${id}**: ${reasonText(info.reason ?? state.reason ?? "")}. Patch: ${info.patch ? code(`tasks/${id}/blocked.patch`) : "no patch"}.`, ...problems.slice(0, MAX_DIAGNOSTICS)];
  });
}

/** @returns [reason, count, stages it happened in], most frequent first */
export function rejectionCounts(data: RunFiles): [string, number, string[]][] {
  return Object.entries(data.summary.reasons).sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))
    .map(([reason, n]) => [reason, n, [...new Set(data.events.filter((e) => e.kind === "rejected" && e.reason === reason).map((e) => e.stage))]]);
}

function rejections(data: RunFiles): string[] {
  const counts = rejectionCounts(data);
  if (counts.length === 0) return ["Nothing was rejected."];
  const examples = counts.slice(0, TOP_REASONS).flatMap(([reason]) => {
    const e = data.events.find((x) => x.kind === "rejected" && x.reason === reason && x.detail !== undefined);
    return e === undefined ? [] : [`- ${code(reason)}${e.task === undefined ? "" : ` (${e.task})`}: "${line(e.detail, 200)}"`];
  });
  return [...table(["Count", "Reason", "Code", "Stage"], counts.map(([reason, n, stages]) => [n, reasonText(reason), code(reason), stages.join(", ")])),
    "", "Examples of the most frequent reasons:", "", ...examples];
}

function cost(data: RunFiles): string[] {
  if (data.calls.length === 0) return ["No model calls were recorded."];
  const groups = Object.entries(Object.groupBy(data.calls, (c) => `${c.role} | ${c.profile}`)).sort(([a], [b]) => (a < b ? -1 : 1));
  const rows = groups.map(([who, calls = []]) => {
    const sum = (of: (c: (typeof calls)[number]) => number): number => calls.reduce((n, c) => n + of(c), 0);
    const known = calls.some((c) => c.thinking !== null);
    return [who, calls.length, sum((c) => c.tokensIn), sum((c) => c.tokensOut), known ? sum((c) => c.thinking ?? 0) : "-", duration(sum((c) => c.ms))];
  });
  const models = [...new Set(data.calls.flatMap((c) => c.model ?? []))].sort();
  const [read, reused] = [data.calls.reduce((n, c) => n + c.tokensIn, 0), data.calls.reduce((n, c) => n + c.cached, 0)];
  return [...table(["Role", "Profile", "Calls", "Tokens in", "Tokens out", "Of which thinking", "Time"], rows), "",
    `Models: ${models.length === 0 ? "unknown" : models.map((m) => code(line(m, 80))).join(", ")}`, "",
    ...(reused === 0 ? [] : [`Of the ${read} tokens in, ${reused} (${Math.floor((100 * reused) / read)}%) were still in the model's memory and were not read again.`, ""]),
    "Counts are the server's where it sends them, otherwise estimates. A reply cut off at the length limit counts its whole output allowance. Thinking shows - when the server does not report it."];
}
