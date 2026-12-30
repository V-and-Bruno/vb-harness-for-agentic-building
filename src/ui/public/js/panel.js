// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, post } from "./api.js";
import { setResult } from "./build.js";
import { fileDiff } from "./diff.js";
import { $, announce, button, confirmed, copyButton, dialog, el, icon, problem, redraw, remember, remembered, working } from "./dom.js";
import { highlight, langOf } from "./highlight.js";
import { markdown } from "./markdown.js";
import { applyDiagramCanvas, renderDiagram } from "./diagram.js";
import { applyDesignCanvas, renderPlayground } from "./playground.js";
import { chatTasks } from "./taskmaster.js";

// The panel beside the chat: whether the result is good, what changed, the files, and the live Design Playground. An edit is
// saved as a commit on the build's own branch; the user's project stays as it is until they merge the branch.

const TABS = [["changes", "Changes"], ["files", "Files"], ["summary", "Summary"], ["design", "Design"], ["diagram", "Diagram"], ["tasks", "Tasks"]];
const MIN_WIDTH = 360;
let open = null; // {card, tab, file, changes, designOpts}
/** @type {{path: string, version: any, saved: string, text: () => string, start: () => void, saving?: Promise<any> | null} | null} */
let editor = null; // saving: a promise while a save runs
let pendingCanvas = null;
let pendingDiagram = null;
const TOOLS = ["design", "diagram", "tasks"]; // the tabs that need no build

export const isOpen = (card) => open !== null && open.card === card;
export const isDesignOpen = () => open !== null && open.tab === "design";
export const isDiagramOpen = () => open !== null && open.tab === "diagram";
export const isEdited = () => editor !== null && editor.text() !== editor.saved;
async function mayLeave() {
  await editor?.saving;
  return !isEdited() || confirmed("Leave without saving?", `Your changes to ${editor.path} are not saved yet.`, "Leave", true);
}

/** @param file the file to show: scrolled to in Changes, opened in Files */
export async function openPanel(card, tab, file = null, designOpts = null) {
  if (!await mayLeave()) return;
  if (REMOTE && TOOLS.includes(tab)) return;
  editor = null;
  const here = open = { card, tab, file, changes: null, designOpts };
  const body = el("div", { class: "body plain" }, working("Loading"));
  const verdict = el("div");
  const count = el("span", { class: "count" });
  const chatId = designOpts?.chatId ?? app.chat?.id ?? null;
  const visibleTabs = REMOTE ? [["summary", "Summary"]] : TABS.filter(([id]) => (card !== null || TOOLS.includes(id)) && (id !== "tasks" || chatId !== null));
  // What a model drew comes along once; a tab that is opened again shows what became of it.
  const { canvas: _canvas, diagram: _diagram, ...rest } = designOpts ?? {};
  const titleText = tab === "design" ? "Design" : tab === "diagram" ? "Diagram" : tab === "tasks" ? "Tasks" : (card?.project || "Code");
  const hideBtn = el("button", { type: "button", class: "icon-btn", title: "Hide panel", "aria-label": "Hide panel", onclick: closePanel }, icon("panelHide"));
  const topBar = el("div", { class: "bar-top" }, hideBtn, el("span", { class: "panel-title path", text: titleText }));
  const tabsRow = visibleTabs.length > 1
    ? el("div", { class: "panel-tabs" }, el("div", { class: "tabs", role: "tablist" }, visibleTabs.map(([id, name]) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(id === tab), onclick: () => openPanel(card, id, null, rest) }, name, id === "changes" && count))))
    : null;
  $("panel").classList.toggle("is-design", tab === "design" || tab === "diagram");
  $("panel").setAttribute("aria-label", titleText);
  $("panel").replaceChildren(...[grip(), topBar, tabsRow, verdict, body].filter(Boolean));
  $("panel").hidden = false;
  document.body.classList.add("with-panel");
  go("title");
  try {
    if (!REMOTE && card !== null) {
      here.changes = await get(`/api/runs/${card.runId}/changes`);
      if (open !== here) return;
      count.textContent = here.changes.files.length;
      if (!TOOLS.includes(tab)) drawVerdict(verdict, here);
    }
    const shown = (await { summary, changes, files, design, diagram, tasks: () => chatTasks(chatId) }[tab](here, verdict, count)).filter(Boolean);
    if (open !== here) return;
    body.className = `body${tab === "changes" ? "" : tab === "files" || tab === "design" || tab === "diagram" ? " fill" : " plain"}`;
    body.replaceChildren(...shown);
    if (tab === "files") await showFile(here, file);
    else if (file) body.querySelector(`[data-path="${CSS.escape(file)}"]`)?.scrollIntoView();
  } catch (e) {
    if (open === here) body.replaceChildren(problem(e.message));
  }
}

/** Open the Design Playground in the right-hand panel, with or without an active build card. */
export async function openDesignPanel(opts = {}) {
  if (REMOTE) return;
  const card = opts.card ?? null;
  await openPanel(card, "design", null, opts);
}

/** Paint a live agent canvas update into Design Mode, opening the panel if needed. */
export async function applyToDesign(patch) {
  if (REMOTE || !patch) return;
  if (isDesignOpen()) {
    if (applyDesignCanvas(patch)) return;
    pendingCanvas = pendingCanvas ? { ...pendingCanvas, ...patch } : patch;
    return;
  }
  pendingCanvas = null;
  await openDesignPanel({ canvas: patch });
  if (pendingCanvas && isDesignOpen()) {
    const next = pendingCanvas;
    pendingCanvas = null;
    applyDesignCanvas(next);
  }
}

/** Open the chat's own task list in the right-hand panel. */
export const openTasksPanel = (card, chatId) => openPanel(card, "tasks", null, { chatId });

/** Open Diagram Mode in the right-hand panel. */
export async function openDiagramPanel(opts = {}) {
  if (REMOTE) return;
  const card = opts.card ?? null;
  await openPanel(card, "diagram", null, opts);
}

/** Paint a live Mermaid diagram update into Diagram Mode, opening the panel if needed. */
export async function applyToDiagram(patch) {
  if (REMOTE || !patch) return;
  if (isDiagramOpen()) {
    if (applyDiagramCanvas(patch)) return;
    pendingDiagram = pendingDiagram ? { ...pendingDiagram, ...patch } : patch;
    return;
  }
  pendingDiagram = null;
  await openDiagramPanel({ diagram: patch });
  if (pendingDiagram && isDiagramOpen()) {
    const next = pendingDiagram;
    pendingDiagram = null;
    applyDiagramCanvas(next);
  }
}

/** @returns false when the user stays with an unsaved edit */
export async function closePanel() {
  if (!await mayLeave()) return false;
  if (open === null) return true;
  [editor, open] = [null, null];
  $("panel").classList.remove("is-design");
  $("panel").hidden = true;
  $("panel").replaceChildren();
  document.body.classList.remove("with-panel");
  go("title");
  return true;
}

// --- the width ---

const setWidth = (px) => $("panel").style.setProperty("--panel", `${Math.round(px)}px`);
if (Number(remembered("panel")) >= MIN_WIDTH) setWidth(Number(remembered("panel")));

function grip() {
  const bar = el("div", { class: "grip", role: "separator", "aria-orientation": "vertical", "aria-label": "Width of the panel", tabindex: "0" });
  const done = () => remember("panel", $("panel").offsetWidth);
  bar.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    bar.setPointerCapture(ev.pointerId);
    bar.classList.add("on");
  });
  bar.addEventListener("pointermove", (ev) => { if (bar.classList.contains("on")) setWidth(innerWidth - ev.clientX); });
  for (const end of ["pointerup", "pointercancel"]) bar.addEventListener(end, () => {
    bar.classList.remove("on");
    done();
  });
  bar.addEventListener("keydown", (ev) => {
    const step = { ArrowLeft: 32, ArrowRight: -32 }[ev.key];
    if (!step) return;
    setWidth($("panel").offsetWidth + step);
    done();
  });
  return bar;
}

// --- is it good, and how to keep it ---

function drawVerdict(node, here) {
  const { card, changes: { files: changed, branch, edits, checks } } = here;
  if (changed.length === 0) return node.replaceChildren();
  const failed = checks?.filter((c) => !c.ok) ?? [];
  const state = checks !== null ? (failed.length === 0 ? "good" : "bad") : edits > 0 ? "warn" : card.run.status === "done" ? "good" : "warn";
  const text = checks !== null ? (failed.length === 0 ? "All checks passed" : failed.length === 1 ? "One check did not pass" : `${failed.length} checks did not pass`) : edits > 0 ? "You edited files. Run the checks again." : card.run.status === "done" ? "Checked and ready" : "This build did not finish";
  const list = el("div", { class: "checks" }, failed.map((c) => el("p", { class: "problem" }, icon("x"), el("span", {}, el("strong", { text: c.gate }), ` ${c.first ?? c.verdict}`))));
  const sign = icon({ good: "done", bad: "failed", warn: "alert" }[state]);
  const words = el("strong", { class: "path", text });
  const run = button("Run checks", async () => {
    sign.replaceWith(el("span", { class: "spin" }));
    words.textContent = "Running your project's checks…";
    try {
      here.changes.checks = await post(`/api/runs/${card.runId}/check`);
      announce(here.changes.checks.every((c) => c.ok) ? "All checks passed." : "Some checks did not pass.");
    } finally {
      drawVerdict(node, here);
    }
  }, { quiet: state !== "warn", primary: state === "warn" && edits > 0 });
  node.className = `verdict ${state}`;
  const keptTag = card.run.kept === true && el("span", { class: "tag good", text: "Kept" });
  node.replaceChildren(el("div", { class: "row" }, sign, words, el("span", { class: "grow" }), run,
    keptTag || (branch && !card.demo && button("Keep changes", () => keep(card, branch, () => drawVerdict(node, here)), { keep: state === "good" }))),
    ...(failed.length > 0 ? [list] : []));
}

// Bring the checked branch into the user's project with one click, keeping the terminal command tucked away as a fallback.
export function keep(card, branch, onKept) {
  const command = `git merge ${branch}`;
  const status = el("div", {}, el("p", { text: `Put these changes into ${card.project}? Nothing goes online.` }));
  const manual = el("details", { class: "note" },
    el("summary", { text: "Or run it in a terminal" }),
    el("div", { class: "row command" }, el("code", { class: "grow", text: command }), copyButton(command)),
  );
  const body = el("div", { class: "stack" },
    status,
    manual,
  );
  const goKeep = button("Keep changes", async () => {
    goKeep.disabled = true;
    status.replaceChildren(el("p", { class: "note", text: `Saving changes to ${card.project}…` }));
    try {
      const r = await post(`/api/runs/${card.runId}/keep`, { confirm: true });
      card.run = { ...card.run, kept: true };
      announce(`Changes kept in ${card.project}.`);
      status.replaceChildren(el("p", { class: "good", text: r.alreadyKept ? `${card.project} already has these changes.` : `Saved to ${card.project}.` }));
      manual.remove();
      box.actions.replaceChildren(button("Done", () => box.close(), { primary: true }));
      onKept?.();
    } catch (e) {
      manual.open = true;
      status.replaceChildren(problem(e.message));
      goKeep.disabled = false;
    }
  }, { keep: true });
  const box = dialog("Keep changes", body, [button("Cancel", () => box.close()), goKeep]);
}

// --- the tabs ---

async function summary({ card }) {
  const text = await get(`/api/runs/${card.runId}/report`);
  return [el("div", { class: "prose" }, markdown(text)), el("div", { class: "row" }, copyButton(text, "Copy the summary"))];
}

async function diagram(here) {
  return renderDiagram({ ...(here.designOpts ?? {}), chatId: here.designOpts?.chatId ?? null });
}

async function design(here, _verdict, count) {
  const { card, designOpts } = here;
  const project = designOpts?.project || card?.project || undefined;
  const runId = designOpts?.runId || card?.runId || undefined;
  return renderPlayground({
    ...(designOpts ?? {}),
    card,
    project,
    runId,
    onApplied: async () => {
      if (!card) return;
      const changed = await get(`/api/runs/${card.runId}/changes`).catch(() => null);
      if (changed && open === here) {
        here.changes = changed;
        count.textContent = changed.files.length;
        setResult(card, changed.files);
      }
    },
  });
}

function changes({ card, changes: { files: changed } }) {
  if (changed.length === 0) return [el("div", { class: "empty" }, icon("file"), el("p", { text: "This build changed no files." }))];
  return changed.map((f) => fileDiff(f, { open: changed.length <= 8 && f.lines.length < 400, edit: f.kind === "deleted" || f.kind === "binary" ? null : () => openPanel(card, "files", f.path) }));
}

async function files(here) {
  const all = await get(`/api/runs/${here.card.runId}/files`);
  const touched = new Set(here.changes.files.map((f) => f.path));
  const search = el("input", { class: "input", type: "search", placeholder: "Find a file", "aria-label": "Find a file" });
  const list = el("nav", { "aria-label": "Files" });
  const leaf = (path, name) => el("button", { type: "button", class: `leaf${touched.has(path) ? " changed" : ""}`, title: path, "data-path": path, "aria-current": path === here.file ? "true" : null, onclick: () => showFile(here, path) },
    icon(langOf(path) ? "code" : "file"), el("span", { class: "path", text: name }));
  const draw = () => {
    const find = search.value.trim().toLowerCase();
    const found = find ? all.filter((f) => f.toLowerCase().includes(find)) : null;
    list.replaceChildren(...(found ? found.slice(0, 200).map((f) => leaf(f, f.split("/").at(-1))) : branchOf(all, "", touched, leaf)));
    if (found?.length === 0) list.append(el("p", { class: "note", text: "No such file." }));
  };
  search.addEventListener("input", draw);
  draw();
  return [el("div", { class: "tree" }, search, list), el("div", { class: "edit-side" })];
}

// One folder of the tree: folders first. What is in a folder is drawn when it opens; one with a change starts open.
function branchOf(all, base, touched, leaf) {
  const [folders, here] = [new Map(), []];
  for (const path of all) {
    const [name, ...rest] = path.slice(base.length).split("/");
    if (rest.length === 0) here.push(leaf(path, name));
    else folders.set(name, [...(folders.get(name) ?? []), path]);
  }
  return [...[...folders].map(([name, inside]) => {
    const kids = el("div");
    const fill = () => { if (!kids.hasChildNodes()) kids.append(...branchOf(inside, `${base}${name}/`, touched, leaf)); };
    const isOpen = inside.some((p) => touched.has(p));
    if (isOpen) fill();
    return el("details", { open: isOpen, ontoggle: fill }, el("summary", {}, icon("right"), el("span", { class: "path", text: name })), kids);
  }), ...here];
}

/** Show a file beside the tree; without one, say what to do. */
async function showFile(here, path) {
  if (!await mayLeave() || open !== here) return;
  editor = null;
  here.file = path;
  const body = $("panel").querySelector(".body");
  const side = body.querySelector(".edit-side");
  body.classList.toggle("has-file", path !== null);
  for (const b of body.querySelectorAll(".leaf")) b.toggleAttribute("aria-current", b.dataset.path === path);
  if (path === null) return side.replaceChildren(el("div", { class: "empty" }, icon("code"), el("p", { text: "Choose a file to read or edit." })));
  let shown;
  try {
    shown = edit(here, path, await get(`/api/runs/${here.card.runId}/file?path=${encodeURIComponent(path)}`));
  } catch (e) {
    shown = [bar(here, path), problem(e.message)];
  }
  if (open !== here || here.file !== path) return;
  side.replaceChildren(...shown);
  /** @type {any} */ (editor)?.start(); // set by edit() above, which the checker does not see
}

const bar = (here, path, ...more) => el("div", { class: "row" }, el("button", { type: "button", class: "icon-btn back", title: "All files", "aria-label": "All files", onclick: () => showFile(here, null) }, icon("back")), el("span", { class: "path grow", text: path, title: path }), more);

// A text box whose letters are see-through, over the same text in colour.
function edit(here, path, file) {
  const { card } = here;
  const lang = langOf(path);
  const area = el("textarea", { class: "code-text", spellcheck: "false", wrap: "off", autocapitalize: "off", "aria-label": path });
  area.value = file.text;
  const [paint, numbers] = [el("code"), el("code")];
  const state = el("span", { class: "note", "aria-live": "polite" });
  const follow = () => {
    paint.style.transform = `translate(${-area.scrollLeft}px, ${-area.scrollTop}px)`;
    numbers.style.transform = `translateY(${-area.scrollTop}px)`;
  };
  const sync = () => {
    paint.replaceChildren(highlight(area.value, lang));
    redraw(numbers, area.value.split("\n").length, () => area.value.split("\n").map((_, i) => i + 1).join("\n"));
    state.textContent = isEdited() ? "Not saved" : "";
    save.disabled = !isEdited();
    follow();
  };
  const mine = editor = { path, version: file.version, saved: area.value, text: () => area.value, start: sync, saving: null }; // the text box has only \n line ends
  const save = button("Save", async () => {
    const text = area.value;
    state.textContent = "Saving…";
    const work = post(`/api/runs/${card.runId}/file`, { path, text, version: mine.version });
    mine.saving = work.catch(() => {}); // the button says why it failed
    try {
      const now = await work;
      Object.assign(mine, { version: now.version, saved: text });
      const changed = await get(`/api/runs/${card.runId}/changes`).catch(() => null);
      if (changed && open === here) {
        here.changes = changed;
        setResult(card, changed.files);
        drawVerdict($("panel").querySelector(".verdict") ?? el("div"), here);
      }
    } finally {
      mine.saving = null;
      setTimeout(() => {
        sync();
        if (!isEdited()) state.textContent = "Saved";
      });
    }
  }, { primary: true, title: "Saved in this build's copy, not in your project" });
  area.addEventListener("input", sync);
  area.addEventListener("scroll", follow);
  area.addEventListener("keydown", (ev) => {
    if (ev.key === "Tab" && !ev.shiftKey && !ev.ctrlKey && !ev.altKey) {
      ev.preventDefault();
      area.setRangeText(/^\t/m.test(area.value) ? "\t" : "  ", area.selectionStart, area.selectionEnd, "end");
      sync();
    } else if (ev.key.toLowerCase() === "s" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      save.click();
    } else if (ev.key === "Escape") { // Tab types here, so Escape is the keyboard's way out
      ev.stopPropagation();
      ($("panel").querySelector(".leaf[aria-current]") ?? $("panel").querySelector(".tabs button")).focus();
    }
  });
  return [bar(here, path, state, save), el("div", { class: "editor" }, el("pre", { class: "numbers", "aria-hidden": "true" }, numbers), el("div", { class: "sheet" }, el("pre", { class: "paint", "aria-hidden": "true" }, paint), area))];
}

addEventListener("beforeunload", (ev) => { if (isEdited()) ev.preventDefault(); });
