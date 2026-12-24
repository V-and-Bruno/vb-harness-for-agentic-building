// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, assistantNames, get, go, loadState, post, probed } from "./api.js";
import { buildCard } from "./build.js";
import { handOver, loadDraft, lookAtProject, nameOf, others, say } from "./composer.js";
import { $, alive, announce, button, copyButton, el, icon, problem, working } from "./dom.js";
import { takeLimits } from "./limits.js";
import { markdown } from "./markdown.js";
import { homeProgress } from "./progress.js";
import { addProject } from "./projects.js";
import { useButton, whatRuns } from "./settings.js";

// The conversation, and the first page of the app. What a model writes goes through markdown(), which only makes text.

/** Replies being written, by chat: one goes on while the user looks at another chat. */
const streams = new Map();
export const streamOf = (chat) => streams.get(chat?.id) ?? null;

const view = () => $("view");
const toEnd = () => { view().scrollTop = view().scrollHeight; };
// While the user is at the end, they stay there when a build card or a reply grows.
let atEnd = true;
const grows = new ResizeObserver(() => { if (atEnd) toEnd(); });
let was = 0;
$("view").addEventListener("scroll", () => {
  const { scrollTop } = view();
  atEnd = isAtEnd() || (atEnd && scrollTop >= was); // only going up leaves the end
  was = scrollTop;
}, { passive: true });
const isAtEnd = () => view().scrollHeight - view().scrollTop - view().clientHeight < 80;

/** The first page has the text box in the middle; a chat has it at the bottom. */
function place(atHome) {
  document.body.classList.toggle("at-home", atHome);
  $("composer").hidden = atHome && !app.state.configured;
  $("starters").hidden = !atHome || !app.state.configured;
}

export function drawChat() {
  place(false);
  const { messages } = app.chat;
  const col = el("div", { class: "col" });
  messages.forEach((m, i) => col.append(message(m, messages[i - 1], i === messages.length - 1)));
  const live = streams.get(app.chat.id);
  if (live) col.append(live.node);
  if (messages.length === 0) col.append(el("p", { class: "faint", text: "Nothing here yet. Write below." }));
  view().replaceChildren(col);
  grows.disconnect();
  grows.observe(col);
  grows.observe(view());
  atEnd = true;
  toEnd();
}

function message(m, before, isLast) {
  if (m.role === "build") return buildCard(m.runId, m.project, before?.content).node;
  if (m.role === "note") return el("p", { class: "remark", text: m.content });
  if (m.role === "user") {
    return el("div", { class: "msg user" }, m.content && said(m.content), m.images?.length > 0 && el("div", { class: "row" }, m.images.map((src, i) => el("img", { src, alt: `Picture ${i + 1}` }))),
      m.files?.length > 0 && el("div", { class: "row" }, m.files.map((f) => el("span", { class: "chip" }, icon("file"), f.name))), m.reads && el("p", { class: "note", text: `Could look at ${m.reads}` }));
  }
  return el("div", { class: "msg" }, m.thinking && thoughts(m.thinking, m.thinkingMs).node, m.read?.length > 0 && lookups(m.read).node, m.helpers?.length > 0 && helperRows(m.helpers).node, el("div", { class: "prose" }, markdown(m.content)),
    m.finish === "length" && el("p", { class: "note", text: "The answer was cut off: the model reached its limit." }), after(m.content, isLast));
}

// What the user wrote, as they wrote it; a long text is folded.
function said(text) {
  const words = el("div", { class: "words", text });
  if (text.length < 900 && text.split("\n").length < 14) return words;
  words.classList.add("long");
  const more = button("Show all", () => { more.textContent = words.classList.toggle("long") ? "Show all" : "Show less"; }, { quiet: true });
  return el("div", {}, words, more);
}

const after = (text, isLast) => text?.trim() ? el("div", { class: "row after" }, copyButton(text), isLast && button("Build this", () => go("build", text), { icon: "build", quiet: true, title: "Put this in the box, ready to build" })) : null;

function thoughts(text = "", ms = null) {
  const body = el("div", { text });
  const label = ms === null ? alive("Thinking") : el("span", { text: `Thought for ${Math.max(1, Math.round(ms / 1000))} s` });
  return { node: el("details", { class: "thoughts" }, el("summary", {}, icon("right"), label), body), add: (t) => body.append(t), done: (n) => { label.className = ""; label.textContent = n == null ? "Thoughts" : `Thought for ${Math.max(1, Math.round(n / 1000))} s`; } };
}

function lookups(steps = []) {
  const list = el("div");
  const label = el("span");
  let [n, project] = [0, true];
  const add = (s) => {
    const verb = { search: "Searched for", skill: "Followed the skill", mcp: "Used" }[s.tool] ?? "Looked at";
    list.append(el("div", { text: `${verb} ${s.target}${s.ok ? "" : s.tool === "mcp" ? " (it did not work)" : " (not found)"}` }));
    project &&= !["skill", "mcp"].includes(s.tool);
    label.textContent = `${project ? "Looked at your project" : "Looked things up"} (${n += 1})`;
  };
  steps.forEach(add);
  return { node: el("details", { class: "thoughts" }, el("summary", {}, icon("right"), label), list), add };
}

const calledOf = (profile) => app.state.assistants?.find((a) => a.profile === profile)?.label ?? profile;

/** The other models a reply asked: one row each, with the question and the answer inside. */
function helperRows(all = []) {
  const node = el("div", { class: "helpers" });
  const rows = [];
  const set = (h, i) => {
    const state = h.state ?? (h.ok ? "done" : "failed");
    const row = el("details", { class: "helper", "data-state": state }, el("summary", {}, icon("right"), state === "running" ? el("span", { class: "spin" }) : icon(state), el("strong", { text: calledOf(h.model) }),
      el("span", { class: "path grow", text: h.question.replace(/\s+/g, " ") }), h.ms > 0 && el("span", { class: "faint", text: `${Math.max(1, Math.round(h.ms / 1000))} s` })),
    el("div", {}, el("p", { class: "faint", text: h.question }), h.answer && el("div", { class: "prose" }, state === "failed" ? problem(h.answer) : markdown(h.answer))));
    row.open = rows[i]?.open ?? false;
    if (rows[i]) rows[i].replaceWith(row);
    else node.append(row);
    rows[i] = row;
  };
  all.forEach(set);
  return { node, set };
}

/** Show a reply as it is written. again() sends the message once more. */
export function streamReply(id, chat, again) {
  const wait = working("Thinking");
  const body = el("div", { class: "prose" });
  const node = el("div", { class: "msg" }, wait, body);
  const source = new EventSource(`/api/streams/${id}`);
  streams.set(chat.id, { id, node });
  view().querySelector(".col")?.append(node);
  let [text, timer, thought, looked, asked] = ["", null, null, null, null];
  const paint = () => {
    timer = null;
    const follow = isAtEnd();
    body.replaceChildren(markdown(text));
    if (follow) toEnd();
  };
  const on = (name, use) => source.addEventListener(name, (ev) => {
    const follow = isAtEnd();
    use(ev.data === undefined ? {} : JSON.parse(ev.data));
    if (follow && app.chat?.id === chat.id) toEnd();
  });
  const end = async () => {
    source.close();
    clearTimeout(timer);
    wait.remove();
    streams.delete(chat.id);
    if (app.chat?.id === chat.id) app.chat = await get(`/api/chats/${chat.id}`).catch(() => app.chat);
    go("chats");
    go("sync");
    void takeLimits();
  };
  on("text", (d) => {
    wait.remove();
    thought?.done();
    text += d.text;
    timer ??= setTimeout(paint, 60);
  });
  on("thinking", (d) => {
    if (thought === null) node.insertBefore((thought = thoughts()).node, body);
    wait.remove();
    thought.add(d.text);
  });
  on("read", (d) => {
    if (looked === null) node.insertBefore((looked = lookups()).node, body);
    looked.add(d);
  });
  on("helper", (d) => {
    wait.remove();
    if (asked === null) node.insertBefore((asked = helperRows()).node, body);
    asked.set(d, d.id);
  });
  on("notice", (d) => node.insertBefore(el("p", { class: "remark", text: d.text }), body));
  on("done", (d) => {
    thought?.done(d.thinkingMs);
    paint();
    node.append(...[after(text, true)].filter(Boolean));
    announce("The reply is finished.");
    void end();
  });
  on("error", (d) => {
    const why = d.error ?? "The connection was lost.";
    if (text) paint();
    node.append(problem(why), el("div", { class: "row" }, button("Try again", again, { primary: true }), others().slice(0, 3).map((m) => button(`Hand over to ${nameOf(m)}`, async () => {
      await handOver(m);
      await again();
    }, { icon: "people" })), !REMOTE && /connect|refused|unreachable|no model|not listed/i.test(why) && button("Open Models", () => go("settings", "models"))));
    void end();
  });
  toEnd();
}

/** The page without a chat: the question, and a few ways to begin. */
export function drawHome() {
  const { configured } = app.state;
  place(true);
  view().replaceChildren(configured ? ready() : REMOTE ? el("div", { class: "home" }, el("h2", { text: "Not set up yet" }), el("p", { text: "Set up a model on the computer first." })) : setup());
  $("starters").replaceChildren(...starters());
}

const TOOLS = { git: ["Git is missing", "It keeps every change on its own branch, so a build can always be undone.", "https://git-scm.com/downloads"], npm: ["Node.js is missing", "Most website projects need it to run their checks.", "https://nodejs.org/en/download"] };
/** What a build needs from this computer and does not find. */
const missing = () => REMOTE || !app.state.missing?.length ? null : el("div", { class: "stack found" }, app.state.missing.map((tool) => {
  const [title, why, url] = TOOLS[tool];
  return el("div", { class: "row item" }, icon("alert"), el("span", { class: "grow" }, el("strong", { text: title }), el("span", { class: "note", text: ` ${why} Start VB Harness again after installing it.` })), el("a", { class: "btn", href: url, target: "_blank", rel: "noopener noreferrer", text: "Get it" }));
}));

const ready = () => el("div", { class: "home" }, el("h2", { text: "What should we build?" }), homeProgress(), missing(), app.projects.length === 0 && el("p", { text: "Ask anything in Chat. To build, start with a project: a folder you have, or a new one." }));

function starters() {
  const card = (sign, text, action, title = null) => {
    const b = el("button", { type: "button", title, onclick: async () => {
      b.disabled = true;
      try {
        await action();
      } catch (e) {
        say(e.message, true);
      } finally {
        b.disabled = false;
      }
    } }, icon(sign), el("span", { text }));
    return b;
  };
  const demo = card("play", "Watch a demo build", runDemo, "It touches none of your files");
  if (REMOTE) return [demo];
  if (app.projects.length === 0) return [card("folder", "Open a folder", () => addProject()), card("plus", "Start a new project", () => addProject("create")), demo];
  const askAbout = (text) => () => {
    lookAtProject();
    loadDraft(text);
    $("input").focus();
  };
  return [card("eye", "Explain how my project works", askAbout("Look at my project and explain in plain words how it works.")), card("sparkles", "Suggest small improvements", askAbout("Look at my project and suggest three small improvements. Say why each one helps.")), demo];
}

/** After a model was chosen: back to the start page, now ready, and drawn again once it is known what the model can do. */
async function chosen() {
  go("home");
  await probed();
  await loadState();
  go("home");
}

let connected = false; // once per page, so a model that cannot be used is not tried again and again
function setup() {
  const found = el("div", { class: "stack found" }, working(`Looking for a model on this ${app.state.android ? "phone" : "computer"}`));
  void whatRuns().then(async ({ up, installed }) => {
    const all = up.flatMap((p) => p.models.map((model) => ({ kind: p.kind, baseUrl: p.baseUrl, model })));
    // With only one model there is nothing to choose. Another one can be picked in Settings at any time.
    if (all.length === 1 && !connected && found.isConnected) {
      connected = true;
      found.replaceChildren(working(`Found ${all[0].model}. Connecting it`));
      await post("/api/providers/use", { ...all[0], async: true });
      await loadState();
      say(`Connected to ${all[0].model}, the one model running on this device.`);
      return chosen();
    }
    found.replaceChildren(...(up.length > 0 ? up.flatMap((p) => p.models.slice(0, 4).map((model) => el("div", { class: "row item" }, icon("chip"), el("span", { class: "path grow" }, el("strong", { text: model }), el("span", { class: "faint", text: ` ${p.label}` })),
      useButton({ kind: p.kind, baseUrl: p.baseUrl, model }, chosen)))) : [el("p", { text: app.state.android ? "No model is running on this phone. In Termux, press Ctrl+C, then type: vbh model" : installed ? `${installed.label} is installed, but no model is running in it. Open Models to start one.` : "No model program was found. Install LM Studio or Ollama and start a model in it, or use a plan you already have." })]),
    el("div", { class: "row" }, button(up.length > 0 ? "Other models" : "Open Models", () => go("settings", "models"), { primary: up.length === 0 }), button(`Use ${assistantNames()}`, () => go("settings", "assistants"), { icon: "people" }), button("Look again", () => drawHome(), { quiet: true }), el("span", { class: "grow" }), button("Watch a demo", runDemo, { icon: "play", quiet: true, title: "Needs no model and touches none of your files" })));
  }).catch((e) => found.replaceChildren(problem(e.message)));
  return el("div", { class: "home" }, el("img", { class: "logo", src: "/logo.svg", alt: "" }), el("h2", { text: "Welcome to VB Harness" }), el("p", { text: `A model on your own ${app.state.android ? "phone" : "computer"} writes the code, and every piece is checked before you see it. First, choose the model.` }), missing(), found);
}

export async function runDemo() {
  const chat = await post("/api/chats");
  try {
    await post("/api/demo", { chat: chat.id });
  } catch (e) {
    await post(`/api/chats/${chat.id}/delete`);
    throw e;
  }
  await go("chat", chat.id);
}
