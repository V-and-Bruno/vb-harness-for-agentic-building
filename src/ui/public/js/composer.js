// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, assistantNames, get, go, loadState, post } from "./api.js";
import { drawChat, streamOf, streamReply } from "./chat.js";
import { $, button, dialog, el, icon, menu, remember, remembered } from "./dom.js";
import { careIcon } from "./icons.js";
import { limitsOf } from "./limits.js";
import { dropGuess, guess, hasGuess, takeGuess } from "./suggest.js";
import { DOCUMENTS, MAX_FILES, MAX_PICTURES, isPicture, readDocument, shrink } from "./files.js";
import { codeBlock } from "./markdown.js";
import { addProject, applyFix, makeWebsite, preview } from "./projects.js";
import { agrees } from "./reminders.js";

// The box the user writes in: chat or build, for which project, and what is attached.

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);
export const MOD = IS_MAC ? "Cmd" : "Ctrl";
export const enterSends = () => remembered("enterSends") !== "0";

let mode = "chat";
let can = { images: false, tools: false };
let [pictures, documents] = [[], []];
let saying = null; // a message instead of the usual line below the box
let sending = false;
let reading = 0; // files that are still being taken apart
let fading = null; // the timer of a message that goes away by itself
const [STAYS_MS, FADES_MS] = [12_000, 500];

const input = () => $("input");
const draftKey = () => `draft.${app.chat?.id ?? "new"}`;
let chosen = remembered("project"); // what Build works in
let looksAt = ""; // what Chat may read: nothing, until the user says so
let picked = lastPicked(); // the model of the next new chat

/** The model chosen last, also after a restart; null when there is none. */
function lastPicked() {
  try {
    const { profile, model } = JSON.parse(remembered("model"));
    return typeof profile === "string" && typeof model === "string" ? { profile, model } : null;
  } catch {
    return null;
  }
}
let opened = { chat: /** @type {any} */ (undefined), folders: [] }; // what Agent may look into, for one chat: nothing, until the user says so

const named = (name) => app.projects.find((p) => p.name === name) ?? null;
/** Set by "Make a new project": what is sent next starts one of its own. */
let fresh = false;
export const project = () => mode !== "build" ? named(looksAt) : fresh ? null : named(chosen) ?? app.projects[0] ?? null;
/** Build goes on in the project of the open chat; a new chat takes the one used last. */
export function workOn(chat) {
  const own = chat?.messages.findLast((m) => m.role === "build")?.project;
  [fresh, chosen] = [false, named(own) ? own : remembered("project")];
}
export const setMode = (now) => {
  const was = heights();
  mode = now;
  say(null);
  glide(was);
};

// Agent has a row for folders above the text, and the line below the box differs by mode. The box takes its new height
// in one movement, and what stands around it moves along.
const still = matchMedia("(prefers-reduced-motion: reduce)");
const GLIDE = { duration: 200, easing: "cubic-bezier(0.3, 0, 0.1, 1)" };
let gliding = [];
/** @returns the room above the text and below the box, as it is on the screen now */
function heights() {
  const [box, text] = [input().closest(".box").getBoundingClientRect(), input().closest(".field").getBoundingClientRect()];
  const below = $("starters").hidden ? $("composer").getBoundingClientRect().bottom : $("starters").getBoundingClientRect().top;
  return { above: text.top - box.top, below: below - box.bottom };
}

function glide(was) {
  for (const a of gliding) a.cancel(); // from where it stands, when the mode is changed again at once
  gliding = [];
  if (still.matches || $("composer").hidden) return;
  const now = heights();
  const [above, below] = [was.above - now.above, was.below - now.below];
  if (Math.abs(above) >= 1) {
    gliding.push(input().closest(".field").animate([{ marginTop: `${above}px` }, { marginTop: "0px" }], GLIDE));
    if (above < 0) gliding.push($("attached").animate([{ opacity: 0 }, { opacity: 1 }], GLIDE));
  }
  if (Math.abs(below) < 1) return;
  if (!$("starters").hidden) gliding.push($("starters").animate([{ marginTop: `${below}px` }, { marginTop: "0px" }], GLIDE));
  else {
    const room = parseFloat(getComputedStyle($("composer")).paddingBottom);
    gliding.push($("composer").animate([{ paddingBottom: `${Math.max(0, room + below)}px` }, { paddingBottom: `${room}px` }], GLIDE));
  }
}
export const toggleMode = () => setMode({ chat: "build", build: REMOTE ? "chat" : "agent", agent: "chat" }[mode]);

const THINKING_ORDER = ["off", "low", "medium", "high", "max"];
const THINKING_LABEL = { off: "Off", low: "Low", medium: "Medium", high: "High", max: "Max" };
const THINKING_SAY = {
  off: "Answers straight away",
  low: "A short think first",
  medium: "Weighs the options first",
  high: "Works it out step by step",
  max: "Thinks as long as it needs",
};

const thinkingKey = (m) => `thinking.${m.profile}:${m.model}`;

/** Active thinking level for a model, or null when the model has no thinking control. */
export function thinkingOf(m = model()) {
  const levels = m?.thinkingLevels;
  if (!Array.isArray(levels) || levels.length === 0) return null;
  const chatModel = app.chat?.model;
  if (chatModel && chatModel.profile === m.profile && chatModel.model === m.model) {
    if (chatModel.thinking && levels.includes(chatModel.thinking)) return chatModel.thinking;
    return m.defaultThinking && levels.includes(m.defaultThinking) ? m.defaultThinking : levels[0];
  }
  const fromPick = picked?.profile === m.profile && picked.model === m.model ? picked.thinking : null;
  if (fromPick && levels.includes(fromPick)) return fromPick;
  const saved = remembered(thinkingKey(m));
  if (saved && levels.includes(saved)) return saved;
  return m.defaultThinking && levels.includes(m.defaultThinking) ? m.defaultThinking : levels[0];
}

/** The model this chat uses, or the one a new chat will use. */
const model = () => {
  const { models } = app.state;
  const want = app.chat?.model ?? picked;
  return models.find((m) => m.profile === want?.profile && m.model === want?.model) ?? models[0] ?? null;
};
export function modelChoice() {
  const m = model();
  if (m === null) return null;
  const thinking = thinkingOf(m);
  return thinking ? { profile: m.profile, model: m.model, thinking } : { profile: m.profile, model: m.model };
}

let abilitiesSeq = 0;

export async function loadAbilities() {
  const seq = ++abilitiesSeq;
  const choice = modelChoice();
  const next = choice === null ? { images: false, tools: false } : await get(`/api/abilities?${new URLSearchParams({ profile: choice.profile, model: choice.model })}`).catch(() => null);
  if (seq !== abilitiesSeq) return;
  if (next !== null) can = next;
  sync();
}

/** Say something below the box until the next change there. A problem fades away by itself; so does what is only told once. */
export function say(text, bad = false, fades = bad) {
  clearTimeout(fading);
  const line = text === null ? null : el("span", { class: bad ? "problem" : null }, text);
  saying = line;
  sync();
  if (line === null || !fades) return;
  fading = setTimeout(() => {
    line.classList.add("leaving");
    fading = setTimeout(() => { if (saying === line) say(null); }, FADES_MS);
  }, STAYS_MS);
}

/** What a picker shows: an icon, the choice, an optional quiet suffix, and that there are more. */
function pick(id, sign, text, { bad = false, title = null, suffix = null } = {}) {
  $(id).replaceChildren(
    icon(sign),
    el("span", { class: "path", text }),
    ...(suffix ? [el("span", { class: "lv-sep", text: "·", "aria-hidden": "true" }), el("span", { class: "lv", text: suffix })] : []),
    icon("down"),
  );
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

/** What the button shows: of "maker/model" the model, as there is little room. */
const chipName = (m) => (assistantOf(m) !== null && m.model.includes("/") ? m.model.split("/").at(-1) : nameOf(m));

/** Show the choices, buttons and hint that fit what is in the box. */
export function sync() {
  const { configured, models, efforts } = app.state;
  const live = streamOf(app.chat);
  const building = mode === "build";
  const [p, m] = [project(), model()];
  const reminding = Boolean(app.chat?.reminder); // it only talks about the Taskmaster page
  const agent = mode === "agent";
  if ((reminding && mode !== "chat") || (agent && REMOTE)) return setMode("chat");
  $("mode-chat").parentElement.hidden = reminding;
  $("mode-chat").setAttribute("aria-checked", String(mode === "chat"));
  $("mode-agent").setAttribute("aria-checked", String(agent));
  $("mode-agent").hidden = REMOTE;
  $("mode-build").setAttribute("aria-checked", String(building));
  $("project").hidden = agent || reminding || !configured || (building && p === null) || (!building && (!can.tools || app.projects.length === 0));
  pick("project", "folder", p?.name ?? (building ? "Project" : "No project"), { bad: building && p !== null && p.error !== null, title: building ? "Where the code is written" : "What the model may look at" });
  $("care").hidden = !(building || agent) || !configured || REMOTE;
  if (agent) pick("care", careIcon(agentCare()), AGENT_CARE[agentCare()][0].split(" ")[0], { title: "How careful to be" });
  else pick("care", careIcon(app.state.mode), efforts.find((e) => e.id === app.state.mode)?.label ?? "Custom", { title: "How careful to be" });
  $("model").hidden = models.length === 0;
  if (m) {
    const lv = thinkingOf(m);
    pick("model", assistantOf(m) ? "people" : "chip", chipName(m), {
      bad: Boolean(m.error),
      suffix: lv ? THINKING_LABEL[lv] : null,
      title: m.error
        ? `${nameOf(m)} is not ${assistantOf(m) ? "installed" : "running"}`
        : lv ? `${m.label} · Thinking: ${THINKING_LABEL[lv]}` : m.label,
    });
  }
  input().placeholder = agent ? "Ask about your files, or have them sorted" : reminding ? "Reply" : building && p?.stack === "scoot" ? "Tell me about the website: its name, what it is for, how to reach you" : building ? "Describe what to build" : "Ask anything, or plan what to build";
  input().style.height = "auto";
  input().style.height = `${Math.min(input().scrollHeight, 260)}px`;
  const empty = input().value.trim() === "" && (mode !== "chat" || pictures.length + documents.length === 0);
  $("send").title = live !== null ? "Steer (stop current reply and send)" : building ? "Start building" : "Send";
  $("send").hidden = live !== null && empty;
  $("stop").hidden = live === null;
  $("send").disabled = !configured || empty || sending || reading > 0 || (agent && !mayAgent(m)) || (building && (p === null ? REMOTE || lacks("git") : p.error !== null));
  drawCommand();
  if (asks === null && !waits()) closeQuestion();
  const offered = suggested();
  $("attached").hidden = !agent && pictures.length + documents.length + offered.length === 0;
  if (agent) $("attached").replaceChildren(...folders().map((f) => chip(el("span", { title: f.path }, icon("folder"), el("span", { class: "path", text: f.name })), () => openFolders(folders().filter((x) => x !== f)))),
    folders().length < MAX_FOLDERS && asks !== "folder" && el("button", { type: "button", class: "chip choice", onclick: () => askForFolder() }, icon("folderPlus"), folders().length === 0 ? "Choose a folder" : "Another folder"));
  if (agent) $("attached").hidden = $("attached").childElementCount === 0;
  else $("attached").replaceChildren(...pictures.map((src, i) => chip(el("span", { class: "shot" }, el("img", { src, alt: `Picture ${i + 1}` })), () => pictures.splice(i, 1))),
    ...documents.map((d, i) => chip(el("span", {}, icon(["csv", "xlsx"].includes(d.kind) ? "sheet" : "file"), el("span", { class: "path", text: d.name })), () => documents.splice(i, 1))), ...offered);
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
  const wordsOf = (t) => (t.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !small.has(w));
  // The first sentence says what it is; the next ones say how it works.
  const first = wordsOf(text.split(/[.!?,:;\n]/)[0]);
  return (first.length > 0 ? first : wordsOf(text)).slice(0, 3).join("-").slice(0, 40) || "my-project";
}

/** Make the project a first build goes into, named after what the user asked for. */
async function newProject(text) {
  const base = nameFrom(text);
  for (let n = 1; ; n += 1) {
    try {
      const made = await post("/api/projects/create", { name: n === 1 ? base : `${base}-${n}`, template: "blank", confirm: true });
      await loadState();
      remember("project", chosen = made.name);
      fresh = false;
      return;
    } catch (e) {
      if (n === 20 || !/already exists/.test(e.message)) throw e;
    }
  }
}

/** Who gets to read the files is said here, all the time, and not in a question before each chat. */
function agentHint(m) {
  if (!m || m.place === "here") return agentCare() === "quick" ? "Quick: files change without asking. You can undo it." : null;
  return `What it reads is sent to ${nameOf(m)}, ${m.place === "online" ? "online" : "on another computer"}. Passwords and keys stay here.`;
}

function hint(building, p) {
  if (!app.state.configured) return "Choose a model first.";
  const m = model();
  if (m?.error) return [`${nameOf(m)} is not ${assistantOf(m) ? "installed" : "running"}.`, REMOTE ? null : button(assistantOf(m) ? "Open Assistants" : "Open Models", () => go("settings", assistantOf(m) ? "assistants" : "models"), { quiet: true })];
  if (app.chat?.reminder && m && m.place !== "here") return m.place === "online" ? "Online model: this chat and your page are sent to it." : "This model runs on another computer in your network.";
  if (mode === "agent") return mayAgent(m) ? agentHint(m) : m?.model === "auto" ? "Choose a model by its name for Agent." : `${nameOf(m)} cannot be used for Agent: it could run commands by itself.`;
  if (!building) return null;
  if (pictures.length + documents.length > 0) return "Pictures and files work in Chat. Ask there for a description, then build from it.";
  if (p === null && REMOTE) return "Add a project on the computer first.";
  if (lacks("git")) return needs("Building needs Git, which is free.", "Get Git", "https://git-scm.com/downloads");
  if (p === null && !lacks("npm") && wantsWebsite(input().value)) return ["For a website, VB Scoot works best.", button("Use VB Scoot", () => makeWebsite(nameFrom(input().value)), { primary: true })];
  if (p === null) return ["It goes into a new project.", fresh ? button(`Use ${(named(chosen) ?? app.projects[0]).name}`, () => { fresh = false; sync(); }, { quiet: true }) : button("Use a folder I have", () => addProject(), { quiet: true })];
  if (p.error !== null) return [el("span", { class: "needs", text: `${sentence(p.error)} ` }), ...(REMOTE ? [] : p.fixes.map((f) => button(f.label, () => applyFix("/api/projects/fix", { name: p.name, fix: f.id }, () => sync()), { title: f.command })))];
  if (lacks("npm")) return needs("Checks need Node.js, which is free.", "Get Node.js", "https://nodejs.org/en/download");
  // A new idea must not land in the last project unnoticed.
  if (!app.chat && !REMOTE) return [`It goes into ${p.name}.`, button("Make a new project", () => { fresh = true; sync(); }, { quiet: true })];
  return "Your project changes only when you keep the result.";
}

// --- the folders that Agent may look into ---

const MAX_FOLDERS = 5;
const mayAgent = (m) => !m || m.reminds === true;
const folders = () => {
  if (opened.chat !== app.chat) opened = { chat: app.chat, folders: (app.chat === null ? lastFolders() : app.chat.agent?.folders ?? []).map((path) => ({ path, name: path.split("/").at(-1) })) };
  return opened.folders;
};
/** A new chat begins in the folder that was used last. */
function lastFolders() {
  try {
    const all = JSON.parse(remembered("agent-folders") || "[]");
    return Array.isArray(all) ? all.filter((p) => typeof p === "string" && p !== "").slice(0, MAX_FOLDERS) : [];
  } catch {
    return [];
  }
}
const openFolders = (now) => { opened = { chat: app.chat, folders: now }; };
let asks = null; // what Agent asks: "folder", or "command …"

function ask(kind, title, what, ...actions) {
  asks = kind;
  $("asking").classList.toggle("wide", kind.startsWith("command"));
  $("asking").replaceChildren(el("h3", { id: "asking-title", text: title }), el("div", { class: "found" }, what), el("div", { class: "row" }, actions));
  $("asking").hidden = false;
  sync();
  $("asking").querySelector("button")?.focus({ focusVisible: false });
}

/** Which folder: the usual ones, or any other. @param then what goes on once there is one */
async function askForFolder(then = null) {
  const open = async (path) => {
    try {
      const folder = await post("/api/agent/folder", { path });
      if (!folders().some((f) => f.path === folder.path)) openFolders([...folders(), folder]);
      closeQuestion();
      say(null);
      if (then !== null) return then();
      input().focus();
    } catch (e) {
      say(sentence(e.message), true);
    }
  };
  const usual = (await get("/api/agent/folders").catch(() => ({ folders: [] }))).folders.filter((u) => !folders().some((f) => f.path === u.path));
  ask("folder", "Where should it work?",
    [...usual.map((u) => el("button", { type: "button", class: "chip choice", title: u.path, onclick: () => open(u.path) }, icon("folder"), u.name)),
      el("button", { type: "button", class: "chip choice", onclick: () => anotherFolder(open, () => askForFolder(then)) }, icon("folderPlus"), "Another folder…")],
    button("Cancel", () => { closeQuestion(); sync(); }, { quiet: true }));
}

/** The system's own window for a folder: one thing to do. Only a computer without such a window asks for the path. */
async function anotherFolder(open, again) {
  const cancel = () => button("Cancel", () => { closeQuestion(); sync(); }, { quiet: true });
  ask("folder", "Pick a folder in the window that opened", [], cancel());
  const card = $("asking").firstChild;
  try {
    const { path } = await post("/api/projects/pick");
    // Cancelled here meanwhile: then the window's answer is old.
    if (!card.isConnected || asks !== "folder") return;
    if (path) await open(path);
    else await again();
  } catch {
    if (!card.isConnected || asks !== "folder") return;
    const path = el("input", { type: "text", "aria-label": "Path of the folder", autocomplete: "off", spellcheck: "false", onkeydown: (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      void go();
    } });
    const go = () => (path.value.trim() === "" ? path.focus() : open(path.value.trim().replace(/^"(.*)"$/, "$1")));
    ask("folder", "Paste the folder's path", [path], button("Open", go, { primary: true }), cancel());
    path.focus();
  }
}

const commands = new Map(); // by chat: the command of its own that a model waits to run

/** A model wants to run a command it wrote; null when that is over. */
export function askCommand(chatId, d) {
  if (d === null) commands.delete(chatId);
  else commands.set(chatId, d);
  sync();
}

// Drawn again when the user comes back to the chat, gone in every other one.
function drawCommand() {
  const d = commands.get(app.chat?.id);
  if (d === undefined) return asks?.startsWith("command") && closeQuestion();
  if (asks === `command ${d.id}`) return;
  const answer = async (allow) => {
    commands.delete(app.chat?.id);
    closeQuestion();
    await post(`/api/agent/commands/${d.id}`, { allow }).catch((e) => say(e.message, true));
  };
  if (d.addon?.ask === "show") {
    return ask(`command ${d.id}`, `Show data from ${d.addon.addon} to ${d.addon.model}?`, [el("p", { class: "note", text: `This model answers ${d.addon.place === "online" ? "online" : "on another computer"}: what the add-on's tools find is sent there. Your yes counts from now on, for this add-on and this model.` })],
      button("Don't show it", () => answer(false), { quiet: true }), button("Show it", () => answer(true), { primary: true }));
  }
  if (d.addon?.ask === "send") {
    return ask(`command ${d.id}`, `Let ${d.addon.addon} send this?`, [el("ul", { class: "plain-steps" }, d.addon.inputs.map(([name, value]) => el("li", {}, `${name}: `, el("strong", { text: value })))), el("p", { class: "path", text: `To ${d.addon.to.join(", ")}` }),
      el("p", { class: "note", text: "The model can read your files here. Look that nothing private is in it." })], button("Don't send it", () => answer(false), { quiet: true }), button("Send it", () => answer(true), { primary: true }));
  }
  if (d.folder) {
    const m = model();
    return ask(`command ${d.id}`, `Let the model open ${d.name}?`, [el("p", { class: "path", title: d.folder, text: d.folder }), d.why && el("p", {}, el("strong", { text: "It says: " }), d.why),
      el("p", { class: "note", text: m && m.place !== "here" ? `What it reads there is sent to ${nameOf(m)}. Your yes counts for this chat.` : "Your yes counts for this chat." })].filter(Boolean),
    button("Don't open it", () => answer(false), { quiet: true }), button("Open it", () => answer(true), { primary: true }));
  }
  // The warning stands above the code, and what is approved was seen: a long command must be read to its end first.
  const code = codeBlock(d.writtenFor, d.command);
  const text = code.querySelector("pre");
  const more = el("span", { class: "note", text: "Scroll to the end of the command first." });
  const run = button("Run it once", () => answer(true), { quiet: true });
  ask(`command ${d.id}`, "Run a command the model wrote?", [el("p", { text: d.description }), el("p", {}, el("strong", { text: "What it does, says the model: " }), d.action),
    d.standsOut?.length > 0 && el("p", {}, el("strong", { text: "It may: " }), `${d.standsOut.join(", ")}.`),
    el("p", { class: "note", text: `${d.hasRead ? "The model has read things that others may have written, and those can try to trick it. Run this only if you asked for it. " : ""}Nobody checked it, and it cannot be undone here.` }), code].filter(Boolean),
  more, run, button("Don't run it", () => answer(false), { primary: true }));
  let isRead = false;
  const look = () => {
    const [end, shown] = [text.getBoundingClientRect().bottom, code.parentElement.getBoundingClientRect().bottom]; // in a low window the code itself may be cut off
    isRead ||= text.clientHeight > 0 && text.scrollHeight - text.scrollTop - text.clientHeight < 8 && end <= shown + 8;
    [run.disabled, more.hidden] = [!isRead, isRead];
  };
  text.tabIndex = 0;
  for (const box of [text, code.parentElement]) box.addEventListener("scroll", look, { passive: true });
  new ResizeObserver(look).observe(text); // a larger window may show all of it
  look();
}

/** Work in a project from now on; without a name, only show the list again. */
export function chooseProject(name) {
  if (name) {
    chosen = name;
    fresh = false;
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
      if (building) {
        fresh = false;
        remember("project", chosen = p.name);
      } else looksAt = p.name;
      say(null);
    } })),
    ...(REMOTE ? [] : [{ line: true }, { label: "Add a folder…", icon: "folderPlus", action: () => addProject() }, { label: "New project…", icon: "plus", action: () => addProject("create") }]),
  ]);
}

const AGENT_CARE = {
  careful: ["Careful", "You approve every change, file by file."],
  balanced: ["Balanced", "It asks before it changes files, and again for each delete, overwrite or command."],
  quick: ["Quick (not recommended)", "Files change without asking. You can undo it."],
};
const agentCare = () => {
  const care = app.chat?.agent?.care ?? remembered("agent-care");
  return Object.hasOwn(AGENT_CARE, care) ? care : "balanced";
};
function setCare(care) {
  remember("agent-care", care);
  if (app.chat?.agent) app.chat.agent.care = care;
  say(null);
}

const quickFor = new Set(); // the models the user said yes to, until the page is loaded again
/** Quick with a model that is not known to handle it is a choice of its own; without a yes it is Balanced again. */
async function mayBeQuick() {
  const m = model();
  if (agentCare() !== "quick" || !m || assistantOf(m)?.quick || remembered("quick-ok") === "1" || quickFor.has(nameOf(m))) return;
  let isYes = false;
  const never = el("input", { type: "checkbox" });
  await new Promise((/** @type {(v?: any) => void} */ done) => {
    const box = dialog(`Quick with ${nameOf(m)}?`, el("div", { class: "stack" }, el("p", { text: "Quick changes files without asking you first. This model may pick the wrong file, or do what a file tells it to. You can undo it." }),
      el("label", { class: "row" }, never, "Don't show me this again")),
    [button("Use Balanced", () => box.close(), { primary: true }), button("Use Quick", () => {
      isYes = true;
      box.close();
    })], done);
  });
  if (!isYes) return setCare("balanced");
  quickFor.add(nameOf(m));
  if (never.checked) remember("quick-ok", "1");
}

function pickCare() {
  if (mode === "agent") {
    return menu($("care"), [{ heading: "How careful" }, ...Object.entries(AGENT_CARE).map(([id, [label, detail]]) => ({ label, detail, icon: careIcon(id), checked: id === agentCare(), action: () => {
      setCare(id);
      void mayBeQuick();
    } }))]);
  }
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

/** Go on with another model (or a new thinking level). In a chat it takes over the whole conversation. */
export async function handOver(m, level = undefined) {
  const levels = m.thinkingLevels ?? [];
  const chosenLevel = level !== undefined && levels.includes(level) ? level : thinkingOf(m);
  if (chosenLevel) remember(thinkingKey(m), chosenLevel);
  const choice = chosenLevel ? { profile: m.profile, model: m.model, thinking: chosenLevel } : { profile: m.profile, model: m.model };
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
  remember("model", JSON.stringify({ profile: m.profile, model: m.model }));
  if (app.chat) app.chat = await post(`/api/chats/${app.chat.id}/model`, picked).catch(() => app.chat);
  go("model");
  if (app.chat) drawChat();
}

/** The models a chat could be handed to: the first of each other profile that runs. */
export function others() {
  const now = model();
  return app.state.models.filter((m, i, all) => !m.error && m.profile !== now?.profile && all.findIndex((o) => o.profile === m.profile) === i);
}

/** Quiet plan-limit strip for an assistant tab, or local-computer note. */
function quotaStrip(group) {
  if (group.assistant === null) {
    return el("div", { class: "mp-quota" }, group.models.every((m) => m.error) ? "Not running on this computer" : "Runs on this computer");
  }
  const entry = limitsOf(group.assistant.id);
  const win = (minutes) => entry?.windows?.find((w) => w.minutes === minutes && typeof w.used === "number") ?? null;
  const five = win(300);
  const seven = win(10_080);
  if (!five && !seven) return null;
  const bar = (label, w) => {
    const near = w.used >= 70;
    const fill = el("span", { class: `mp-qbar${near ? " near" : ""}` });
    const inner = el("i");
    inner.style.width = `${Math.max(w.used > 0 ? 4 : 0, Math.min(100, w.used))}%`;
    fill.append(inner);
    return [el("span", { text: label }), fill, el("span", { class: near ? "near" : null, text: `${w.used}%` })];
  };
  return el("div", { class: "mp-quota", title: `Used of your ${group.assistant.label} plan` }, [
    ...(five ? bar("5 hours", five) : []),
    ...(five && seven ? [el("span", { class: "mp-qgap" })] : []),
    ...(seven ? bar("7 days", seven) : []),
  ]);
}

/** Compact label for a model row inside its provider tab. */
function rowLabel(m, group) {
  if (group.assistant === null) return shortName(m.model);
  if (m.model === "default") return "Plan default";
  return group.assistant.models.find((x) => x.id === m.model)?.label ?? m.model;
}

/** Quiet right-hand hint for a model row (no raw alias clutter). */
function rowNote(m, group, localProfiles) {
  if (m.error) return group.assistant ? "not installed" : "not running";
  if (group.assistant && m.model === "default") return "Your plan decides";
  if (!group.assistant && localProfiles > 1) return m.profile;
  return null;
}

export function pickModel(anchor = $("model")) {
  const existing = document.querySelector(".model-pop");
  if (existing) {
    existing.shut?.();
    if (existing.anchor === anchor) return;
  }
  document.querySelector(".menu")?.shut?.();

  const mine = app.state.models.filter((m) => assistantOf(m) === null);
  const theirs = app.state.assistants ?? [];
  const localProfiles = new Set(mine.map((m) => m.profile)).size;
  const groups = [
    ...(mine.length > 0 ? [{ id: "local", name: "Local", assistant: null, models: mine }] : []),
    ...theirs.map((a) => ({ id: a.profile, name: a.label, assistant: a, models: app.state.models.filter((m) => m.profile === a.profile) })).filter((g) => g.models.length > 0),
  ];
  if (groups.length === 0) return;

  const groupOf = (m) => groups.find((g) => (g.assistant === null ? assistantOf(m) === null : g.id === m?.profile)) ?? groups[0];
  let activeModel = model() ?? groups[0].models[0];
  let tabId = groupOf(activeModel).id;
  let hoverLevel = null;

  const box = el("div", { class: "model-pop", role: "dialog", "aria-label": "Model and thinking" });
  box.addEventListener("pointermove", (ev) => {
    if (ev.pointerType === "mouse" && box.contains(document.activeElement)) document.activeElement.blur();
  });

  const place = () => {
    const at = anchor.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(at.right - box.offsetWidth, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${at.bottom + box.offsetHeight + 8 > innerHeight ? Math.max(8, at.top - box.offsetHeight - 6) : at.bottom + 6}px`;
  };

  const close = () => {
    box.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  Object.assign(box, { anchor, shut: close });
  anchor.setAttribute("aria-expanded", "true");

  const outside = (ev) => { if (!box.contains(ev.target) && !anchor.contains(ev.target)) close(); };
  const onKey = (ev) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      close();
      anchor.focus();
      return;
    }
    const target = document.activeElement;
    if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
      const tabBtns = [...box.querySelectorAll(".mp-tab")];
      const ti = tabBtns.indexOf(/** @type {any} */ (target));
      if (ti >= 0) {
        ev.preventDefault();
        const nextIdx = (ti + (ev.key === "ArrowRight" ? 1 : -1) + tabBtns.length) % tabBtns.length;
        tabId = groups[nextIdx].id;
        render(tabId, true);
        place();
        return;
      }
      const cellBtns = [...box.querySelectorAll(".mp-cells button:not(:disabled)")];
      const ci = cellBtns.indexOf(/** @type {any} */ (target));
      if (ci >= 0) {
        ev.preventDefault();
        const nextCell = cellBtns[(ci + (ev.key === "ArrowRight" ? 1 : -1) + cellBtns.length) % cellBtns.length];
        nextCell?.focus();
      }
      return;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      const rowBtns = [...box.querySelectorAll(".mp-row:not(:disabled)")];
      if (rowBtns.length === 0) return;
      ev.preventDefault();
      const ri = rowBtns.indexOf(/** @type {any} */ (target));
      const next = ri === -1
        ? (ev.key === "ArrowDown" ? 0 : rowBtns.length - 1)
        : (ri + (ev.key === "ArrowDown" ? 1 : -1) + rowBtns.length) % rowBtns.length;
      rowBtns[next]?.focus();
    }
  };

  const render = (focusTabId = null, focusVisible = false, focusSelector = null) => {
    const group = groups.find((g) => g.id === tabId) ?? groups[0];
    const activeGroup = groupOf(activeModel);
    const levels = activeModel?.thinkingLevels ?? [];
    const curLevel = thinkingOf(activeModel);
    const curIdx = curLevel ? THINKING_ORDER.indexOf(curLevel) : -1;
    const hovIdx = hoverLevel ? THINKING_ORDER.indexOf(hoverLevel) : -1;

    const head = groups.length > 1
      ? el("div", { class: "mp-tabs", role: "radiogroup", "aria-label": "Provider" }, groups.map((g) => {
          const five = g.assistant ? limitsOf(g.assistant.id)?.windows?.find((w) => w.minutes === 300)?.used : null;
          const near = typeof five === "number" && five >= 70;
          return el("button", {
            type: "button",
            role: "radio",
            class: "mp-tab",
            "data-tab": g.id,
            "aria-checked": String(g.id === group.id),
            title: near ? `${five}% of the 5-hour limit is used` : "",
            onclick: () => { tabId = g.id; render(g.id, false); place(); },
          },
            g.name,
            near && el("i", { class: "mp-low", "aria-hidden": "true" }),
            activeGroup.id === g.id && group.id !== g.id && el("i", { class: "mp-mark", "aria-hidden": "true" }),
          );
        }))
      : el("div", { class: "mp-head", text: group.name });

    const rows = el("div", { class: "mp-rows", role: "radiogroup", "aria-label": "Model" }, group.models.map((m) => {
      const selected = m.profile === activeModel?.profile && m.model === activeModel?.model;
      const note = rowNote(m, group, localProfiles);
      return el("button", {
        type: "button",
        role: "radio",
        class: `mp-row${m.error ? " off" : ""}`,
        "aria-checked": String(selected),
        onclick: async () => {
          activeModel = m;
          hoverLevel = null;
          render(null, false, '.mp-row[aria-checked="true"]');
          await handOver(m);
          activeModel = model() ?? m;
          render(null, false, '.mp-row[aria-checked="true"]');
        },
      },
        el("span", { class: "path mp-nm", text: rowLabel(m, group) }),
        note && el("small", { text: note }),
      );
    }));

    const quota = quotaStrip(group);
    const under = el("div", { class: "mp-under" }, quota);

    const cueText = levels.length === 0
      ? "No thinking control for this model"
      : THINKING_SAY[hoverLevel ?? curLevel] ?? "";
    const cueEl = el("span", { class: "path mp-cue", text: cueText });
    const cellsWrap = el("div", { class: "mp-cells", role: "radiogroup", "aria-label": "Thinking" });

    const paintCells = () => {
      const hIdx = hoverLevel ? THINKING_ORDER.indexOf(hoverLevel) : -1;
      cueEl.textContent = levels.length === 0
        ? "No thinking control for this model"
        : THINKING_SAY[hoverLevel ?? curLevel] ?? "";
      for (const btn of cellsWrap.children) {
        const idx = Number(btn.dataset.idx);
        const ok = !/** @type {HTMLButtonElement} */ (btn).disabled;
        btn.classList.toggle("lit", ok && curIdx >= 0 && idx <= curIdx);
        btn.classList.toggle("maybe", ok && hIdx >= 0 && idx > curIdx && idx <= hIdx);
      }
    };

    for (let i = 0; i < THINKING_ORDER.length; i += 1) {
      const lv = THINKING_ORDER[i];
      const allowed = levels.includes(lv);
      const cell = el("button", {
        type: "button",
        role: "radio",
        class: `mp-cell${allowed && curIdx >= 0 && i <= curIdx ? " lit" : ""}${allowed && hovIdx >= 0 && i > curIdx && i <= hovIdx ? " maybe" : ""}`,
        "aria-checked": String(curLevel === lv),
        "aria-label": THINKING_LABEL[lv],
        "data-lv": lv,
        "data-idx": String(i),
        disabled: !allowed,
        title: allowed ? THINKING_SAY[lv] : `${nameOf(activeModel)} has no ${THINKING_LABEL[lv]}`,
        onpointerenter: () => { if (allowed) { hoverLevel = lv; paintCells(); } },
        onpointerleave: () => { if (hoverLevel !== null) { hoverLevel = null; paintCells(); } },
        onclick: async () => {
          if (!allowed) return;
          hoverLevel = null;
          await handOver(activeModel, lv);
          activeModel = model() ?? activeModel;
          render(null, false, `.mp-cells button[data-lv="${CSS.escape(lv)}"]`);
        },
      }, el("i", { "aria-hidden": "true" }), el("span", { text: THINKING_LABEL[lv] }));
      cellsWrap.append(cell);
    }

    const thinkTitle = activeGroup.id === group.id ? "Thinking" : `Thinking · ${nameOf(activeModel)}`;
    const foot = el("div", { class: "mp-foot" },
      el("div", { class: "mp-say" }, el("b", { text: thinkTitle }), cueEl),
      cellsWrap,
    );

    const links = REMOTE ? null : el("div", { class: "mp-links" },
      el("button", { type: "button", class: "mp-link", onclick: () => { close(); go("settings", "assistants"); } }, icon("people"), theirs.length > 0 ? "Assistants…" : `Connect ${assistantNames()}…`),
      el("button", { type: "button", class: "mp-link", onclick: () => { close(); go("settings", "models"); } }, icon("sliders"), "More models…"),
    );

    box.replaceChildren(head, el("div", { class: "mp-body" }, rows, under), foot, ...(links ? [links] : []));
    if (focusTabId) box.querySelector(`.mp-tab[data-tab="${CSS.escape(focusTabId)}"]`)?.focus({ focusVisible });
    else if (focusSelector) box.querySelector(focusSelector)?.focus({ focusVisible: false });
  };

  render();
  document.body.append(box);
  place();
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", onKey, true);
  (box.querySelector('.mp-row[aria-checked="true"]') ?? box.querySelector(".mp-row"))?.focus({ focusVisible: false });
}

// --- sending messages ---

export async function send() {
  if ($("send").disabled || sending) return;
  if (mode === "agent") {
    if (folders().length === 0) return askForFolder(() => send());
    await mayBeQuick();
    if (sending) return;
  }
  if (mode === "chat") {
    await findNamed();
    if (sending) return;
    if (waits()) return askAboutFiles();
  }
  sending = true;
  sync();
  const sendMode = mode;
  try {
    dropGuess();
    const live = streamOf(app.chat);
    if (live !== null) await stop(true);
    const text = input().value;
    const command = /^\/(compact|clear|mcp)$/i.exec(text.trim())?.[1]?.toLowerCase();
    if (command === "mcp") {
      input().value = "";
      remember(draftKey(), "");
      const openMenu = document.querySelector(".menu");
      if (openMenu && openMenu.dataset.mcp === "1") {
        openMenu.querySelector("button:not(:disabled)")?.focus({ focusVisible: true });
      } else {
        pickMcp($("add"), { focus: true });
      }
      return;
    }
    if (command && app.chat) {
      input().value = "";
      return go(command);
    }
    const reads = sendMode === "chat" && can.tools ? project()?.name ?? "" : "";
    if (sendMode === "build" && project() === null) {
      say("Making the project…");
      await newProject(text);
    }
    const body = sendMode === "build" ? { mode: sendMode, text, project: project().name, model: modelChoice() } : sendMode === "agent" ? { mode: sendMode, text, care: agentCare(), folders: folders().map((f) => f.path), agreed: true } : { mode: sendMode, text, ...(reads ? { reads } : {}), images: pictures, files: documents };
    say(null);
    if (sendMode === "agent") remember("agent-folders", JSON.stringify(folders().map((f) => f.path)));
    const chat = app.chat ?? await post("/api/chats", { model: modelChoice() });
    await post(`/api/chats/${chat.id}/send`, body).then(async (sent) => {
      remember(draftKey(), "");
      input().value = "";
      if (sendMode === "chat") [pictures, documents] = [[], []];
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

/** Put files in the box, whatever way they came. Those that cannot be used are said, and the others still count. */
async function attach(files) {
  if (files.length === 0) return;
  const moved = mode !== "chat";
  if (moved) setMode("chat");
  reading += 1;
  say(`Reading ${files.length === 1 ? files[0].name : `${files.length} files`}…`);
  const problems = [];
  for (const file of files) {
    const picture = isPicture(file);
    try {
      if (picture && !can.images) throw new Error(`${nameOf(model())} cannot see pictures. Choose another model for that.`);
      if (picture ? pictures.length >= MAX_PICTURES : documents.length >= MAX_FILES) throw new Error(`Up to ${MAX_PICTURES} pictures and ${MAX_FILES} files fit in one message.`);
      if (picture) pictures.push(await shrink(file).catch(() => { throw new Error(`${file.name} could not be read as a picture. Use PNG, JPEG or WebP.`); }));
      else documents.push(await readDocument(file, can.images));
    } catch (e) {
      problems.push(e.message);
    }
  }
  reading -= 1;
  if (problems.length > 0) return say([...new Set(problems)].join(" "), true);
  say(moved ? "Files are read in Chat, so this is now a chat. Plan here, then build from it." : null, false, true);
}

/** The files of a drop. A folder has none to read: it can be added as a project. */
function dropped(data) {
  const entries = [...data.items].map((i) => (i.kind === "file" ? i.webkitGetAsEntry?.() : null));
  const files = [...data.files].filter((_, i) => !entries[i]?.isDirectory);
  if (files.length === 0) return say("That is a folder. Add it as a project to work with what is in it.", true);
  void attach(files);
}

// --- files the user names in words ---

/** Words that may name a file of this computer: a path, one of the usual folders, or a name with an ending. */
const NAMES_FILE = /~[\\/]|\b[a-z]:[\\/]|\/(?:home|users|mnt|media|volumes|tmp)\/|\b(?:downloads|desktop|documents|pictures)\b|\w\.(?:pdf|docx|pptx|xlsx|csv|txt|md|html?|json|xml|log|svg|png|jpe?g|webp|gif)\b/i;
const FIND_MS = 350;
let byName = { text: "", files: [], answered: false }; // what was found for the words in the box
let finding = null;

async function findNamed() {
  clearTimeout(finding);
  const text = input().value;
  if (REMOTE || mode !== "chat" || app.chat?.reminder || !NAMES_FILE.test(text)) {
    byName = { ...byName, text, files: [] };
    return;
  }
  if (byName.text === text) return;
  const files = await post("/api/files/find", { text }).catch(() => []);
  if (input().value !== text) return;
  const same = files.map((f) => f.id).join() === byName.files.map((f) => f.id).join();
  byName = { text, files, answered: same && byName.answered };
  sync();
}

/** Whether a file the words name waits for the user's yes or no. */
const waits = () => mode === "chat" && byName.text === input().value && !byName.answered && byName.files.length > 0;

/** Files that were found, shown where attached files are, as ones that are not there yet. */
const suggested = () => (waits() && $("asking").hidden ? byName.files.map((f) => el("span", { class: "chip maybe" },
  el("button", { type: "button", class: "take", title: `Attach it from ${f.folder}`, onclick: () => void takeNamed([f]) }, icon("plus"), el("span", { class: "path", text: f.name })),
  el("button", { type: "button", class: "icon-btn", "aria-label": `Do not attach ${f.name}`, onclick: () => {
    byName.files = byName.files.filter((x) => x !== f);
    sync();
  } }, icon("x")))) : []);

const sizeOf = (bytes) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

/** Words that mean more than one of the files found. */
const MEANS_ALL = /\b(?:files|documents|pdfs|both|all|compare|them|these)\b/i;

/** The model cannot open a file by itself, so the user is asked, once, before the words go without it. */
function askAboutFiles() {
  const { files, text } = byName;
  const several = files.length > 1;
  const taken = new Set(several && !MEANS_ALL.test(text) ? files.slice(0, 1) : files);
  const inside = (f) => [icon(!several ? "file" : taken.has(f) ? "check" : "plus"), el("span", { class: "path", text: f.name }), el("small", { text: `${f.folder} · ${sizeOf(f.size)}` })];
  const chips = files.map((f) => {
    if (!several) return el("span", { class: "chip" }, inside(f));
    const chip = el("button", { type: "button", class: "chip choice", "aria-pressed": String(taken.has(f)), onclick: () => {
      if (!taken.delete(f)) taken.add(f);
      chip.setAttribute("aria-pressed", String(taken.has(f)));
      chip.replaceChildren(...inside(f));
      yes.disabled = taken.size === 0;
    } }, inside(f));
    return chip;
  });
  const yes = button("Attach and send", () => takeNamed(files.filter((f) => taken.has(f)), send), { primary: true });
  const no = button(several ? "Send without them" : "Send without it", () => {
    byName.answered = true;
    closeQuestion();
    return send();
  }, { quiet: true });
  $("asking").replaceChildren(
    el("h3", { id: "asking-title", text: several ? "Which files should I attach?" : "Attach this file?" }),
    el("div", { class: "found" }, chips),
    el("div", { class: "row" }, no, yes),
  );
  $("asking").hidden = false;
  sync();
  yes.focus({ focusVisible: false });
}

function closeQuestion() {
  asks = null;
  if ($("asking").hidden) return;
  const inside = $("asking").contains(document.activeElement);
  $("asking").hidden = true;
  $("asking").replaceChildren();
  if (inside) input().focus();
}

async function takeNamed(files, then = null) {
  byName.answered = true;
  closeQuestion();
  const before = pictures.length + documents.length;
  try {
    await attach(await Promise.all(files.map(async (f) => new File([await post("/api/files/open", { id: f.id }, { bytes: true })], f.name))));
  } catch (e) {
    return say(e.message, true);
  }
  if (then && pictures.length + documents.length === before + files.length) await then();
}

function pickMcp(anchor = $("add"), { focus = true } = {}) {
  const servers = app.state.mcp ?? [];
  const items = servers.length > 0
    ? [
      { heading: "Tool servers (MCP)" },
      ...servers.map((s) => ({
        label: s.name,
        detail: `${s.on ? "On" : "Off"} · ${s.tools === "all" ? "Everything" : "Read only"}${s.url ? ` · ${s.url}` : ""}`,
        icon: "plug",
        action: () => {
          const rest = input().value.replace(/^\/mcp\s*/i, "").trim();
          loadDraft(rest ? `Use ${s.name}: ${rest}` : `Use ${s.name} to `);
          input().focus();
        },
      })),
      ...(!REMOTE ? [{ line: true }, { label: "Manage tool servers…", icon: "sliders", action: () => go("settings", "tools") }] : []),
    ]
    : [
      { heading: "Tool servers (MCP)" },
      ...(!REMOTE
        ? [{ label: "Connect Figma or another MCP server…", detail: "Open Settings → Skills and tools", icon: "plug", action: () => go("settings", "tools") }]
        : [{ label: "No tool servers configured", detail: "Add them on the computer running VB Harness", icon: "plug", action: () => {} }]),
    ];
  menu(anchor, items, { focus });
  document.querySelector(".menu")?.setAttribute("data-mcp", "1");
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
    { label: "Picture", detail: "PNG, JPEG or WebP", icon: "image", action: () => can.images ? choose("image/*") : say(`${nameOf(model())} cannot see pictures. Choose another model for that.`, true) },
    { label: "File", detail: "PDF, Word, Excel, slides or text", icon: "file", action: () => choose(DOCUMENTS) },
    mode === "chat" && app.state.skills?.length > 0 && { label: "Skill", detail: "Follow set instructions", icon: "list", action: pickSkill },
    { label: "Tool servers (/mcp)", detail: app.state.mcp?.length ? `${app.state.mcp.filter((s) => s.on).length} connected` : "Connect Figma or MCP tools", icon: "plug", action: () => pickMcp($("add")) },
    !REMOTE && app.state.configured && { line: true },
    !REMOTE && app.state.configured && { label: "Add a project…", icon: "folderPlus", action: () => addProject() },
    !REMOTE && p?.preview && { label: `Preview ${p.name}`, icon: "play", action: () => preview({ project: p.name }) },
  ]);
}

export function wireComposer() {
  for (const now of ["chat", "build", "agent"]) $(`mode-${now}`).addEventListener("click", () => {
    if (app.chat === null) remember("homeMode", now); // how the next new chat begins
    setMode(now);
  });
  $("send").addEventListener("click", () => send());
  $("stop").addEventListener("click", () => stop(true)); // at once: what was written stays
  for (const [id, open] of /** @type {[string, () => void][]} */ ([["add", add], ["project", pickProject], ["care", pickCare], ["model", pickModel]])) $(id).addEventListener("click", () => open());
  $("file").addEventListener("change", () => {
    void attach([...$("file").files]);
    $("file").value = "";
  });
  input().addEventListener("input", () => {
    remember(draftKey(), input().value);
    guess(about);
    say(null);
    clearTimeout(finding);
    finding = setTimeout(findNamed, FIND_MS);
    if (/^\/mcp$/i.test(input().value.trim()) && !document.querySelector(".menu")) pickMcp($("add"), { focus: false });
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
    // A copied table or text comes with a picture of itself: the words are what is meant.
    if (files.length === 0 || ev.clipboardData.getData("text/plain") !== "") return;
    ev.preventDefault();
    void attach(files);
  });
  $("asking").addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    closeQuestion();
    sync();
  });
  // Files may be let go anywhere on the page. A part with a use of its own for them takes them first.
  const box = $("composer");
  const over = (on) => box.classList.toggle("over", on);
  let leaving = null;
  document.addEventListener("dragover", (ev) => {
    if (ev.defaultPrevented || !ev.dataTransfer.types.includes("Files")) return over(false);
    ev.preventDefault();
    const usable = !box.hidden && box.offsetParent !== null;
    ev.dataTransfer.dropEffect = usable ? "copy" : "none";
    over(usable);
    // The browser says nothing when the files leave the window or the drag is given up: it only stops telling.
    clearTimeout(leaving);
    leaving = setTimeout(() => over(false), 400);
  });
  document.addEventListener("drop", (ev) => {
    over(false);
    if (ev.defaultPrevented || !ev.dataTransfer.types.includes("Files")) return;
    ev.preventDefault();
    if (!box.hidden && box.offsetParent !== null) dropped(ev.dataTransfer);
  });
}

