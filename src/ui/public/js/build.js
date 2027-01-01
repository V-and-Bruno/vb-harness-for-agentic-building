// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, loadState, post } from "./api.js";
import { alive, announce, button, choices, comeForward, el, icon, problem, redraw } from "./dom.js";
import { careIcon } from "./icons.js";
import { still } from "./collection.js";
import { lookAtProject, loadDraft } from "./composer.js";
import { actionOf, mascot } from "./mascot.js";
import { earned, isOn, loadProgress, nextKey, nextStep, POINTS, recordNow, sentence } from "./progress.js";
import { applyFix, preview } from "./projects.js";
import { publishSite } from "./publish.js";
import { reuseLane, reuseNote } from "./reuse.js";
import { share, stamp } from "./stamp.js";

// A build in the chat: what is happening in plain words, the parts, what the user can do next. How it works inside stays
// folded under "Details". The card follows the run's event stream, which replays from any number after a reload.

const STAGES = {
  intake: "Copying your project and running its checks", map: "Reading the project", plan: "Planning the work", "plan.check": "Checking the plan", "task.gather": "Reading files",
  "task.implement": "Writing code", "task.apply": "Writing code", "task.gates": "Running your checks", "task.fix": "Fixing what the checks found", "task.commit": "Saving",
  integration: "Running all checks together", final_review: "Looking for mistakes", "review.discover": "Looking for mistakes", "review.reconcile": "Looking for mistakes", "review.verify": "Checking what it found", report: "Writing the summary",
};
const OVER = ["done", "failed", "stopped", "plan_rejected"];
const TOOL = /^(read_file|list_dir|search|find_symbol|edit_file|write_file|append_file|view_diff|run_gate|run_command|try_code|ask_user|ask_model|finish|figma_\w+|scoot_\w+)\b|^note from the user|^agent question/;
/** What the server calls the project of a demo. */
export const DEMO = "demo (scripted model)";
const cards = new Map();

const stageWords = (stage) => STAGES[stage] ?? (stage?.startsWith("review.") ? "Looking for mistakes" : "Starting");
const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

function time(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** The card of a run; the same one each time, so an open answer is not lost when the chat is drawn again. */
export function buildCard(runId, project, request) {
  let card = cards.get(runId);
  if (card === undefined) {
    const part = (cls) => el("div", { class: cls });
    card = { runId, project, request, run: {}, events: [], seq: 0, source: null, lost: false, demo: project === DEMO, rows: {},
      parts: { head: part("head row"), progress: el("div", { class: "progress" }, el("i")), tasks: part("tasks"), helpers: part("helpers"), page: part("page"), ask: part("ask"), results: part("results"), next: part("next"), reuse: part("reused"), earned: part("earned"), then: part("then"), stamp: part("stamped"), more: el("details", { class: "more" }, el("summary", {}, icon("right"), "Details"), part("inside")) } };
    card.mascot = mascot("think");
    const { head, ...below } = card.parts;
    card.node = el("section", { class: "build", "aria-label": "Build" }, el("div", { class: "top" }, card.mascot.node, head), Object.values(below));
    card.node.addEventListener("pointerdown", () => land(card)); // a click ends the show
    cards.set(runId, card);
    follow(card);
  }
  card.request ||= request;
  draw(card);
  return card;
}

/** The latest build of the open chat. */
export const latest = () => cards.get(app.chat?.messages.findLast((m) => m.role === "build")?.runId) ?? null;
/** How many lines a finished build changed, once known: {files, plus, minus} */
export const resultOf = (card) => card.result;

async function loadResult(card) {
  if (REMOTE || card.result !== undefined) return;
  card.result = null;
  const { files } = await get(`/api/runs/${card.runId}/changes`).catch(() => ({ files: [] }));
  setResult(card, files);
}

/** Show what a build changed, also after the user edited it. */
export function setResult(card, files) {
  const [plus, minus] = ["added", "removed"].map((k) => files.reduce((n, f) => n + f[k], 0));
  card.result = { files, plus, minus };
  draw(card);
  go("title");
}

export const isOver = (card) => OVER.includes(card.run.status);

/** Say that a build ended or needs an answer: to screen readers, and in the desktop app as a notification when the user is elsewhere. */
function tell(card, status) {
  const empty = status === "done" && (card.run.tasks?.length ?? 0) === 0;
  const text = status === "waiting" ? "The build has a question for you." : empty ? "Nothing was built." : status === "done" ? wrongIn(card.run).length > 0 ? "The build is finished, but something is still wrong." : "The build is finished." : status === "stopped" ? "The build was stopped." : "The build did not work out.";
  announce(text);
  if (document.hasFocus() || !document.documentElement.classList.contains("desktop")) return;
  new Notification(text, { body: card.request?.slice(0, 120) ?? "" }).addEventListener("click", comeForward);
}

function follow(card) {
  card.source?.close();
  card.lost = false;
  const source = new EventSource(`/api/runs/${card.runId}/events?after=${card.seq}`);
  card.source = source;
  let timer = null;
  const later = () => { timer ??= setTimeout(() => { timer = null; draw(card); }, 150); };
  const on = (name, use) => source.addEventListener(name, (ev) => {
    if (ev.data !== undefined) use(JSON.parse(ev.data));
    later();
  });
  const stop = () => {
    source.close();
    if (card.source === source) card.source = null;
  };
  on("event", (e) => {
    if (e.seq <= card.seq) return; // the browser connected again and got it twice
    card.seq = e.seq;
    card.events.push(e);
  });
  on("run", (run) => {
    const before = card.run.status;
    card.run = run;
    if (before === run.status) return;
    if (!OVER.includes(run.status)) card.result = undefined;
    go("title");
    go("chats");
    card.fresh = before !== undefined && run.status === "done" && (run.tasks?.length ?? 0) > 0; // the user sees it end: the stamp lands on it, once
    if (card.fresh) card.node.style.setProperty("--lit", `${litMs(card)}ms`);
    if (before !== undefined && OVER.includes(run.status) && !card.demo) setTimeout(() => loadProgress({ celebrate: true, finish: card.whole === true }).then(() => { Object.assign(card, { counted: true, record: card.whole ? recordNow() : null }); draw(card); }), card.fresh ? litMs(card) + 900 : 0);
    if (card.fresh) setTimeout(() => land(card), litMs(card) + 2500);
    if (before !== undefined && (OVER.includes(run.status) || run.status === "waiting")) tell(card, run.status);
  });
  // A repair that could not begin leaves a finished build as it was.
  on("failed", ({ error }) => { card.run = card.run.status === "done" ? { ...card.run, noRepair: error } : { ...card.run, status: "failed", error }; });
  on("end", stop);
  source.addEventListener("error", () => {
    if (source.readyState !== EventSource.CLOSED) return; // it tries again by itself
    stop();
    card.lost = !isOver(card);
    later();
  });
}

// The finish: the pieces light up one after the other, then the stamp lands and the page appears.
const LIT = 110;
const litMs = (card) => LIT * Math.min(10, card.run.tasks?.length ?? 0);
function land(card) {
  if (!card.fresh) return;
  card.fresh = false;
  card.node.classList.remove("landing");
  card.mascot.node.hidden = true;
}

/** Show the finish from its first piece, unless the user is reading something further up. */
function bringUp(card) {
  card.seen = true;
  const view = document.getElementById("view");
  if (view.scrollHeight - view.scrollTop - view.clientHeight > view.clientHeight) return;
  setTimeout(() => card.node.scrollIntoView({ block: "start" }), 60); // after the chat has followed the card's new height
}

/** With no task waiting: ask the model what would fit next, in the box, for the user to send. */
function suggestNext() {
  lookAtProject();
  loadDraft("Look at my project and suggest three small next steps. Say why each one helps.");
  document.getElementById("input").focus();
}

// What the events say about each part, and about what the model wrote.
function read(card) {
  const tasks = new Map();
  const out = { tasks, stage: null, kept: 0, caught: [], tokens: 0, use: { in: 0, cached: 0, savedMs: 0 }, steps: [], asked: [] };
  for (const e of card.events) {
    out.stage = e.stage;
    out.tokens += (e.tokens?.in ?? 0) + (e.tokens?.out ?? 0);
    out.use.in += e.tokens?.in ?? 0;
    out.use.cached += e.tokens?.cached ?? 0;
    out.use.savedMs += e.tokens?.savedMs ?? 0;
    if (e.stage !== "intake" && e.kind === "accepted") out.kept += 1;
    if (e.stage !== "intake" && e.kind === "rejected") out.caught.push(e);
    if (TOOL.test(e.subject ?? "")) out.steps.push(e);
    if (e.subject?.startsWith("ask_model")) out.asked.push(e);
    if (!e.task) continue;
    const t = tasks.get(e.task) ?? { state: "running" };
    t.stage = e.stage;
    if (e.stage === "task.fix") t.fixed = true;
    if (e.subject === "task" && ["done", "blocked", "skipped"].includes(e.kind)) Object.assign(t, { state: e.kind, why: e.reasonText ?? e.detail });
    tasks.set(e.task, t);
  }
  return out;
}

/** What the open chat holds from the first message on that the user wrote after this build's question. */
function movedOn(card) {
  const messages = app.chat?.messages ?? [];
  const at = messages.findLastIndex((m) => m.runId === card.runId);
  const next = at < 0 ? -1 : messages.findIndex((m, i) => i > at && m.role === "user" && Date.parse(m.at) >= (Date.parse(card.run.askedAt) || 0));
  return next < 0 ? [] : messages.slice(next);
}

function draw(card) {
  const { run, parts } = card;
  const facts = read(card);
  const status = run.status ?? "starting";
  const all = run.tasks ?? [];
  const done = all.filter((t) => facts.tasks.get(t.id)?.state === "done").length;
  const over = isOver(card);
  // The user wrote something else instead of answering: the question steps back, and can still be answered while no newer build took over.
  const after = movedOn(card);
  const skipped = status === "waiting" && after.length > 0 && !card.reopened;
  const waiting = status === "waiting" && !skipped;
  const running = !over && !waiting && !skipped && status !== "planned";
  const [first, last] = [card.events[0], card.events.at(-1)].map((e) => Date.parse(e?.at ?? ""));
  const took = time((over ? last : Date.now()) - first || 0);
  const empty = status === "done" && all.length === 0;
  const wrongCount = wrongIn(run).length;
  const title = waiting ? "I need an answer first" : skipped ? (after.some((m) => m.role === "build") ? "Continued below" : "Question skipped") : empty ? "Nothing was built" : status === "done" ? (wrongCount > 0 ? "Finished, but not right yet" : done < all.length ? `Finished, but ${count(all.length - done, "piece")} left out` : "Finished") : status === "stopped" ? "Stopped" :
    status === "plan_rejected" ? "No usable plan came out" : over ? "This did not work" : run.stopping ? (all.length > 0 ? "Stopping after this piece…" : "Stopping after this step…") : stageWords(facts.stage);
  card.node.dataset.state = waiting ? "waiting" : skipped || empty || (status === "done" && wrongCount > 0) ? "stopped" : status === "done" ? "done" : status === "stopped" ? "stopped" : over ? "failed" : "running";

  redraw(parts.head, [title, skipped ? "" : took, done, all.length, running, run.stopping, empty], () => [
    running ? el("span", { class: "spin" }) : icon(waiting ? "question" : skipped || empty || (status === "done" && wrongCount > 0) ? "circle" : status === "done" ? "done" : status === "stopped" ? "circle" : "failed"), el("h3", {}, running ? alive(title) : title), el("span", { class: "grow" }),
    el("span", { class: "faint", text: [all.length > 0 && running ? `${done} of ${all.length}` : "", first && !skipped ? took : ""].filter(Boolean).join(" · ") }), running && !run.stopping && stopButton(card)]);

  const lastEvent = card.events.at(-1);
  card.mascot.node.hidden = !(running || waiting || card.fresh);
  card.mascot.act(waiting || (running && run.agentQuestion) ? "ask" : running ? actionOf(facts.stage, TOOL.test(lastEvent?.subject ?? "") ? lastEvent.subject : "") : "finish");

  parts.progress.hidden = !running || all.length === 0;
  parts.progress.firstChild.style.width = `${all.length === 0 ? 0 : Math.max(3, (100 * done) / all.length)}%`;

  // A row is drawn again only when it changes itself: its points pop in once, and its spinner turns on.
  const rows = all.map((task, i) => {
    const t = facts.tasks.get(task.id);
    const now = t?.state === "running" && running;
    const row = card.rows[task.id] ??= el("div", { class: "task" });
    row.style.setProperty("--at", `${LIT * Math.min(10, i)}ms`);
    row.dataset.state = now ? "now" : t?.state === "running" ? "waiting" : t?.state ?? "waiting";
    const points = t?.state === "done" && !card.demo && isOn() && POINTS.part + (t.fixed ? 0 : POINTS.firstTry);
    redraw(row, [task.title, t?.state, t?.why, now, points], () => [
      signOf(t?.state, now),
      el("span", { class: "words" }, task.title, ["blocked", "skipped"].includes(t?.state) && el("span", { class: "why", text: t.why ?? (t.state === "blocked" ? "could not be finished" : "skipped") })),
      points && el("span", { class: "got", title: t.fixed ? "Passed your checks" : "Passed your checks at the first try", text: `+${points}`, onanimationend: (ev) => ev.target.classList.add("settled") })]);
    return row;
  });
  redraw(parts.tasks, all.map((task) => task.id), () => rows);

  const missedHelper = over ? unaskedAssistant(card.request, facts.asked) : null;
  redraw(parts.helpers, [facts.asked.length, missedHelper], () => [
    ...facts.asked.map((e) => {
      const ok = e.kind !== "rejected";
      const label = e.detail ? e.detail.slice(0, 120) : e.subject;
      return el("div", { class: "helper-pill", "data-state": ok ? "done" : "failed" },
        icon(ok ? "people" : "failed"),
        el("strong", { text: "Second opinion" }),
        el("span", { class: "path grow", text: label }),
      );
    }),
    missedHelper && el("p", { class: "note", text: `Note: ${missedHelper} was not asked during this build.` }),
  ]);

  const question = running ? run.agentQuestion : null;
  const canReturn = skipped && !after.some((m) => m.role === "build");
  redraw(parts.ask, [waiting ? run.questions : null, question, running && run.mode === "agent", canReturn], () =>
    canReturn ? el("div", { class: "row" }, button("Answer it now", () => { card.reopened = true; draw(card); })) : waiting ? questions(card, run.questions ?? [], run.questionOptions ?? []) : running && run.mode === "agent" ? noteBox(card, question) : null);
  if (over) void loadResult(card);
  const changed = over ? card.result?.files ?? [] : [];
  redraw(parts.results, changed.map((f) => [f.path, f.added, f.removed]), () => results(card, changed));
  redraw(parts.next, [status, run.error, run.setupFixes, run.canPreview, run.isScoot, run.kept, run.defects, run.unchecked, run.noRepair, card === latest(), run.online?.address, run.stopping, card.lost, running, all.length, card.events.length > 0], () => next(card, { running, done, all }));
  redraw(parts.more.lastChild, [card.seq, over, run.error, run.unchecked], () => details(card, facts));
  const passed = status === "done" && all.length > 0 && done === all.length && wrongCount === 0 && uncheckedIn(run) === null;
  card.whole = passed;
  card.node.classList.toggle("landing", passed && card.fresh === true);
  redraw(parts.page, [passed && run.page === true && !REMOTE], () => passed && run.page && !REMOTE && el("button", { type: "button", class: "reveal", title: "Preview the page", onclick: () => preview({ run: card.runId }) }, still(card.runId)));
  const clean = [...facts.tasks.values()].filter((t) => t.state === "done" && !t.fixed).length;
  redraw(parts.reuse, [over, facts.use], () => over && reuseLane(facts.use));
  redraw(parts.earned, [over, card.demo, isOn(), done, clean, passed, card.counted], () => over && !card.demo ? earned({ done, first: clean, complete: passed }) : null);
  redraw(parts.then, [passed && card.counted, card === latest() && nextKey(), card.record, card.request], () => passed && card.counted && !card.demo && [sentence({ done, clean, record: card.record }) && el("p", { text: sentence({ done, clean, record: card.record }) }), card === latest() && nextStep(suggestNext, card.request)]);
  if (passed && card.fresh && !card.seen) bringUp(card);
  redraw(parts.stamp, [passed], () => passed && stamp(() => shareBuild(card, done)));
  parts.more.hidden = card.events.length === 0;
  if (running) setTimeout(() => card.node.isConnected && !isOver(card) && draw(card), 15_000);
}

function shareBuild(card, done) {
  const { files, plus, minus } = card.result ?? { files: [] };
  share({ request: card.request, demo: card.demo, facts: [`${count(done, "piece")} finished`, files.length > 0 && `${count(files.length, "file")} changed, +${plus} −${minus}`].filter(Boolean) });
}

const signOf = (state, now) => now ? el("span", { class: "spin" }) : icon({ done: "done", blocked: "failed" }[state] ?? "circle");

const SHOWN = 5;
function results(card, files) {
  const row = (name, sign, more, action) => el("button", { type: "button", class: "result", onclick: action }, icon(sign), el("span", { class: "path", text: name }), more);
  return [...files.slice(0, SHOWN).map((f) => row(f.path, "code", [f.kind === "added" && el("span", { class: "tag", text: "new" }), el("span", { class: "grow" }), f.added > 0 && el("span", { class: "plus", text: `+${f.added}` }), f.removed > 0 && el("span", { class: "minus", text: `−${f.removed}` })], () => go("panel", card, "changes", f.path))),
    files.length > SHOWN && row(`${files.length - SHOWN} more`, "more", null, () => go("panel", card, "changes"))];
}

/** The planner's questions: answers to pick from where it gave some, and always room for the user's own words. */
function questions(card, list, options) {
  const fields = list.map((q, i) => questionField(q, options[i] ?? [], `q-${card.runId}-${i}`));
  const answer = button("Continue", async () => {
    const answers = fields.map((f) => f.value());
    if (answers.includes("")) {
      fields[answers.indexOf("")].node.querySelector("input")?.focus();
      throw new Error(list.length > 1 ? "Please answer every question. A few words are enough." : "Please pick an answer, or write one. A few words are enough.");
    }
    await post(`/api/runs/${card.runId}/answer`, { answers });
    card.run = { ...card.run, status: "planning", questions: [] };
    follow(card);
    draw(card);
  }, { primary: true });
  fields.at(-1)?.own.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) answer.click(); });
  return [...fields.map((f) => f.node), el("div", { class: "row" }, answer)];
}

function questionField(q, options, name) {
  const own = el("input", { class: "input", "aria-label": options.length > 0 ? `Your own answer: ${q}` : q, placeholder: options.length > 0 ? "Or write your own answer" : "Your answer" });
  if (options.length === 0) return { node: el("label", { class: "question" }, el("span", { text: q }), own), own, value: () => own.value.trim() };
  const picks = options.map((o) => el("input", { type: "radio", name, value: o }));
  // The user's own words take the place of a picked answer, and the other way round.
  own.addEventListener("input", () => { if (own.value.trim() !== "") for (const p of picks) p.checked = false; });
  for (const p of picks) p.addEventListener("change", () => { own.value = ""; });
  const node = el("fieldset", { class: "question" }, el("legend", { text: q }), el("div", { class: "options" }, options.map((o, i) => el("label", { class: "option" }, picks[i], el("span", { text: o })))), own);
  return { node, own, value: () => own.value.trim() || (picks.find((p) => p.checked)?.value ?? "") };
}

// Agent mode: a note to the agent, or the answer to its question.
function noteBox(card, question) {
  const input = el("input", { class: "input grow", placeholder: question ? "Your answer" : "Tell the agent something…", "aria-label": question ? "Your answer" : "Note to the agent" });
  const send = button(question ? "Answer" : "Send", async () => {
    if (input.value.trim() === "") return;
    await post(`/api/runs/${card.runId}/note`, { text: input.value });
    input.value = "";
    announce("Sent. The agent reads it before its next step.");
  }, { primary: Boolean(question) });
  input.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) send.click(); });
  return [question && el("p", {}, el("strong", { text: "The agent asks: " }), question.text), el("div", { class: "row" }, input, send)];
}

/** What an error means for the user; the exact words follow it, smaller. */
/** @type {[RegExp, string][]} */
const PLAIN = [
  [/^planning failed/, "The model could not turn this into a plan. Try a smaller or clearer request, or a stronger model."],
  [/ECONNRESET|socket hang up|terminated/i, "The model stopped in the middle of its answer. Its program may have closed."],
  [/refused|unreachable|cannot (?:connect|reach)|ECONN|timed out/i, "The model did not answer. Is its program still running?"],
  [/requireGreenBaseline/, "Your project's own checks already fail, so the result could not be judged."],
  [/context|overflow|allowance/i, "This was too much for the model at once. Try a smaller request, or give the model a larger context."],
];

export const inPlainWords = (error) => PLAIN.find(([about]) => about.test(error))?.[1] ?? null;

const MOST_WRONG = 3;
/** What a test proved to be wrong with a finished build. */
const wrongIn = (run) => run.defects ?? [];
/** Open request points the review doubted and could not check. */
const uncheckedIn = (run) => (run.unchecked?.count > 0 ? run.unchecked : null);

const stopButton = (card) => button("Stop", async () => {
  await post(`/api/runs/${card.runId}/stop`);
  card.run = { ...card.run, stopping: true };
  draw(card);
}, { icon: "stop", title: "What is finished stays saved" });

/** If the request explicitly said "ask <Assistant>" and ask_model never called it, return that assistant's label. */
function unaskedAssistant(request, asked) {
  if (!request) return null;
  for (const a of app.state.assistants ?? []) {
    const escaped = a.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`\\bask\\s+${escaped}\\b`, "i").test(request)) continue;
    const hit = asked.some((e) => e.kind !== "rejected" && (`${e.subject ?? ""} ${e.detail ?? ""}`).toLowerCase().includes(a.profile.toLowerCase()));
    if (!hit) return a.label;
  }
  return null;
}

/** A connected assistant that can plan & review while a local model writes the code. */
const plannerAssistant = () => REMOTE ? null : (app.state.assistants ?? []).find((a) => !a.builds && !a.plans) ?? null;

function next(card, { running, done, all }) {
  const { run } = card;
  const path = `/api/runs/${card.runId}`;
  const row = (...buttons) => el("div", { class: "row" }, buttons);
  if (card.lost) return [el("p", { text: "The connection to this build was lost." }), row(button("Connect again", () => follow(card), { primary: true }))];
  if (running || !isOver(card)) return null;

  const planWith = () => {
    const a = plannerAssistant();
    if (!a) return null;
    return button(`Plan with ${a.label}, then try again`, async () => {
      await post("/api/settings", { second: a.profile });
      await loadState();
      await again(card);
    }, { icon: "people" });
  };
  const resume = () => button("Continue", async () => {
    await post(`${path}/resume`);
    card.run = { ...card.run, status: "running", error: null };
    follow(card);
    draw(card);
  }, { icon: "play", primary: run.status === "stopped" });
  const see = done > 0 && button(REMOTE ? "Read the summary" : "Review changes", () => go("panel", card, REMOTE ? "summary" : "changes"));
  const show = run.canPreview && !REMOTE && done > 0 && button("Preview", () => preview({ run: card.runId }), { icon: "play", primary: run.status === "done" });
  const isKept = run.kept === true;
  const keepIt = run.status === "done" && !REMOTE && !card.demo && !isKept && done > 0 && run.branch && button("Keep it", () => go("keep", card, run.branch, () => draw(card)), { icon: "check", primary: !show });
  const book = !REMOTE && !card.demo && isKept && run.status === "done" && button("Write its documentation", () => go("docs", { project: card.project, blank: true, chat: app.chat?.id ?? null }), { icon: "book" });
  const putOnline = run.isScoot && !REMOTE && !card.demo && done > 0 && run.status === "done" && button(
    run.kept ? (run.online ? "Update the live site" : "Put it online") : "Keep and put online",
    () => publishSite({ project: card.project, runId: card.runId, branch: run.branch, kept: run.kept === true, online: run.online ?? null }),
    { icon: "globe" },
  );
  const report = !see && card.events.length > 0 && button("What happened", () => go("panel", card, "summary"));
  if (run.status === "done" && all.length === 0) {
    return [el("p", { text: "The plan had no pieces to build, so nothing changed. Try describing what you want changed." }),
      row(card.demo ? null : button("Try again", () => again(card), { primary: true }), planWith(), report)];
  }
  const wrong = wrongIn(run);
  if (run.status === "done" && wrong.length > 0) {
    const tried = wrong.every((d) => d.tried);
    const fix = !REMOTE && card === latest() && button(tried ? "Try to fix it again" : "Fix it", async () => {
      await post(`${path}/repair`);
      card.run = { ...card.run, status: "running", defects: [] };
      follow(card);
      draw(card);
    }, { icon: "play", primary: !tried });
    return [el("p", { text: tried ? "It could not fix this by itself. Everything else is as it was:" : `A test shows that ${wrong.length === 1 ? "one thing is" : `${wrong.length} things are`} still wrong:` }),
      el("ul", { class: "wrong" }, wrong.slice(0, MOST_WRONG).map((d) => el("li", { text: d.problem, title: d.file })), wrong.length > MOST_WRONG && el("li", { text: `and ${wrong.length - MOST_WRONG} more` })),
      run.noRepair && problem(run.noRepair), row(fix, show && button("Preview", () => preview({ run: card.runId }), { icon: "play" }), keepIt, see, report)];
  }
  if (run.status === "done") return [el("p", { text: isKept ? "It is in your project now." : show ? "Try it. Keep it if you like it, or say below what to change." : "The result is ready. Your project changes only when you keep it." }), uncheckedIn(run) && el("p", { class: "note", text: "A part of it could not be tested automatically." }), row(show, keepIt, see, putOnline, book, report)];
  if (run.status === "stopped") return [el("p", { text: "What was finished is saved. You can continue any time." }), row(resume(), see, show)];
  if (run.status === "plan_rejected") return [el("p", { text: all.length === 0 ? "The model did not find out what to change, so nothing changed. Try again, or name the page or file you mean." : "The model's plan did not pass the checks. A smaller or clearer request often helps." }), row(button("Try again", () => again(card), { primary: true }), planWith(), report)];

  // Failed. Before the first part there is nothing to continue: the same request is sent again, after its fix if there is one.
  const why = run.error ?? (all.length > done ? `${count(all.length - done, "piece")} of ${all.length} could not be finished.` : "The final checks did not pass.");
  const fixes = REMOTE ? [] : (run.setupFixes ?? []).map((fix) => button(all.length > 0 ? fix.label : `${fix.label}, then try again`, () => applyFix(`${path}/fix`, { fix: fix.id }, () => all.length === 0 && again(card)), { primary: true, title: fix.command }));
  const with_ = (mode, label) => button(label, async () => {
    await post("/api/settings", { mode });
    await loadState();
    await again(card);
  });
  const plain = inPlainWords(why);
  return [el("p", { text: plain ?? why }), row(fixes, all.length > 0 ? resume() : card.demo ? null : button("Try again", () => again(card), { primary: fixes.length === 0 }),
    all.length === 0 && /planning failed/i.test(why) && planWith(),
    !REMOTE && all.length === 0 && /requireGreenBaseline/.test(run.error ?? "") && with_("balanced", "Build anyway"),
    !REMOTE && /connect|refused|unreachable|not listed|no model|Settings → Models/i.test(run.error ?? "") && button("Open Models", () => go("settings", "models")), see, show, report)];
}

/** The same request in the same chat, as a new build. */
async function again(card) {
  const { chat } = app;
  await post(`/api/chats/${chat.id}/send`, { text: card.request, mode: "build", project: card.project });
  await go("chat", chat.id);
}

// For whoever wants to know: what the checks caught, and what an agent did.
function details(card, facts) {
  const reasons = Map.groupBy(facts.caught, (e) => e.reasonText ?? e.reason ?? "refused");
  return [
    card.run.error && el("p", { text: card.run.error }),
    uncheckedIn(card.run) && el("details", {}, el("summary", {}, icon("right"), `Not tested automatically (${card.run.unchecked.count})`),
      el("p", { class: "faint", text: `The review was not sure of these, and could not test them: ${card.run.unchecked.why}.` }), el("ul", { class: "wrong" }, card.run.unchecked.items.map((u) => el("li", { text: u.problem, title: u.file })))),
    el("p", { class: "faint", text: [`${facts.kept} answers of the model were used, ${facts.caught.length} were caught by the checks`, facts.tokens > 0 ? `${facts.tokens.toLocaleString()} tokens` : "", reuseNote(facts.use), card.run.branch].filter(Boolean).join(" · ") }),
    ...[...reasons].sort((a, b) => b[1].length - a[1].length).map(([text, items]) => el("details", {}, el("summary", {}, icon("right"), `${text} (${items.length})`),
      items.slice(-20).map((e) => el("pre", { text: [e.task, e.subject, e.detail].filter(Boolean).join(" · ") })))),
    facts.steps.length > 0 && el("details", {}, el("summary", {}, icon("right"), `What the agent did (${facts.steps.length})`),
      facts.steps.slice(-40).map((e) => el("pre", { text: [e.task, e.subject, e.kind === "rejected" ? e.detail ?? e.reasonText : ""].filter(Boolean).join(" · ") }))),
  ];
}

/** The three levels of care, as choices that are saved at once. */
export function careChoices(changed) {
  const first = app.state.models?.[0];
  const rec = (app.state.assistants ?? []).find((a) => a.profile === first?.profile)?.recommendedMode ?? null;
  return choices("How careful", app.state.efforts.map((m) => [m.id, m.label, `${m.text[0].toUpperCase()}${m.text.slice(1)}.`, careIcon(m.id), m.id === rec && "Recommended"]), app.state.mode, async (mode) => {
    await post("/api/settings", { mode });
    app.state = await get("/api/state");
    changed();
  });
}
