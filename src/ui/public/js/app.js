// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { closeAddons, drawAddonList, openAddons } from "./addons.js";
import { REMOTE, app, banner, get, go, loadState, post, probed } from "./api.js";
import { DEMO, isOver, latest, resultOf } from "./build.js";
import { drawChat, drawHome, runDemo, streamOf } from "./chat.js";
import { MOD, askDesign, buildFrom, chooseProject, loadAbilities, loadDraft, pickModel, project as selectedProject, setMode, sync, toggleMode, wireComposer, workOn } from "./composer.js";
import { hasSavedDiagrams } from "./diagram.js";
import { $, button, confirmed, dialog, el, icon, menu, remember, remembered } from "./dom.js";
import { close as closeDocs, openDocs } from "./docs.js";
import { loadLimits } from "./limits.js";
import { closePanel, isDesignOpen, isDiagramOpen, isEdited, isOpen, keep, openDesignPanel, openDiagramPanel, openTasksPanel, openPanel } from "./panel.js";
import { loadProgress } from "./progress.js";
import { addProject } from "./projects.js";
import { loadReminders } from "./reminders.js";
import { TABS, drawSettings, syncLan, syncUpdate } from "./settings.js";
import { drawTaskmaster, loadTaskmaster } from "./taskmaster.js";
import { wireTips } from "./tip.js";

// Starts the page and moves between its views: the home page, a chat, Settings.

const BUSY = ["starting", "planning", "running"];
let settingsOpen = false;
let padOpen = false;
let docsOpen = false;
/** null, "" for the list of add-ons, or the id of the open one */
let addonOpen = /** @type {string | null} */ (null);

/** Every change of view goes through here. @returns false when the user stays with an unsaved edit */
async function leave({ settings = false, notepad = false, docs = false, addon = /** @type {string | null} */ (null) } = {}) {
  if (!await closePanel()) return false;
  if (!docs) closeDocs();
  docsOpen = docs;
  closeAddons();
  addonOpen = addon;
  $("open-addons").toggleAttribute("aria-current", addon === "");
  drawAddonList(addon);
  padOpen = notepad;
  $("open-taskmaster").toggleAttribute("aria-current", notepad);
  $("open-docs").toggleAttribute("aria-current", docs);
  settingsOpen = settings;
  $("side-app").hidden = settings;
  $("side-settings").hidden = !settings;
  document.body.classList.remove("side-open");
  return true;
}

function chatSkeleton() {
  return el("div", { class: "skel-chat", "aria-hidden": "true" },
    el("span", { class: "skel skel-bubble" }),
    el("span", { class: "skel skel-line w80" }),
    el("span", { class: "skel skel-line w64" }),
    el("span", { class: "skel skel-line w72" }),
  );
}

let openSeq = 0;

async function openChat(id, focusIndex = null) {
  if (!await leave()) return;
  const seq = ++openSeq;
  $("view").setAttribute("aria-busy", "true");
  $("view").replaceChildren(chatSkeleton());
  let chat;
  try {
    chat = await get(`/api/chats/${id}`);
  } catch (e) {
    if (seq === openSeq) {
      $("view").removeAttribute("aria-busy");
      $("view").replaceChildren(el("div", { class: "home" }, el("h2", { text: "Could not open that chat" }), el("p", { class: "note", text: e.message }), button("Back to home", () => void openHome())));
    }
    throw e;
  }
  if (seq !== openSeq) return;
  $("view").removeAttribute("aria-busy");
  app.chat = chat;
  workOn(chat);
  loadDraft();
  setMode(chat.messages.at(-1)?.role === "build" ? "build" : chat.messages.at(-1)?.mode === "agent" ? "agent" : "chat");
  drawChat(focusIndex);
  drawTop();
  await drawChats();
  if (chat.reminder) await loadReminders();
}

function parseChatHash() {
  const m = /^#chat=([^&]+)(?:&m=(\d+))?$/.exec(location.hash);
  if (!m) return null;
  try {
    return { id: decodeURIComponent(m[1]), index: m[2] === undefined ? null : Number(m[2]) };
  } catch {
    return null;
  }
}

async function openHome({ refreshProgress = true } = {}) {
  if (!await leave()) return;
  if (refreshProgress) await loadProgress();
  app.chat = null;
  if (location.hash.startsWith("#chat=")) history.replaceState(null, "", location.pathname + location.search);
  workOn(null);
  loadDraft();
  setMode(REMOTE ? "chat" : remembered("homeMode") || "build"); // a build works in a copy: nothing changes until the user keeps it
  drawHome();
  drawTop();
  await drawChats();
  $("input").focus();
}

async function openSettings(tab) {
  if (!settingsOpen && !await leave({ settings: true })) return;
  document.body.classList.remove("at-home");
  $("composer").hidden = true;
  drawTop();
  await drawSettings(tab, closeSettings);
}

async function openTaskmaster() {
  if (!await leave({ notepad: true })) return;
  document.body.classList.remove("at-home");
  $("composer").hidden = true;
  app.chat = null;
  if (location.hash.startsWith("#chat=")) history.replaceState(null, "", location.pathname + location.search);
  drawTop();
  await Promise.all([drawTaskmaster(), drawChats()]);
}

/** The shelf of documentations; the chat the user came from has its own first. */
async function openDocumentation(opts = {}) {
  const chat = opts.chat ?? (docsOpen ? null : app.chat?.id ?? null);
  if (!await leave({ docs: true })) return;
  document.body.classList.remove("at-home");
  $("composer").hidden = true;
  app.chat = null;
  if (location.hash.startsWith("#chat=")) history.replaceState(null, "", location.pathname + location.search);
  drawTop();
  await Promise.all([openDocs({ ...opts, chat }), drawChats()]);
}

/** The add-ons, or one of them. */
async function openAddon(id = "") {
  if (!await leave({ addon: id })) return;
  document.body.classList.remove("at-home");
  $("composer").hidden = true;
  app.chat = null;
  if (location.hash.startsWith("#chat=")) history.replaceState(null, "", location.pathname + location.search);
  drawTop();
  await Promise.all([openAddons(id), drawChats()]);
}

const closeSettings = () => app.chat ? openChat(app.chat.id) : openHome();

/** The title row: which chat this is, how full it is, and what its build changed. */
function drawTop() {
  const chat = settingsOpen ? null : app.chat;
  const project = chat?.messages.findLast((m) => m.role === "build")?.project;
  $("crumb").hidden = !project;
  $("crumb").textContent = project === DEMO ? "Demo" : project ?? "";
  $("title").textContent = settingsOpen ? "Settings" : padOpen ? "Taskmaster" : docsOpen ? "Documentation" : addonOpen !== null ? "Add-ons" : chat?.title ?? "";
  $("chat-menu").hidden = chat === null;
  document.title = chat ? `${chat.title} · VB Harness` : "VB Harness";
  drawPanelButton(chat);
  void loadAbilities();
  void drawContext();
}

/** Pick whether this chat's top-bar canvas button should be "diagram" or "design". */
function canvasKindFor(chat) {
  if (isDiagramOpen()) return "diagram";
  if (isDesignOpen()) return "design";
  if (!chat) return "design";
  const msgs = chat.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    const readTools = (m.read ?? []).map((r) => r.tool);
    const hasDiagram = readTools.includes("update_diagram") || readTools.includes("diagram_manual") || /```mermaid\b/i.test(m.content ?? "");
    const hasDesign = readTools.includes("update_design") || readTools.includes("read_design") || /```design-canvas\b/i.test(m.content ?? "");
    if (hasDiagram && !hasDesign) return "diagram";
    if (hasDesign && !hasDiagram) return "design";
  }
  return hasSavedDiagrams(chat.id) ? "diagram" : "design";
}

function drawPanelButton(chat) {
  const card = chat && latest();
  const result = card && resultOf(card);
  $("open-panel").hidden = !card || !isOver(card) || isOpen(card) || !(REMOTE || result?.files.length > 0);
  if (!$("open-panel").hidden) {
    $("open-panel").replaceChildren(icon("panel"), REMOTE ? "Summary" : "Changes", ...(result ? [el("span", { class: "plus", text: `+${result.plus}` }), el("span", { class: "minus", text: `−${result.minus}` })] : []));
  }
  const canCanvas = !REMOTE && app.state.configured && !settingsOpen && !padOpen && !docsOpen && addonOpen === null;
  const kind = canCanvas ? canvasKindFor(chat) : null;
  $("open-diagram").hidden = kind !== "diagram";
  if (kind === "diagram") {
    const activeDiagram = isDiagramOpen();
    $("open-diagram").setAttribute("aria-pressed", String(activeDiagram));
    $("open-diagram").replaceChildren(icon("branch"), activeDiagram ? "Close Diagram" : "Diagram");
  }
  $("open-design").hidden = kind !== "design";
  if (kind === "design") {
    const active = isDesignOpen();
    $("open-design").setAttribute("aria-pressed", String(active));
    $("open-design").replaceChildren(icon("palette"), active ? "Close Design" : "Design");
  }
}

// Shown only once it matters: the chat is filling the model's memory.
async function drawContext() {
  const { chat } = app;
  const { used, total } = chat ? await get(`/api/context?${new URLSearchParams({ chat: chat.id, ...chat.model })}`).catch(() => ({})) : {};
  const full = total ? Math.min(100, Math.round((100 * used) / total)) : 0;
  $("context").hidden = full < 50 || settingsOpen || app.chat !== chat;
  $("context").textContent = `Chat ${full}% full`;
  $("context").title = "Click to shorten the older part, so the model keeps up";
}

const DAY = 86_400_000;
const midnight = () => new Date().setHours(24, 0, 0, 0);
function ageOf(updated) {
  const days = Math.floor((midnight() - Date.parse(updated)) / DAY);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days <= 7 ? "This week" : "Older";
}

/** "5m", "3h", "2d", "14 Mar": how long ago, in as little room as possible. */
function shortAge(updated) {
  const min = Math.max(0, Math.floor((Date.now() - Date.parse(updated)) / 60_000));
  return min < 1 ? "now" : min < 60 ? `${min}m` : min < 1440 ? `${Math.floor(min / 60)}h` : min < 7 * 1440 ? `${Math.floor(min / 1440)}d` : new Date(updated).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** What the end of a chat's row says: its build's state while that matters, else its age. */
function stateOf(chat) {
  if (BUSY.includes(chat.runStatus) || streamOf(chat)) return el("span", { class: "state", title: "Working" }, el("span", { class: "spin" }));
  if (chat.runStatus === "waiting") return el("span", { class: "state waiting", title: "Has a question for you" }, icon("question"), "Needs you");
  return el("span", { class: "age", text: shortAge(chat.updated) });
}

/** Chats in the sidebar; the rest are a search away. */
const SHOWN = 60;
let showArchived = false;
async function drawChats() {
  app.state.chats = await get("/api/chats").catch(() => app.state.chats);
  const active = (c) => BUSY.includes(c.runStatus) || c.runStatus === "waiting";
  const all = app.state.chats;
  const visible = all.filter((c) => !c.archived);
  const archived = all.filter((c) => c.archived);
  let group = null;
  const sorted = [...visible.filter(active), ...visible.filter((c) => !active(c))];
  const rowOf = (c) => el("button", { type: "button", class: "row-btn chat-row", title: c.title, "aria-current": c.id === app.chat?.id ? "true" : null, onclick: () => openChat(c.id) }, c.reminder && icon("bell"), el("span", { class: "path", text: c.title }), stateOf(c));
  const archivedSection = archived.length > 0 ? [
    el("button", {
      type: "button",
      class: "row-btn archived-toggle",
      "aria-expanded": String(showArchived),
      onclick: () => {
        showArchived = !showArchived;
        void drawChats();
      },
    }, icon(showArchived ? "down" : "right"), el("span", { class: "path", text: "Archived" }), el("span", { class: "age", text: String(archived.length) })),
    ...(showArchived ? archived.slice(0, SHOWN).map(rowOf) : []),
  ] : [];
  $("chat-list").replaceChildren(...sorted.slice(0, SHOWN).flatMap((c) => {
    const nextGroup = active(c) ? "In progress" : ageOf(c.updated);
    const heading = group === nextGroup ? [] : [el("div", { class: "heading", text: nextGroup })];
    group = nextGroup;
    return [...heading, rowOf(c)];
  }), ...(sorted.length > SHOWN ? [el("button", { type: "button", class: "row-btn", onclick: finder }, icon("search"), el("span", { class: "path", text: `Search all ${sorted.length.toLocaleString()} chats` }))] : []), ...archivedSection);
}

function rename() {
  if (!app.chat) return;
  const input = el("input", { class: "input", value: app.chat.title, "aria-label": "Title" });
  const save = button("Rename", async () => {
    if (!app.chat) return;
    app.chat = await post(`/api/chats/${app.chat.id}/rename`, { title: input.value });
    box.close();
    drawTop();
    await drawChats();
  }, { primary: true });
  input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") save.click(); });
  const box = dialog("Rename the chat", input, [save]);
  input.select();
}

const failed = (e) => dialog("That did not work", el("p", { text: e.message }));

async function shorten() {
  if (!app.chat || streamOf(app.chat)) return;
  const from = app.chat.summary?.upTo ?? -1;
  const turns = (app.chat.messages ?? []).filter((m, i) => i > from && (m.role === "user" || m.role === "assistant"));
  if (turns.length === 0) {
    failed({ message: "There are no new messages to shorten yet." });
    return;
  }
  $("context").textContent = "Shortening…";
  $("context").hidden = false;
  try {
    app.chat = await post(`/api/chats/${app.chat.id}/compact`);
    drawChat();
  } catch (e) {
    failed(e);
  }
  await drawContext();
}

async function empty() {
  if (!app.chat) return;
  const id = app.chat.id;
  if (!await confirmed("Empty this chat?", "All its messages are deleted. This cannot be undone.", "Empty", true)) return;
  try {
    await post(`/api/chats/${id}/clear`);
    await openChat(id);
  } catch (e) {
    failed(e);
  }
}

async function toggleArchive() {
  if (!app.chat) return;
  const next = !app.chat.archived;
  try {
    app.chat = await post(`/api/chats/${app.chat.id}/archive`, { archived: next });
    if (next) {
      await openHome();
    } else {
      drawTop();
      await drawChats();
    }
  } catch (e) {
    failed(e);
  }
}

async function remove() {
  if (!app.chat) return;
  const id = app.chat.id;
  if (!await confirmed("Delete this chat?", "Its messages are deleted. Code that a build made stays on its branch. This cannot be undone.", "Delete", true)) return;
  try {
    await post(`/api/chats/${id}/delete`);
    await openHome();
  } catch (e) {
    failed(e);
  }
}

/** One box to go anywhere: chats, and what the app can do. */
function finder() {
  if (document.querySelector("dialog")) return;
  const actions = [["New chat", "compose", openHome], ...(REMOTE ? [] : [["Add a project", "folderPlus", () => addProject()], ["New project", "plus", () => addProject("create")], ["Watch a demo", "play", runDemo], ["Taskmaster", "checks", openTaskmaster],
    ...TABS.map(([id, name, sign]) => [`Settings: ${name}`, sign, () => openSettings(id)])])];
  const input = el("input", { placeholder: "Search chats and actions", "aria-label": "Search chats and actions", role: "combobox", "aria-expanded": "true", "aria-controls": "found", autocomplete: "off", spellcheck: "false" });
  const list = el("div", { class: "found", role: "listbox", id: "found" });
  let at = 0;
  const all = () => [...list.querySelectorAll("button")];
  const choose = (n) => {
    at = (n + all().length) % Math.max(1, all().length);
    all().forEach((b, i) => b.setAttribute("aria-selected", String(i === at)));
    all()[at]?.scrollIntoView({ block: "nearest" });
  };
  const row = (text, sign, action, more) => el("button", { type: "button", role: "option", tabindex: "-1", onclick: () => {
    box.close();
    void Promise.resolve(action()).catch(failed);
  } }, icon(sign), el("span", { class: "path", text }), more);
  const draw = () => {
    const find = input.value.trim().toLowerCase();
    const has = (text) => text.toLowerCase().includes(find);
    const chats = app.state.chats.filter((c) => has(c.title)).slice(0, find ? 30 : 6).map((c) => row(c.title, "chat", () => openChat(c.id), stateOf(c)));
    const acts = actions.filter(([text]) => has(text)).map(([text, sign, action]) => row(text, sign, action));
    list.replaceChildren(...(chats.length > 0 ? [el("div", { class: "heading", text: find ? "Chats" : "Recent chats" }), ...chats] : []), ...(acts.length > 0 ? [el("div", { class: "heading", text: "Actions" }), ...acts] : []),
      ...(chats.length + acts.length === 0 ? [el("p", { class: "heading", text: "Nothing found." })] : []));
    choose(0);
    list.scrollTop = 0;
  };
  const box = el("dialog", { class: "finder", "aria-label": "Search" }, el("div", { class: "search" }, icon("search"), input, el("kbd", { text: "Esc" })), list);
  input.addEventListener("input", draw);
  input.addEventListener("keydown", (ev) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (step) {
      ev.preventDefault();
      choose(at + step);
    } else if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      all()[at]?.click();
    }
  });
  box.addEventListener("click", (ev) => { if (ev.target === box) box.close(); });
  box.addEventListener("close", () => box.remove());
  draw();
  document.body.append(box);
  box.showModal();
}

function shortcut(ev) {
  const typing = /^(TEXTAREA|INPUT|SELECT)$/.test(ev.target.tagName);
  const alt = ev.altKey && !ev.ctrlKey && !ev.metaKey;
  const action = (ev.ctrlKey || ev.metaKey) && ev.code === "KeyK" ? finder : (ev.ctrlKey || ev.metaKey) && ev.code === "KeyB" ? toggleSide : alt && ev.code === "KeyN" ? openHome : alt && ev.code === "KeyS" ? () => settingsOpen ? closeSettings() : openSettings() :
    alt && ev.code === "KeyM" ? toggleMode : !typing && ev.key === "/" ? () => $("input").focus() : ev.key === "Escape" && !document.querySelector("dialog") && !isEdited() ? (settingsOpen ? closeSettings : closePanel) : null;
  if (action === null) return;
  if (ev.key !== "Escape") ev.preventDefault();
  void action();
}

function toggleSide() {
  if (matchMedia("(max-width: 800px)").matches) return document.body.classList.toggle("side-open");
  const off = document.body.classList.toggle("no-side");
  remember("noSide", off ? "1" : "");
}

app.views = {
  home: openHome, taskmaster: openTaskmaster, docs: openDocumentation, addons: openAddon, refresh: () => loadState().then(drawChats), find: finder, chat: openChat, settings: openSettings, panel: openPanel, keep,
  design: (opts = {}) => {
    const card = opts.card ?? (app.chat ? latest() : null);
    const activeProj = opts.project ?? selectedProject()?.name ?? card?.project ?? null;
    return openDesignPanel({ ...opts, card: card && isOver(card) ? card : null, project: activeProj, chatId: opts.chatId ?? app.chat?.id ?? null });
  },
  diagram: (opts = {}) => {
    const card = opts.card ?? (app.chat ? latest() : null);
    return openDiagramPanel({ ...opts, card: card && isOver(card) ? card : null, chatId: opts.chatId ?? app.chat?.id ?? null });
  },
  tasks: () => {
    const card = latest();
    return openTasksPanel(card && isOver(card) ? card : null, app.chat.id);
  },
  askDesign: (text, opts) => askDesign(text, opts),
  chats: drawChats, title: drawTop, sync: () => {
    sync();
    void drawContext();
  }, compact: shorten, clear: empty, build: buildFrom,
  project: (name) => {
    chooseProject(name);
    if (app.chat === null && !settingsOpen) drawHome();
    drawTop();
  },
  model: () => {
    drawTop();
    void probed().then(loadAbilities, () => {});
  },
};

document.documentElement.classList.toggle("desktop", location.hash === "#desktop"); // the desktop app opens the page so
const isMac = MOD === "Cmd";
for (const b of document.querySelectorAll("[data-icon]")) b.prepend(icon(b.dataset.icon));
for (const k of document.querySelectorAll("[data-key]")) k.textContent = isMac ? k.dataset.key.replace("Ctrl+", "⌘").replace("Alt+", "⌥") : k.dataset.key;
document.body.classList.toggle("no-side", remembered("noSide") === "1");
wireComposer();
wireTips();
$("new-chat").addEventListener("click", () => openHome());
$("find").addEventListener("click", finder);
$("open-taskmaster").hidden = REMOTE;
$("open-docs").hidden = REMOTE;
$("open-addons").hidden = REMOTE;
$("open-addons").addEventListener("click", () => openAddon());
$("open-docs").addEventListener("click", () => openDocumentation());
$("open-taskmaster").addEventListener("click", openTaskmaster);
$("open-settings").addEventListener("click", () => openSettings());
$("level").addEventListener("click", () => openSettings("progress"));
for (const b of document.querySelectorAll(".side-toggle")) b.addEventListener("click", toggleSide);
$("context").addEventListener("click", shorten);
$("open-diagram").addEventListener("click", () => (isDiagramOpen() ? closePanel() : go("diagram")));
$("open-design").addEventListener("click", () => (isDesignOpen() ? closePanel() : go("design")));
$("open-panel").addEventListener("click", () => openPanel(latest(), REMOTE ? "summary" : "changes"));
$("view").addEventListener("scroll", () => document.querySelector(".main").classList.toggle("scrolled", $("view").scrollTop > 4), { passive: true });
const fileManagerLabel = () => {
  const p = app.state.runtime?.platform;
  return p === "win32" ? "Open in File Explorer" : p === "darwin" ? "Open in Finder" : "Open in Files";
};
const activeProject = () => {
  const fromBuild = app.chat?.messages.findLast((m) => m.role === "build")?.project;
  const name = (fromBuild && fromBuild !== DEMO ? fromBuild : null) ?? selectedProject()?.name ?? null;
  return name && name !== DEMO ? name : null;
};
$("chat-menu").addEventListener("click", () => {
  const proj = !REMOTE ? activeProject() : null;
  const shownCanvas = !REMOTE && app.state.configured ? canvasKindFor(app.chat) : null;
  menu($("chat-menu"), [
    { label: "Rename", icon: "edit", action: rename },
    { label: "Hand over to another model", icon: "people", action: () => pickModel($("chat-menu")) },
    { label: "Shorten older messages", icon: "shrink", action: shorten },
    ...(shownCanvas === "design" ? [{ label: "Open Diagram", icon: "branch", action: () => void go("diagram") }] : []),
    ...(shownCanvas === "diagram" ? [{ label: "Open Design", icon: "palette", action: () => void go("design") }] : []),
    ...(shownCanvas ? [{ label: "Open Tasks", icon: "checks", action: () => void go("tasks") }] : []),
    ...(proj ? [{ label: fileManagerLabel(), icon: "folder", action: () => void post("/api/projects/open", { name: proj }).catch((e) => banner(e.message)) }] : []),
    { line: true },
    { label: app.chat?.archived ? "Unarchive" : "Archive", icon: "folder", action: toggleArchive },
    { label: "Empty", icon: "x", action: empty },
    { label: "Delete", icon: "trash", danger: true, action: remove },
  ]);
});
document.addEventListener("keydown", shortcut);
document.querySelector(".main").addEventListener("pointerdown", (ev) => { if (!/** @type {Element} */ (ev.target).closest(".side-toggle")) document.body.classList.remove("side-open"); });
setInterval(() => {
  if (document.hidden) return;
  void syncLan();
  void loadLimits();
}, 15_000);
setInterval(() => { if (!document.hidden) void loadTaskmaster(); }, 15_000);
setInterval(() => void loadReminders(), 15_000); // also while the window is out of sight: that is when a notification helps
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  void loadTaskmaster();
  void loadReminders();
});

window.addEventListener("hashchange", () => {
  const target = parseChatHash();
  if (target) void openChat(target.id, target.index).catch(() => {});
});

try {
  await loadState({ fast: true });
  $("chat-list").removeAttribute("aria-busy");
  $("view").removeAttribute("aria-busy");
  const linked = parseChatHash();
  if (linked) await openChat(linked.id, linked.index).catch(() => openHome({ refreshProgress: false }));
  else await openHome({ refreshProgress: false });
  void loadState().then(() => {
    void drawChats();
    drawTop();
    sync();
    if (app.state.configured && app.chat === null && !settingsOpen && !padOpen && !docsOpen) drawHome();
  }, () => {});
  void loadProgress().then(() => {
    if (app.state.configured && app.chat === null && !settingsOpen && !padOpen && !docsOpen) drawHome();
  }, () => {});
  void loadLimits();
  void loadTaskmaster();
  void loadReminders();
  void syncLan();
  void syncUpdate();
} catch (e) {
  $("chat-list").removeAttribute("aria-busy");
  $("view").removeAttribute("aria-busy");
  $("chat-list").replaceChildren();
  $("view").replaceChildren();
  banner(e.message, button("Reload", () => location.reload()));
}
