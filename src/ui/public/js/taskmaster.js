// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, post } from "./api.js";
import { nameOf } from "./composer.js";
import { $, announce, button, confirmed, copy, dialog, el, icon, menu, problem, redraw } from "./dom.js";
import { cutList, dropList, freeName, listNames, renameList, shortName } from "./lists.js";
import { merge } from "./merge.js";
import { lineOf, pad } from "./pad.js";
import { editReminder, nextReminder, onReminders, reminderList, unread, when } from "./reminders.js";

// Taskmaster: one page to write on, saved by itself. Other sessions can read it and ask for changes; each request waits
// above the page for a yes.

const TOOLS = [["heading", "Heading"], ["bold", "Bold (Ctrl+B)"], ["italic", "Italic (Ctrl+I)"], null, ["check", "Tickets to tick off"], ["bullet", "Bullets"], ["number", "Numbers"], null, ["undo", "Undo (Ctrl+Z)"], ["redo", "Redo (Ctrl+Y)"]];
const ICON = { check: "checks", bullet: "list", number: "numbers", undo: "again", redo: "forward" };
const VERB = { add: "wants to add", change: "wants to change", remove: "wants to remove" };
let data = { text: "", version: "", waiting: [], changes: [], trusted: [], command: "" };
let page = null;
let home = null; // the block on the start page
let unsaved = false;
let timer = 0;
let saving = Promise.resolve();
let activeList = null; // the list that the Taskmaster page shows; null: all of them

/** Group checklist items inside each top-level (# Heading) section into Due and Completed. */
function organizeByStatus(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sections = [];
  let cur = { head: null, body: [] };
  for (const l of lines) {
    if (/^#\s+\S/.test(l)) {
      if (cur.head !== null || cur.body.length > 0) sections.push(cur);
      cur = { head: l, body: [] };
    } else {
      cur.body.push(l);
    }
  }
  if (cur.head !== null || cur.body.length > 0) sections.push(cur);
  const out = [];
  for (const s of sections) {
    if (s.head !== null) out.push(s.head);
    const due = [];
    const done = [];
    const other = [];
    for (const l of s.body) {
      if (/^##\s+(?:Due|Completed)\s*$/i.test(l) || /^---+$/.test(l.trim())) continue;
      if (/^\s*[-*]\s+\[ \](?:\s|$)/.test(l)) due.push(l);
      else if (/^\s*[-*]\s+\[[xX]\](?:\s|$)/.test(l)) done.push(l);
      else if (l.trim() !== "") other.push(l);
    }
    if (other.length > 0) out.push(...other);
    if (due.length > 0 || done.length > 0) {
      out.push("## Due", ...(due.length > 0 ? due : ["- [ ] "]));
      if (done.length > 0) out.push("## Completed", ...done);
    }
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** Fetch what is new, and show it: the number in the sidebar always, the page while it is open. */
export async function loadTaskmaster() {
  if (REMOTE) return;
  await saving;
  const now = await get("/api/taskmaster").catch(() => null);
  if (now === null) return;
  const isNew = now.version !== data.version;
  if (!(unsaved && isNew)) data = now; // with something unsaved, the save tells the two apart
  else Object.assign(data, { waiting: now.waiting, changes: now.changes, trusted: now.trusted });
  drawBadge();
  drawHomeTasks();
  if (!page?.node.isConnected) return;
  if (isNew && !unsaved) page.show(data.text);
  drawRequests();
}

/** The number in the sidebar: requests that wait, and reminders that were not read. */
function drawBadge() {
  const [asks, news] = [data.waiting.length, unread()];
  $("taskmaster-waiting").hidden = asks + news === 0;
  $("taskmaster-waiting").textContent = String(asks + news);
  $("open-taskmaster").title = [asks > 0 && `${asks} ${asks === 1 ? "request waits" : "requests wait"} for your OK`, news > 0 && `${news} new ${news === 1 ? "reminder" : "reminders"}`].filter(Boolean).join(", ");
}
onReminders(() => {
  drawBadge();
  drawHomeTasks();
});

/**
 * The page's editor, for the whole page or one list of it. A list is cut out while it is edited: what is typed there cannot
 * reach another one.
 * @param nameOfList () => the list to show, null for the whole page
 * @param onwrite called before each save is planned
 */
function writer(nameOfList, state, onwrite = () => {}) {
  let cut = null;
  const editor = pad({ label: "Taskmaster", placeholder: "Write what needs doing, one line each", onchange: () => {
    unsaved = true;
    state.textContent = "";
    onwrite();
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 500);
  } });
  return {
    editor,
    get: () => {
      const words = editor.get();
      return cut === null ? words : cut.isNew && words === "" ? data.text : cut.whole(words);
    },
    show: (text) => {
      const name = nameOfList(text);
      cut = name === null ? null : cutList(text, name);
      editor.set(cut === null ? text : cut.body);
    },
  };
}

/** The text buttons, the same for the whole page and for one chat's list. */
function textTools(editor) {
  const buttons = TOOLS.map((t) => t === null ? el("span", { class: "gap" }) :
    el("button", { type: "button", class: "icon-btn", "data-do": t[0], title: t[1], "aria-label": t[1], onmousedown: (ev) => ev.preventDefault(), onclick: () => {
      editor.do(t[0]);
      press();
    } }, icon(ICON[t[0]] ?? t[0])));
  const press = () => {
    const on = editor.state();
    for (const b of buttons) if (b.dataset.do in on) b.setAttribute("aria-pressed", String(on[b.dataset.do]));
  };
  return { buttons, watch: (node) => {
    const look = () => node.isConnected ? press() : document.removeEventListener("selectionchange", look);
    document.addEventListener("selectionchange", look);
  } };
}

export async function drawTaskmaster() {
  await save();
  const asks = el("div", { class: "stack" });
  const state = el("span", { class: "note", role: "status" });
  const scopesBar = el("div", { class: "row tm-scopes", role: "tablist", "aria-label": "Task lists" });
  const { editor, get: whole, show } = writer((text) => {
    if (!listNames(text).includes(activeList)) activeList = null;
    return activeList;
  }, state, () => drawScopes());
  const put = (text, list) => {
    activeList = list;
    show(text);
    drawScopes();
    if (text === data.text) return;
    unsaved = true;
    void save();
  };
  const askName = (title, note, yes, name, then) => {
    const input = el("input", { class: "input", value: name, placeholder: "e.g. Website launch", maxlength: "60", "aria-label": "List name" });
    const done = () => {
      if (input.value.trim() === "") return;
      box.close();
      then(input.value.trim());
      editor.node.focus();
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing) return;
      ev.preventDefault();
      done();
    });
    const box = dialog(title, el("div", { class: "stack" }, note && el("p", { class: "note", text: note }), input), [button("Cancel", () => box.close()), button(yes, done, { primary: true })]);
    input.select();
  };
  const remove = async (name) => {
    const lines = cutList(whole(), name).body.split("\n").filter((l) => l.replace(/^\s*(?:[-*]\s*(?:\[.?\])?|\d+\.)\s*/, "").trim() !== "").length;
    if (lines > 0 && !await confirmed(`Delete ${shortName(name)}?`, `The list and its ${lines === 1 ? "one line" : `${lines} lines`} are gone for good.`, "Delete", true)) return;
    put(dropList(whole(), name), null);
    announce(`${name} is deleted`);
    editor.node.focus();
  };
  const drawScopes = () => {
    const text = whole();
    const tab = (id, label) => el("button", { type: "button", role: "tab", class: "tm-scope", "aria-selected": String(activeList === id), title: label, onclick: () => put(whole(), id) }, shortName(label));
    scopesBar.replaceChildren(tab(null, "All"), ...listNames(text).map((n) => tab(n, n)),
      el("button", { type: "button", class: "tm-scope add", title: "Add a task list", onclick: () => askName("New task list", "It gets a tab of its own. All shows every list.", "Add list", "", (name) => {
        const now = whole();
        const free = freeName(now, name);
        put(cutList(now, free).whole("- [ ] "), free);
      }) }, icon("plus"), "New list"),
      ...(activeList === null ? [] : [el("button", { type: "button", class: "tm-scope add", title: `Rename ${activeList}`, onclick: () => askName("Rename the list", "", "Rename", activeList, (name) => {
        const now = whole();
        if (name === activeList) return;
        const free = freeName(now, name);
        put(renameList(now, activeList, free), free);
      }) }, icon("edit"), "Rename"),
      el("button", { type: "button", class: "tm-scope add", title: `Delete ${activeList}`, onclick: () => void remove(activeList) }, icon("trash"), "Delete")]));
  };
  const tools = textTools(editor);
  const more = el("button", { type: "button", class: "icon-btn", title: "More", "aria-label": "More", "aria-haspopup": "menu", onclick: () => menu(more, [
    { label: "Group Due / Done", icon: "checks", action: () => {
      editor.set(organizeByStatus(editor.get()));
      unsaved = true;
      drawScopes();
      void save();
    } },
    { label: "Share with another AI session", icon: "plug", action: connect },
  ]) }, icon("more"));
  const bar = el("div", { class: "row tools", role: "toolbar", "aria-label": "Formatting" }, tools.buttons, el("span", { class: "grow" }), state,
    app.state.configured && el("button", { type: "button", class: "btn quiet", title: "Build the line you are on, or what you selected", onmousedown: (ev) => ev.preventDefault(), onclick: () => void build(editor) }, icon("build"), el("span", { text: "Build this" })),
    app.state.configured && button(el("span", { text: "Reminder" }), () => editReminder(), { icon: "bell", quiet: true, title: "Have a model read this page and write to you at set times" }),
    app.state.configured && button(el("span", { text: "Auto-accept" }), trust, { icon: "shield", quiet: true, title: "Choose models that may change this page without asking" }),
    more);
  const node = el("div", { class: "taskmaster" }, asks, reminderList(), scopesBar, bar, editor.node);
  page = { node, asks, state, get: whole, show: (text) => {
    show(text);
    drawScopes();
  } };
  page.show(data.text);
  $("view").replaceChildren(node);
  tools.watch(node);
  editor.node.focus();
  drawRequests();
  await loadTaskmaster();
}

/** The list of one chat, for the panel beside it. It is a list on the Taskmaster page, made with the first task. */
export async function chatTasks(chatId) {
  await save();
  await loadTaskmaster();
  const chat = await get(`/api/chats/${chatId}`);
  let list = chat.tasks ?? null;
  if (list === null || !listNames(data.text).includes(list)) list = freeName(data.text, chat.title);
  const asks = el("div", { class: "stack" });
  const state = el("span", { class: "note", role: "status" });
  let claimed = chat.tasks === list;
  const { editor, get: whole, show } = writer(() => list, state, () => {
    if (claimed || editor.get() === "") return;
    claimed = true;
    void post(`/api/chats/${chatId}/tasks`, { list }).catch((e) => state.replaceChildren(problem(e.message)));
  });
  const tools = textTools(editor);
  const node = el("div", { class: "taskmaster" }, asks,
    el("div", { class: "row tools", role: "toolbar", "aria-label": "Formatting" }, tools.buttons, el("span", { class: "grow" }), state,
      button("All tasks", () => {
        activeList = null;
        return go("taskmaster");
      }, { quiet: true, icon: "checks", title: "Open Taskmaster with the lists of every chat" })),
    editor.node);
  page = { node, asks, state, get: whole, show };
  show(data.text);
  drawRequests();
  // The panel puts the list on the page after this.
  setTimeout(() => tools.watch(node));
  return [node];
}

/** Write what is unsaved now. One save at a time, each on top of the one before. */
export function save() {
  clearTimeout(timer);
  saving = saving.then(async () => {
    if (!unsaved || page === null) return;
    const { state } = page;
    const text = page.get();
    unsaved = false;
    try {
      data.version = (await post("/api/taskmaster", { text, version: data.version })).version;
      data.text = text;
      state.textContent = "Saved";
    } catch (e) {
      unsaved = true;
      if (/another window/.test(e.message)) return join(text);
      state.replaceChildren(problem(`Not saved: ${e.message}`));
    }
  });
  return saving;
}
addEventListener("pagehide", () => void save());

// Somebody else changed the page meanwhile. Other lines go together; the user decides only about the same ones.
async function join(mine) {
  const now = await get("/api/taskmaster");
  const both = merge(data.text, mine, now.text);
  if (both === null) return clash(mine, now);
  data = { ...now, text: both, version: (await post("/api/taskmaster", { text: both, version: now.version })).version };
  const typed = page.get();
  const all = merge(mine, typed, both);
  if (all === null) return clash(typed, data);
  page.show(all);
  unsaved = all !== both;
  if (unsaved) timer = setTimeout(() => void save(), 500);
  page.state.textContent = "Saved";
}

function clash(mine, now) {
  const box = dialog("This page was changed somewhere else", el("p", { text: "Another window saved it while you were writing here. Which one do you want to keep?" }), [
    button("The other one", () => {
      unsaved = false;
      data = now;
      page.show(now.text);
      box.close();
    }),
    button("Mine", async () => {
      data = { ...now, ...(await post("/api/taskmaster", { text: mine, version: now.version })), text: mine };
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
  const { waiting, changes } = data;
  const fits = waiting.filter((w) => w.effect !== null);
  redraw(page.asks, [waiting, changes], () => [changes.length > 0 && done(changes), waiting.length > 0 &&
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

// What models the user trusts changed by themselves: one line, and inside it each change with a way back.
function done(changes) {
  const lines = (cls, all) => all.length > 0 && el("div", { class: `pad ${cls}` }, all.map(lineOf));
  const who = [...new Set(changes.map((c) => c.from))];
  return el("details", { class: "asks done" },
    el("summary", {}, icon("done"), el("span", { class: "grow", text: `${who.length === 1 ? who[0] : `${who.length} models`} changed ${changes.length === 1 ? "1 thing" : `${changes.length} things`}` }), button("Got it", async () => {
      await post("/api/taskmaster/seen", { ids: changes.map((c) => c.id) });
      await loadTaskmaster();
    }, { quiet: true })),
    changes.toReversed().map((c) => el("div", { class: "ask" },
      el("div", { class: "row" }, el("p", { class: "grow" }, el("strong", { text: c.from }), c.why && ` · ${c.why}`), button("Undo", () => undo(c), { icon: "again" })),
      lines("out", c.before), lines("in", c.after))));
}

async function undo(change) {
  await save();
  try {
    await post(`/api/taskmaster/${change.id}/undo`);
    announce("Undone");
  } catch (e) {
    dialog("That did not work", el("p", { text: `${e.message[0].toUpperCase()}${e.message.slice(1)}.` }));
  }
  await loadTaskmaster();
}

const PLACES = { here: ["On this computer", "computer", "My models"], network: ["On another computer", "server", "My other computer"], online: ["Online", "globe", "Online models"] };

/** Tick who may change the page without asking: a provider with all its models, or single ones. */
function trust() {
  const list = el("div", { class: "trust" });
  const models = app.state.models.filter((m) => m.reminds || m.model === "auto");
  const groups = [...new Set(models.map((m) => m.profile))].map((name) => ({ name, all: models.filter((m) => m.profile === name) }));
  const isOn = (profile, model) => data.trusted.some((t) => t.profile === profile && t.model === model);
  const set = async (profile, model, on, place, called) => {
    if (on && place !== "here" && !await confirmed(`Trust ${called}?`, `${place === "online" ? "It is online: it does not run on this computer." : "It runs on another computer in your network."} Your Taskmaster page is sent to it when it needs it.`, "Trust it")) return draw();
    try {
      data.trusted = (await post("/api/taskmaster/trust", { profile, model, on, online: place !== "here" })).trusted;
    } catch (e) {
      dialog("That did not work", el("p", { text: e.message }));
    }
    draw();
  };
  const tick = (on, change, ...what) => el("label", { class: "tick" }, el("input", { type: "checkbox", checked: on, onchange: (ev) => change(ev.currentTarget.checked) }), what);
  const draw = () => {
    const open = new Set([...list.querySelectorAll("details[open]")].map((d) => d.dataset.name));
    list.replaceChildren(...(groups.length === 0 ? [el("p", { class: "note", text: "No model is set up yet." })] : groups.map(({ name, all }) => {
      const place = all.every((m) => m.place === "online") ? "online" : all[0].place === "network" ? "network" : "here";
      const single = all.filter((m) => m.model !== "auto");
      const called = app.state.assistants?.find((a) => a.profile === name)?.label ?? (single.length === 1 ? nameOf(single[0]) : name === "default" ? PLACES[place][2] : name);
      // One tick covers the models that run in the same place; one that is online needs a tick of its own.
      const covered = single.filter((m) => m.place === place);
      const on = isOn(name, null);
      const some = single.filter((m) => isOn(name, m.model));
      return el("section", { class: "provider", "data-on": on || some.length > 0 },
        tick(on, (now) => set(name, null, now, place, called), icon(PLACES[place][1]), el("span", { class: "grow" }, el("strong", { text: called }), el("small", { text: `${PLACES[place][0]}${covered.length > 1 ? ` · ${covered.length === 2 ? "both" : `all ${covered.length}`} models` : ""}` }))),
        (on ? covered.length < single.length : single.length > 1) && el("details", { "data-name": name, open: open.has(name) || some.length > 0 }, el("summary", {}, icon("right"), on ? "Its online models too" : "Only some of its models"),
          single.filter((m) => !on || m.place !== place).map((m) => tick(isOn(name, m.model), (now) => set(name, m.model, now, m.place, nameOf(m)), el("span", { class: "path grow", text: nameOf(m) }), m.place !== place && el("span", { class: "tag online", text: PLACES[m.place][0] })))));
    })));
  };
  draw();
  dialog("Auto-accept changes", el("div", { class: "stack" }, el("p", { text: "Tick who you trust. They can read this page in any chat and change it without asking. You can undo every change." }), list));
}

const TICKET = /^\s*[-*] \[ \]\s+(\S.*)$/;
const openTasks = () => data.text.split("\n").map((text, line) => ({ line, text, words: TICKET.exec(text)?.[1] })).filter((t) => t.words);

/** For the start page: what is next on the list, to tick off, start or add to. */
export function homeTasks() {
  if (REMOTE) return null;
  home = el("section", { class: "today-tasks", "aria-label": "Taskmaster" });
  adding = addTask();
  drawHomeTasks();
  void loadTaskmaster();
  return home;
}

const HOME_TASKS = 4;
let adding = null; // stays the same element, so what is typed in it stays too
function drawHomeTasks() {
  if (!home?.isConnected && home?.childNodes.length > 0) return;
  if (!home) return;
  const open = openTasks();
  const next = nextReminder();
  const asks = data.waiting.length;
  const typing = adding.contains(document.activeElement);
  redraw(home, [open, next, asks, unread()], () => [
    el("button", { type: "button", class: "tasks-head", title: "Open Taskmaster", onclick: () => go("taskmaster") }, icon("checks"), el("strong", { text: "Taskmaster" }),
      el("span", { class: "note", text: open.length === 0 ? "Nothing to do" : `${open.length} to do` }), el("span", { class: "grow" }),
      asks + unread() > 0 ? el("span", { class: "count", text: asks > 0 ? `${asks} ${asks === 1 ? "needs" : "need"} your OK` : `${unread()} new` }) : next && el("span", { class: "note next" }, icon("bell"), `${next.title} · ${when(next.next)}`), icon("right")),
    ...open.slice(0, HOME_TASKS).map((t, i) => {
      const row = el("div", { class: "task" });
      const box = el("input", { type: "checkbox", "aria-label": `Done: ${t.words}`, onchange: () => {
        row.classList.add("completing");
        setTimeout(() => void edit((lines) => {
          const i = lines.findIndex((l, idx) => idx === t.line && l === t.text);
          if (i < 0) return lines;
          const doneLine = lines[i].replace("[ ]", "[x]");
          let end = i;
          while (end + 1 < lines.length && /^\s*[-*] \[[ xX]\]/.test(lines[end + 1])) end += 1;
          const next = lines.toSpliced(i, 1);
          next.splice(end, 0, doneLine);
          return next;
        }), 360);
      } });
      row.append(box, el("button", { type: "button", class: "path", title: "Put it in the box below", onclick: () => go("build", t.words) }, el("span", { text: t.words })));
      if (i === 0) row.append(button("Build it", () => go("build", t.words), { icon: "build" }));
      return row;
    }),
    adding]);
  if (typing) adding.querySelector("input").focus();
}

function addTask() {
  const input = el("input", { class: "path", placeholder: "Add a task", "aria-label": "Add a task", maxlength: "500" });
  const add = async () => {
    const words = input.value.trim();
    if (words === "") return;
    input.value = "";
    await edit((lines) => {
      const last = lines.findLastIndex((l) => TICKET.test(l));
      return last < 0 ? [...lines, `- [ ] ${words}`] : lines.toSpliced(last + 1, 0, `- [ ] ${words}`);
    });
    input.focus();
  };
  input.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.isComposing) return;
    ev.preventDefault();
    void add();
  });
  return el("div", { class: "task add" }, icon("plus"), input);
}

/** One change of the page from the start page, on top of what it is now. */
async function edit(change) {
  await save();
  try {
    const now = await get("/api/taskmaster");
    const text = change(now.text === "" ? [] : now.text.split("\n")).join("\n");
    data = { ...now, text, version: (await post("/api/taskmaster", { text, version: now.version })).version };
  } catch (e) {
    dialog("That did not work", el("p", { text: e.message }));
  }
  drawHomeTasks();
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
