// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, assistantNames, get, go, loadState, post } from "./api.js";
import { drawChat, streamOf, streamReply } from "./chat.js";
import { $, button, el, icon, menu, remember, remembered } from "./dom.js";
import { careIcon } from "./icons.js";
import { limitBars } from "./limits.js";
import { dropGuess, guess, hasGuess, takeGuess } from "./suggest.js";
import { MAX_FILES, MAX_PICTURES, readDocument, shrink } from "./files.js";
import { addProject, applyFix, makeWebsite, preview } from "./projects.js";
import { agrees } from "./reminders.js";

// The box the user writes in: chat or build, for which project, and what is attached.

const PICTURE = /\.(png|jpe?g|webp)$/i;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);
export const MOD = IS_MAC ? "Cmd" : "Ctrl";
export const enterSends = () => remembered("enterSends") !== "0";

let mode = "chat";
let can = { images: false, tools: false };
let [pictures, documents] = [[], []];
let saying = null; // a message instead of the usual line below the box
let sending = false;

const input = () => $("input");
const draftKey = () => `draft.${app.chat?.id ?? "new"}`;
let chosen = remembered("project"); // what Build works in
let looksAt = ""; // what Chat may read: nothing, until the user says so
let picked = null; // the model of the next new chat

const named = (name) => app.projects.find((p) => p.name === name) ?? null;
export const project = () => mode === "build" ? named(chosen) ?? app.projects[0] ?? null : named(looksAt);
export const setMode = (now) => {
  mode = now;
  say(null);
};
export const toggleMode = () => setMode(mode === "chat" ? "build" : "chat");

/** The model this chat uses, or the one a new chat will use. */
const model = () => {
  const { models } = app.state;
  const want = app.chat?.model ?? picked;
  return models.find((m) => m.profile === want?.profile && m.model === want?.model) ?? models[0] ?? null;
};
export function modelChoice() {
  const m = model();
  return m === null ? null : { profile: m.profile, model: m.model };
}

export async function loadAbilities() {
  const choice = modelChoice();
  can = choice === null ? { images: false, tools: false } : await get(`/api/abilities?${new URLSearchParams(choice)}`).catch(() => can);
  sync();
}

/** Say something below the box until the next change there. */
export function say(text, bad = false) {
  saying = text === null ? null : el("span", { class: bad ? "problem" : null, text });
  sync();
}

/** What a picker shows: an icon, the choice, and that there are more. */
function pick(id, sign, text, { bad = false, title = null } = {}) {
  $(id).replaceChildren(icon(sign), el("span", { class: "path", text }), icon("down"));
  $(id).classList.toggle("bad", bad);
  $(id).title = title ?? "";
}
const shortName = (name) => name.split("/").at(-1).replace(/\.gguf$/i, "");
/** The assistant behind a model of the list, or null for a model server. */
const assistantOf = (m) => app.state.assistants?.find((a) => a.profile === m?.profile) ?? null;
/** What the user calls a model: an assistant with its model, or a model's own name. */
export function nameOf(m) {
  const a = assistantOf(m);
  if (a === null) return shortName(m.model);
  return m.model === "default" ? a.label : `${a.label} ${a.models.find((x) => x.id === m.model)?.label ?? m.model}`;
}

/** Show the choices, buttons and hint that fit what is in the box. */
export function sync() {
  const { configured, models, efforts } = app.state;
  const live = streamOf(app.chat);
  const building = mode === "build";
  const [p, m] = [project(), model()];
  const reminding = Boolean(app.chat?.reminder); // it only talks about the Taskmaster page
  if (reminding && building) return setMode("chat");
  $("mode-chat").parentElement.hidden = reminding;
  $("mode-chat").setAttribute("aria-checked", String(!building));
  $("mode-build").setAttribute("aria-checked", String(building));
  $("project").hidden = reminding || !configured || (building && p === null) || (!building && (!can.tools || app.projects.length === 0));
  pick("project", "folder", p?.name ?? (building ? "Project" : "No project"), { bad: building && p !== null && p.error !== null, title: building ? "Where the code is written" : "What the model may look at" });
  $("care").hidden = !building || !configured || REMOTE;
  pick("care", careIcon(app.state.mode), efforts.find((e) => e.id === app.state.mode)?.label ?? "Custom", { title: "How careful to be" });
  $("model").hidden = models.length === 0;
  if (m) pick("model", assistantOf(m) ? "people" : "chip", nameOf(m), { bad: Boolean(m.error), title: m.error ? "This model is not running" : m.label });
  input().placeholder = reminding ? "Reply" : building && p?.stack === "scoot" ? "Tell me about the website: its name, what it is for, how to reach you" : building ? "Describe what to build" : "Ask anything, or plan what to build";
  input().style.height = "auto";
  input().style.height = `${Math.min(input().scrollHeight, 260)}px`;
  const empty = input().value.trim() === "" && (building || pictures.length + documents.length === 0);
  $("send").title = live !== null ? "Steer (stop current reply and send)" : building ? "Start building" : "Send";
  $("send").hidden = live !== null && empty;
  $("stop").hidden = live === null;
  $("send").disabled = !configured || empty || sending || (building && (p === null ? REMOTE || lacks("git") : p.error !== null));
  $("attached").hidden = pictures.length + documents.length === 0;
  $("attached").replaceChildren(...pictures.map((src, i) => chip(el("img", { src, alt: `Picture ${i + 1}` }), () => pictures.splice(i, 1))),
    ...documents.map((d, i) => chip(el("span", {}, icon("sheet"), d.name), () => documents.splice(i, 1))));
  $("note").replaceChildren(...[saying ?? hint(building, p)].flat().filter(Boolean));
}

function chip(what, remove) {
  return el("span", { class: "chip" }, what, el("button", { type: "button", class: "icon-btn", "aria-label": "Remove", onclick: () => {
    remove();
    say(null);
  } }, icon("x")));
}

/** A message of the harness as a sentence of its own. */
const sentence = (text) => `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;

const lacks = (tool) => app.state.missing?.includes(tool) === true;
const needs = (text, label, href) => [el("span", { class: "needs", text: `${text} Restart VB Harness after installing it.` }), !REMOTE && el("a", { class: "btn", href, target: "_blank", rel: "noopener noreferrer", text: label })];

/** A request for a new website of the kind VB Scoot makes: not one with bookings or payments. */
const wantsWebsite = (text) => /\b(?:web ?sites?|web ?pages?|landing ?pages?|home ?pages?|(?:one-?|single )?page for|site for|portfolio)\b/i.test(text) && !/\b(?:bookings?|payments?|checkout|web ?shop|online (?:shop|store))\b/i.test(text);

/** @returns a project's name, from what the user asked for */
function nameFrom(text) {
  const small = new Set(["website", "site", "web", "page", "landing", "homepage", "opening", "hours", "new", "a", "an", "the", "me", "my", "i", "please", "make", "create", "build", "add", "want", "for", "with", "to", "of", "and", "that", "can", "you"]);
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !small.has(w)).slice(0, 3).join("-").slice(0, 40) || "my-project";
}

/** Make the project a first build goes into, named after what the user asked for. */
async function newProject(text) {
  const base = nameFrom(text);
  for (let n = 1; ; n += 1) {
    try {
      const made = await post("/api/projects/create", { name: n === 1 ? base : `${base}-${n}`, template: "blank", confirm: true });
      await loadState();
      remember("project", chosen = made.name);
      return;
    } catch (e) {
      if (n === 20 || !/already exists/.test(e.message)) throw e;
    }
  }
}

function hint(building, p) {
  if (!app.state.configured) return "Choose a model first.";
  const m = model();
  if (m?.error) return [`${nameOf(m)} is not ${assistantOf(m) ? "installed" : "running"}.`, REMOTE ? null : button(assistantOf(m) ? "Open Assistants" : "Open Models", () => go("settings", assistantOf(m) ? "assistants" : "models"), { quiet: true })];
  if (app.chat?.reminder && m && m.place !== "here") return m.place === "online" ? "Online model: this chat and your page are sent to it." : "This model runs on another computer in your network.";
  if (!building) return null;
  if (pictures.length + documents.length > 0) return "Pictures and files work in Chat. Ask there for a description, then build from it.";
  if (p === null && REMOTE) return "Add a project on the computer first.";
  if (lacks("git")) return needs("Building needs Git, which is free.", "Get Git", "https://git-scm.com/downloads");
  if (p === null && !lacks("npm") && wantsWebsite(input().value)) return ["For a website, VB Scoot works best.", button("Use VB Scoot", () => makeWebsite(nameFrom(input().value)), { primary: true })];
  if (p === null) return ["It goes into a new project.", button("Use a folder I have", () => addProject(), { quiet: true })];
  if (p.error !== null) return [el("span", { class: "needs", text: `${sentence(p.error)} ` }), ...(REMOTE ? [] : p.fixes.map((f) => button(f.label, () => applyFix("/api/projects/fix", { name: p.name, fix: f.id }, () => sync()), { title: f.command })))];
  if (lacks("npm")) return needs("Checks need Node.js, which is free.", "Get Node.js", "https://nodejs.org/en/download");
  return "Your project changes only when you keep the result.";
}

/** Work in a project from now on; without a name, only show the list again. */
export function chooseProject(name) {
  if (name) {
    chosen = name;
    remember("project", name);
    mode = "build";
  }
  say(null);
}

/** Let Chat read the project the user works in. */
export function lookAtProject() {
  mode = "chat";
  looksAt = can.tools ? (named(chosen) ?? app.projects[0])?.name ?? "" : "";
  say(null);
}

function pickProject() {
  const building = mode === "build";
  const now = project()?.name ?? "";
  menu($("project"), [
    { heading: building ? "Build in" : "The model may look at" },
    !building && { label: "No project", icon: "x", checked: now === "", action: () => { looksAt = ""; say(null); } },
    ...app.projects.map((p) => ({ label: p.name, detail: p.error ? "needs a fix first" : null, icon: "folder", checked: p.name === now, action: () => {
      if (building) remember("project", chosen = p.name);
      else looksAt = p.name;
      say(null);
    } })),
    ...(REMOTE ? [] : [{ line: true }, { label: "Add a folder…", icon: "folderPlus", action: () => addProject() }, { label: "New project…", icon: "plus", action: () => addProject("create") }]),
  ]);
}

function pickCare() {
  const rec = assistantOf(model())?.recommendedMode ?? null;
  menu($("care"), [{ heading: "How careful" }, ...app.state.efforts.map((m) => ({
    label: m.id === rec ? `${m.label} (Recommended)` : m.label,
    detail: `${m.text[0].toUpperCase()}${m.text.slice(1)}`,
    icon: careIcon(m.id),
    checked: m.id === app.state.mode,
    action: async () => {
      try {
        await post("/api/settings", { mode: m.id });
        app.state.mode = m.id;
        say(null);
      } catch (e) {
        say(e.message, true);
      }
    },
  }))]);
}

/** Go on with another model. In a chat it takes over the whole conversation. */
export async function handOver(m) {
  const choice = { profile: m.profile, model: m.model };
  if (app.chat?.reminder) {
    // From now on the reminder writes with it too.
    if (!m.reminds) return say(`${nameOf(m)} cannot be used for a reminder.`, true);
    if (!await agrees(m)) return;
    try {
      app.chat = await post(`/api/chats/${app.chat.id}/model`, { ...choice, online: true });
    } catch (e) {
      return say(e.message, true);
    }
    go("model");
    return drawChat();
  }
  picked = choice;
  if (app.chat) app.chat = await post(`/api/chats/${app.chat.id}/model`, picked).catch(() => app.chat);
  go("model");
  if (app.chat) drawChat();
}

/** The models a chat could be handed to: the first of each other profile that runs. */
export function others() {
  const now = model();
  return app.state.models.filter((m, i, all) => !m.error && m.profile !== now?.profile && all.findIndex((o) => o.profile === m.profile) === i);
}

export function pickModel(anchor = $("model")) {
  const now = model();
  const detailOf = (m) => {
    const a = assistantOf(m);
    if (m.error) return a ? "not installed" : "not running";
    if (!a) return m.profile;
    if (m.model === "default") return "plan default";
    return a.models.some((x) => x.id === m.model) ? `alias: ${m.model}` : m.model;
  };
  const row = (m) => ({ label: nameOf(m), detail: detailOf(m), icon: assistantOf(m) ? "people" : "chip", checked: m === now, action: () => handOver(m) });
  const [mine, theirs] = [app.state.models.filter((m) => assistantOf(m) === null), app.state.assistants ?? []];
  const talking = app.chat?.messages.some((m) => m.role === "assistant");
  menu(anchor, [mine.length > 0 && { heading: talking ? "Hand this chat over to" : "Your models" }, ...mine.map(row),
    ...theirs.flatMap((a) => [{ heading: a.label, extra: limitBars(a.id) }, ...app.state.models.filter((m) => m.profile === a.profile).map(row)]),
    ...(REMOTE ? [] : [{ line: true }, { label: theirs.length > 0 ? "Assistants…" : `Connect ${assistantNames()}…`, icon: "people", action: () => go("settings", "assistants") }, { label: "More models…", icon: "sliders", action: () => go("settings", "models") }])], { right: true });
}

export async function send() {
  if ($("send").disabled) return;
  dropGuess();
  const live = streamOf(app.chat);
  if (live !== null) await stop(true);
  const text = input().value;
  const command = /^\/(compact|clear)$/.exec(text.trim())?.[1];
  if (command && app.chat) {
    input().value = "";
    return go(command);
  }
  const reads = mode === "chat" && can.tools ? project()?.name ?? "" : "";
  if (mode === "build" && project() === null) {
    sending = true;
    say("Making the project…");
    try {
      await newProject(text);
    } catch (e) {
      return say(e.message, true);
    } finally {
      sending = false;
      sync();
    }
  }
  const body = mode === "build" ? { mode, text, project: project().name } : { mode, text, ...(reads ? { reads } : {}), images: pictures, files: documents };
  sending = true;
  say(null);
  try {
    const chat = app.chat ?? await post("/api/chats", { model: modelChoice() });
    await post(`/api/chats/${chat.id}/send`, body).then(async (sent) => {
      remember(draftKey(), "");
      input().value = "";
      if (mode === "chat") [pictures, documents] = [[], []];
      await show(chat, sent, body);
    });
    say(null);
  } catch (e) {
    say(e.message, true);
  } finally {
    sending = false;
    sync();
  }
}

async function show(chat, sent, body) {
  app.chat = await get(`/api/chats/${chat.id}`);
  go("title");
  drawChat();
  if (sent.stream) {
    streamReply(sent.stream, chat, async () => show(chat, await post(`/api/chats/${chat.id}/send`, body), body));
  }
  sync();
  go("chats");
}

export async function stop(immediate = false) {
  const live = streamOf(app.chat);
  if (!live) return;
  const res = await post(`/api/streams/${live.id}/stop`).catch(() => ({ stopped: false }));
  if (immediate || !res?.stopped) live.cancel?.();
  else setTimeout(() => { if (streamOf(app.chat)?.id === live.id) live.cancel?.(); }, 1200);
}

export function loadDraft(text = remembered(draftKey())) {
  dropGuess();
  input().value = text;
  say(null);
}

/** What a message in the box is for, to guess the rest of it. */
const about = () => ({ mode, chat: app.chat?.id ?? "", model: modelChoice() });
/** Guess the next message of this chat, when its reply is there and nothing is written yet. */
export const guessNext = () => { if (input().value === "" && document.activeElement === input() && app.chat) guess(about); };

/** Put a text in the box, ready to build. */
export function buildFrom(text) {
  loadDraft(text);
  setMode("build");
  input().focus();
}

/** Put a design request in the box (Chat or Build) and select the project when known. */
export function askDesign(text, { targetMode = "chat", projectName = null } = {}) {
  if (projectName && named(projectName)) {
    if (targetMode === "build") {
      chosen = projectName;
      remember("project", projectName);
    } else if (can.tools) {
      looksAt = projectName;
    }
  }
  loadDraft(text);
  setMode(targetMode);
  input().focus();
}

async function attach(files) {
  if (mode === "build") return say("Pictures and files work in Chat.", true);
  for (const file of files) {
    const isPicture = PICTURE.test(file.name) || file.type.startsWith("image/");
    if ((isPicture || /\.pdf$/i.test(file.name)) && !can.images) return say("This model cannot see pictures. Choose another model for that.", true);
    if (isPicture ? pictures.length >= MAX_PICTURES : documents.length >= MAX_FILES) return say(`Up to ${MAX_PICTURES} pictures and ${MAX_FILES} files in one message.`, true);
    try {
      if (isPicture) pictures.push(await shrink(file));
      else documents.push(await readDocument(file));
    } catch (e) {
      return say(isPicture ? "That picture could not be read. Use PNG, JPEG or WebP." : e.message, true);
    }
  }
  say(null);
}

function pickSkill() {
  menu($("add"), [{ heading: "Follow a skill" }, ...app.state.skills.map((s) => ({ label: `/${s.name}`, detail: s.description.slice(0, 90), icon: "list", action: () => {
    loadDraft(`/${s.name} ${input().value.replace(/^\/[\w-]+\s*/, "")}`);
    input().focus();
  } }))]);
}

function add() {
  const choose = (accept) => {
    $("file").accept = accept;
    $("file").click();
  };
  const p = project();
  menu($("add"), [
    { label: "Picture", detail: "PNG, JPEG or WebP", icon: "image", action: () => mode === "build" ? say("Pictures and files work in Chat.", true) : can.images ? choose(".png,.jpg,.jpeg,.webp") : say("This model cannot see pictures. Choose another model for that.", true) },
    { label: "Table or PDF", detail: "CSV, Excel or PDF", icon: "sheet", action: () => mode === "build" ? say("Pictures and files work in Chat.", true) : choose(".csv,.xlsx,.pdf") },
    mode === "chat" && app.state.skills?.length > 0 && { label: "Skill", detail: "Follow set instructions", icon: "list", action: pickSkill },
    !REMOTE && app.state.configured && { line: true },
    !REMOTE && app.state.configured && { label: "Add a project…", icon: "folderPlus", action: () => addProject() },
    !REMOTE && p?.preview && { label: `Preview ${p.name}`, icon: "play", action: () => preview({ project: p.name }) },
  ]);
}

export function wireComposer() {
  for (const now of ["chat", "build"]) $(`mode-${now}`).addEventListener("click", () => {
    if (app.chat === null) remember("homeMode", now); // how the next new chat begins
    setMode(now);
  });
  $("send").addEventListener("click", send);
  $("stop").addEventListener("click", stop);
  for (const [id, open] of [["add", add], ["project", pickProject], ["care", pickCare], ["model", pickModel]]) $(id).addEventListener("click", () => open());
  $("file").addEventListener("change", (ev) => {
    void attach([...ev.target.files]);
    ev.target.value = "";
  });
  input().addEventListener("input", () => {
    remember(draftKey(), input().value);
    guess(about);
    say(null);
  });
  for (const off of ["blur", "pointerdown"]) input().addEventListener(off, dropGuess);
  input().addEventListener("keydown", (ev) => {
    if (ev.key === "Tab" && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.isComposing && takeGuess()) ev.preventDefault();
    else if (ev.key === "Escape" && hasGuess()) {
      ev.stopPropagation();
      dropGuess();
    } else if (/^(Arrow|Home|End|Page)/.test(ev.key)) dropGuess();
  });
  input().addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.isComposing || !(ev.ctrlKey || ev.metaKey || (enterSends() && !ev.shiftKey && !ev.altKey))) return;
    ev.preventDefault();
    void send();
  });
  input().addEventListener("paste", (ev) => {
    const files = [...ev.clipboardData.files];
    if (files.length === 0) return;
    ev.preventDefault();
    void attach(files);
  });
  const box = $("composer");
  box.addEventListener("dragover", (ev) => {
    if (!ev.dataTransfer.types.includes("Files")) return;
    ev.preventDefault();
    box.classList.add("over");
  });
  box.addEventListener("dragleave", (ev) => { if (!box.contains(ev.relatedTarget)) box.classList.remove("over"); });
  box.addEventListener("drop", (ev) => {
    ev.preventDefault();
    box.classList.remove("over");
    void attach([...ev.dataTransfer.files]);
  });
}

