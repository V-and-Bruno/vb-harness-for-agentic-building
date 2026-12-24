// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, post } from "./api.js";
import { $, announce, button, copy, dialog, el, icon, problem, redraw } from "./dom.js";
import { lineOf, pad } from "./pad.js";
import { editReminder, onReminders, reminderList, unread } from "./reminders.js";

// Taskmaster: one page to write on, saved by itself. Other sessions can read it and ask for changes; each request waits
// above the page for a yes.

const TOOLS = [["heading", "Heading"], ["bold", "Bold (Ctrl+B)"], ["italic", "Italic (Ctrl+I)"], null, ["check", "Tickets to tick off"], ["bullet", "Bullets"], ["number", "Numbers"], null, ["undo", "Undo (Ctrl+Z)"], ["redo", "Redo (Ctrl+Y)"]];
const ICON = { check: "checks", bullet: "list", number: "numbers", undo: "again", redo: "forward" };
const VERB = { add: "wants to add", change: "wants to change", remove: "wants to remove" };
let data = { text: "", version: "", waiting: [], command: "" };
let page = null;
let unsaved = false;
let timer = 0;
let saving = Promise.resolve();

/** Fetch what is new, and show it: the number in the sidebar always, the page while it is open. */
export async function loadTaskmaster() {
  if (REMOTE) return;
  await saving;
  const now = await get("/api/taskmaster").catch(() => null);
  if (now === null) return;
  const isNew = now.version !== data.version;
  if (!(unsaved && isNew)) data = now; // with something unsaved, the save tells the two apart
  else data.waiting = now.waiting;
  drawBadge();
  if (!page?.node.isConnected) return;
  if (isNew && !unsaved) page.pad.set(data.text);
  drawRequests();
}

/** The number in the sidebar: requests that wait, and reminders that were not read. */
function drawBadge() {
  const [asks, news] = [data.waiting.length, unread()];
  $("taskmaster-waiting").hidden = asks + news === 0;
  $("taskmaster-waiting").textContent = asks + news;
  $("open-taskmaster").title = [asks > 0 && `${asks} ${asks === 1 ? "request waits" : "requests wait"} for your OK`, news > 0 && `${news} new ${news === 1 ? "reminder" : "reminders"}`].filter(Boolean).join(", ");
}
onReminders(drawBadge);

export async function drawTaskmaster() {
  const asks = el("div", { class: "stack" });
  const state = el("span", { class: "note", role: "status" });
  const editor = pad({ label: "Taskmaster", placeholder: "Write what needs doing, one line each", onchange: () => {
    unsaved = true;
    state.textContent = "";
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 500);
  } });
  const tools = TOOLS.map((t) => t === null ? el("span", { class: "gap" }) :
    el("button", { type: "button", class: "icon-btn", "data-do": t[0], title: t[1], "aria-label": t[1], onmousedown: (ev) => ev.preventDefault(), onclick: () => {
      editor.do(t[0]);
      press();
    } }, icon(ICON[t[0]] ?? t[0])));
  const press = () => {
    const on = editor.state();
    for (const b of tools) if (b.dataset.do in on) b.setAttribute("aria-pressed", String(on[b.dataset.do]));
  };
  const bar = el("div", { class: "row tools", role: "toolbar", "aria-label": "Formatting" }, tools, el("span", { class: "grow" }), state,
    app.state.configured && el("button", { type: "button", class: "btn quiet", title: "Build the line you are on, or what you selected", onmousedown: (ev) => ev.preventDefault(), onclick: () => void build(editor) }, icon("build"), el("span", { text: "Build this" })),
    app.state.configured && button(el("span", { text: "Reminder" }), () => editReminder(), { icon: "bell", quiet: true, title: "Have a model read this page and write to you at set times" }),
    button(el("span", { text: "Share" }), connect, { icon: "plug", quiet: true, title: "Let another AI session use this page" }));
  const node = el("div", { class: "taskmaster" }, asks, reminderList(), bar, editor.node);
  page = { node, asks, state, pad: editor };
  editor.set(data.text);
  $("view").replaceChildren(node);
  const watch = () => node.isConnected ? press() : document.removeEventListener("selectionchange", watch);
  document.addEventListener("selectionchange", watch);
  editor.node.focus();
  drawRequests();
  await loadTaskmaster();
}

/** Write what is unsaved now. One save at a time, each on top of the one before. */
export function save() {
  clearTimeout(timer);
  saving = saving.then(async () => {
    if (!unsaved || page === null) return;
    const { state } = page;
    const text = page.pad.get();
    unsaved = false;
    try {
      data.version = (await post("/api/taskmaster", { text, version: data.version })).version;
      data.text = text;
      state.textContent = "Saved";
    } catch (e) {
      unsaved = true;
      if (/another window/.test(e.message)) return clash(text);
      state.replaceChildren(problem(`Not saved: ${e.message}`));
    }
  });
  return saving;
}
addEventListener("pagehide", () => void save());

async function clash(mine) {
  const now = await get("/api/taskmaster");
  const box = dialog("This page was changed somewhere else", el("p", { text: "Another window saved it while you were writing here. Which one do you want to keep?" }), [
    button("The other one", () => {
      unsaved = false;
      data = now;
      page.pad.set(now.text);
      box.close();
    }),
    button("Mine", async () => {
      data = { ...(await post("/api/taskmaster", { text: mine, version: now.version })), text: mine, waiting: now.waiting, command: now.command };
      unsaved = false;
      box.close();
    }, { primary: true })]);
}

async function build(editor) {
  const words = editor.words();
  if (words === "") return;
  await save();
  await go("home");
  go("build", words);
}

function drawRequests() {
  const { waiting } = data;
  const fits = waiting.filter((w) => w.effect !== null);
  redraw(page.asks, waiting, () => waiting.length === 0 ? [] : [
    el("section", { class: "asks" }, el("div", { class: "row" }, el("h3", { text: "Needs your OK" }), el("span", { class: "grow" }), fits.length > 1 && button(`Approve all ${fits.length}`, () => answerAll(fits), { primary: true })),
      waiting.map((w) => card(w, waiting.length === 1)))]);
}

// Everything that would change is shown here, whole: a yes covers what the user read and nothing else.
function card(ask, isOnly) {
  const { effect } = ask;
  const shown = (cls, text) => text !== "" && el("div", { class: `pad ${cls}` }, text.split("\n").map(lineOf));
  return el("div", { class: "ask" },
    el("div", { class: "row" }, el("p", { class: "grow" }, el("strong", { text: ask.from }), ` ${VERB[ask.action]}`, ask.under !== "" && ` under “${ask.under}”`),
      button("Decline", () => answer(ask, "decline"), { quiet: true }), effect && button("Approve", () => answer(ask, "approve"), { primary: isOnly })),
    effect ? [shown("out", effect.before), shown("in", effect.after)] : el("p", { class: "note", text: "This does not fit the page any more: the text it was about has changed." }),
    ask.why && el("p", { class: "why", text: ask.why }));
}

async function answer(ask, word) {
  await save();
  try {
    await post(`/api/taskmaster/${ask.id}/${word}`, { seen: ask.seen });
    announce(word === "approve" ? "Approved" : "Declined");
  } finally {
    await loadTaskmaster();
  }
}

// One after another, with what is on the screen now: a request that arrives meanwhile is not covered by this click.
async function answerAll(shown) {
  await save();
  try {
    for (const ask of shown) await post(`/api/taskmaster/${ask.id}/approve`, { seen: ask.seen });
  } finally {
    await loadTaskmaster();
  }
}

function connect() {
  const run = data.command;
  const text = `You can use my Taskmaster page, where I keep what needs doing. Run these in a terminal:
- Read it: ${run}
- Ask to add a ticket: ${run} add "What needs doing" --from "Your name" --why "Reason"
  (--under "Heading" puts it below that heading)
- Ask to change some text: ${run} change "- [ ] Old text" "- [x] Old text" --from "Your name"
- Ask to remove some text: ${run} remove "- [ ] Old text" --from "Your name" --why "Reason"
- See my answer: ${run} check REQUEST
The page is Markdown; "- [ ]" is an open ticket and "- [x]" is a done one. You can only ask: I approve each change myself in VB Harness. Do not edit its files directly.`;
  dialog("Share this page", el("div", { class: "share" },
    el("p", { text: "Copy the invitation and paste it into another AI session. It can then read this page and ask for changes. You approve each one here." }),
    button("Copy invitation", (b) => copy(text, b), { icon: "copy", primary: true }),
    el("details", {}, el("summary", {}, icon("right"), "What it says"), el("pre", { class: "notes", text }))));
}
