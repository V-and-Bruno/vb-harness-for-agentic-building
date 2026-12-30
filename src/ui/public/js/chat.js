// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { runTool, stopTool } from "./addon-tools.js";
import { runNow, when } from "./reminders.js";
import { REMOTE, app, assistantNames, get, go, loadState, post, probed } from "./api.js";
import { buildCard, inPlainWords } from "./build.js";
import { askCommand, guessNext, handOver, loadDraft, lookAtProject, nameOf, others, say } from "./composer.js";
import { $, alive, announce, button, copy, copyButton, el, icon, menu, problem, sentence, working } from "./dom.js";
import { changesCard } from "./changes.js";
import { takeLimits } from "./limits.js";
import { actionOf, mascot } from "./mascot.js";
import { codeBlock, markdown } from "./markdown.js";
import { applyToDesign, applyToDiagram } from "./panel.js";
import { homeNote, homeProgress, loadProgress } from "./progress.js";
import { makeWebsite } from "./projects.js";
import { reuseMark } from "./reuse.js";
import { homeTasks } from "./taskmaster.js";
import { whatRuns } from "./settings.js";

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
  $("perch").classList.toggle("away", !atEnd); // it never stands in front of what is read again
  was = scrollTop;
}, { passive: true });
const isAtEnd = () => view().scrollHeight - view().scrollTop - view().clientHeight < 80;

/** The mascot of the reply that is written in this chat sits on the text box: one place, whatever the text does. */
function perch() {
  const live = streamOf(app.chat);
  $("perch").replaceChildren(...(live?.buddy ? [live.buddy] : []));
  $("perch").classList.remove("away");
}

/** The first page has the text box in the middle; a chat has it at the bottom. */
function place(atHome) {
  document.body.classList.toggle("at-home", atHome);
  $("composer").hidden = atHome && !app.state.configured;
  $("starters").hidden = !atHome || !app.state.configured;
  perch();
}

export function drawChat(focusIndex = null) {
  place(false);
  const { messages } = app.chat;
  const col = el("div", { class: "col" });
  messages.forEach((m, i) => col.append(message(m, messages[i - 1], i === messages.length - 1, i)));
  const live = streams.get(app.chat.id);
  if (live) col.append(live.node);
  if (app.chat.writing && !live) col.append(el("div", { class: "msg" }, working("Reading your page and writing")));
  if (messages.length === 0) col.append(el("p", { class: "faint", text: "Nothing here yet. Write below." }));
  view().replaceChildren(col);
  grows.disconnect();
  grows.observe(col);
  grows.observe(view());
  if (focusIndex !== null) {
    const target = col.querySelector(`[data-msg-index="${focusIndex}"]`);
    if (target) {
      atEnd = false;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.add("msg-flash");
      setTimeout(() => target.classList.remove("msg-flash"), 1600);
      return;
    }
  }
  atEnd = true;
  toEnd();
}

function message(m, before, isLast, index) {
  if (m.role === "build") return buildCard(m.runId, m.project, before?.content).node;
  if (m.reminder) return el("p", { class: "remark", title: m.content }, icon("bell"), ` ${when(m.reminder.slot)}${m.reminder.missed ? ", missed while the app was closed" : ""}`);
  if (m.role === "note") return el("div", { class: "remark" }, el("p", { text: m.content }), app.chat.reminder && isLast && m.content.startsWith("This was not written") && button("Try again", () => runNow(app.chat.reminder)));
  const read = m.read?.filter((s) => !s.tool.startsWith("page")) ?? [];
  if (m.role === "user") {
    const queryUrl = () => `${location.origin}${location.pathname}#chat=${encodeURIComponent(app.chat.id)}&m=${index}`;
    const actions = m.content && el("div", { class: "row user-actions" },
      copyButton(m.content),
      button("Copy link", (btn) => {
        void copy(queryUrl(), btn);
        if (location.hash !== "#desktop") history.replaceState(null, "", `#chat=${encodeURIComponent(app.chat.id)}&m=${index}`);
      }, { icon: "link", quiet: true, title: "Copy a link to this message" }),
    );
    return el("div", { class: "msg-wrap user-wrap", "data-msg-index": String(index) },
      el("div", { class: "msg user" }, m.content && said(m.content), m.images?.length > 0 && el("div", { class: "row" }, m.images.map((src, i) => el("img", { src, alt: `Picture ${i + 1}` }))),
        m.files?.length > 0 && el("div", { class: "attached" }, m.files.map((f) => el("span", { class: "chip" }, icon(["csv", "xlsx"].includes(f.kind) ? "sheet" : "file"), el("span", { class: "path", text: f.name })))), m.reads && el("p", { class: "note", text: `Could look at ${m.reads}` })),
      actions);
  }
  const missed = missedHelper(before?.role === "user" ? before.content : null, m.helpers);
  return el("div", { class: "msg", "data-msg-index": String(index) }, m.thinking && thoughts(m.thinking, m.thinkingMs).node, read.length > 0 && lookups(read).node, m.helpers?.length > 0 && helperRows(m.helpers).node, el("div", { class: "prose" }, markdown(m.content)),
    m.finish === "length" && el("p", { class: "note", text: "The answer was cut off: the model reached its limit." }),
    missed && el("p", { class: "note", text: `Note: ${missed} was not asked for this reply.` }),
    unproven(m.unfound), m.changes && !REMOTE && changesCard(m.changes), pageRows(m.read), after(m.content, isLast, m.usage, m.buildable));
}

/** What Agent said that is in no file it read, as it stands there. */
const unproven = (all = []) => all.length > 0 && el("p", { class: "remark unproven", text: `Please check: ${all.join(", ")} ${all.length === 1 ? "is" : "are"} in no file` });

/** What a reply did with the Taskmaster page. */
function pageRows(steps = []) {
  const row = (tool, sign, text) => {
    const n = steps.filter((s) => s.tool === tool && s.ok).length;
    return n > 0 && el("div", { class: "row wants" }, icon(sign), el("span", { class: "grow", text: `${text} (${n})` }), button("Look at it", () => go("taskmaster")));
  };
  const failed = steps.some((s) => s.tool === "page" && !s.ok) && !steps.some((s) => s.tool.startsWith("page") && s.tool !== "page-read" && s.ok);
  return [failed && el("p", { class: "remark", text: "Your Taskmaster page was not changed: the request did not fit it." }), row("page", "question", "Asks to change your page"), row("page-changed", "done", "Changed your Taskmaster page")].filter(Boolean);
}

// What the user wrote, as they wrote it; a long text is folded.
function said(text) {
  const words = el("div", { class: "words", text });
  if (text.length < 900 && text.split("\n").length < 14) return words;
  words.classList.add("long");
  const more = button("Show all", () => { more.textContent = words.classList.toggle("long") ? "Show all" : "Show less"; }, { quiet: true });
  return el("div", {}, words, more);
}

const DESIGN_FENCE = /^(`{3,}|~{3,})\s*(design|design-directions?|theme|json)\s*\n([\s\S]*?)\n\1/gim;

/** Extract up to 3 design direction objects from fenced design/theme/json blocks in a model reply. */
function extractDesignDirections(text) {
  if (typeof text !== "string" || !text.includes("```") && !text.includes("~~~")) return [];
  const found = [];
  const looksLikeDirection = (item) => item && typeof item === "object" && !Array.isArray(item) &&
    (typeof item.accent === "string" || typeof item.palette === "string" || typeof item.look === "string" || typeof item.bg === "string");
  for (const m of text.matchAll(DESIGN_FENCE)) {
    const lang = (m[2] || "").toLowerCase();
    const body = (m[3] || "").trim();
    if (!body.startsWith("{") && !body.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(body);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.directions)
          ? parsed.directions
          : looksLikeDirection(parsed) ? [parsed] : [];
      if (lang === "json" && !Array.isArray(parsed?.directions) && !list.every((d) => looksLikeDirection(d) && (typeof d.label === "string" || typeof d.name === "string"))) {
        continue;
      }
      for (const item of list) {
        if (!looksLikeDirection(item)) continue;
        const accent = typeof item.accent === "string" && /^#[0-9a-f]{6}$/i.test(item.accent.trim()) ? item.accent.trim() : "#2563eb";
        found.push({
          ...item,
          label: typeof item.label === "string" ? item.label : (typeof item.name === "string" ? item.name : `Direction ${found.length + 1}`),
          notes: typeof item.notes === "string" ? item.notes : (typeof item.description === "string" ? item.description : "Proposed in Chat"),
          accent,
        });
        if (found.length >= 3) return found;
      }
    } catch { /* ignore non-JSON blocks */ }
  }
  return found;
}

/** If the user explicitly wrote "ask <Assistant>" and no helper row matches it, return that assistant's label. */
function missedHelper(prompt, helpers = []) {
  if (!prompt) return null;
  for (const a of app.state.assistants ?? []) {
    const escaped = a.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`\\bask\\s+${escaped}\\b`, "i").test(prompt)) continue;
    const hit = (helpers ?? []).some((h) => h.model === a.profile || calledOf(h.model).toLowerCase() === a.label.toLowerCase());
    if (!hit) return a.label;
  }
  return null;
}

/** Turn a chatty reply into a clean, direct build request (no intro filler, closing question, or raw ** marks). */
function buildRequestFrom(text) {
  const paras = String(text ?? "").replace(/\r\n/g, "\n").trim().split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const LEAD = /^(?:sure|of course|certainly|great|happy to|here(?:'s| is| are)|absolutely|good idea)\b/i;
  const TAIL = /^(?:would you like|want me to|let me know|feel free|if you(?:'d| would) like|shall i|do you want)\b/i;
  if (paras.length > 1 && LEAD.test(paras[0]) && paras[0].length < 180) paras.shift();
  while (paras.length > 1 && (TAIL.test(paras.at(-1)) || (paras.at(-1).endsWith("?") && paras.at(-1).length < 180))) paras.pop();
  return paras.join("\n\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BUILDABLE_TAG = /\n?\[buildable\]\s*$/i;
const cleanReply = (text) => String(text ?? "").replace(BUILDABLE_TAG, "").trimEnd();

/** Extract the latest fenced ```design-canvas JSON block from a reply, if present and valid. */
function extractDesignCanvas(text) {
  let found = null;
  const re = /```design-canvas\s*\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(String(text ?? ""))) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) found = parsed;
    } catch { /* ignore invalid JSON */ }
  }
  return found;
}

/** Extract the latest fenced ```mermaid block from a reply, if present. */
function extractMermaidBlock(text) {
  let found = null;
  const re = /```mermaid\s*\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(String(text ?? ""))) !== null) {
    const code = m[1].trim();
    if (code) found = code;
  }
  return found;
}

const after = (text, isLast, use, buildable) => {
  const shown = cleanReply(text);
  if (!shown.trim()) return null;
  const canvas = !REMOTE && !app.chat?.reminder ? extractDesignCanvas(shown) : null;
  const mermaidCode = !REMOTE && !app.chat?.reminder ? extractMermaidBlock(shown) : null;
  const directions = !REMOTE && !app.chat?.reminder && !canvas ? extractDesignDirections(shown) : [];
  return el("div", { class: "row after" },
    copyButton(shown),
    canvas && button("Show on Design canvas", () => void applyToDesign(canvas), { icon: "palette", quiet: true, title: "Apply this look to the live Design canvas" }),
    mermaidCode && button("Open in Diagram", () => void applyToDiagram({ title: "Diagram", code: mermaidCode }), { icon: "branch", quiet: true, title: "Render this Mermaid diagram live in Diagram Mode" }),
    directions.length > 0 && button("Open in Design Playground", async () => {
      const proj = app.projects[0]?.name;
      const chatId = app.chat?.id ?? null;
      let sanitized = null;
      if (chatId || proj) {
        const saved = await post("/api/design/directions", {
          ...(proj ? { project: proj } : {}),
          ...(chatId ? { chat: chatId } : {}),
          directions,
        }).catch(() => null);
        if (Array.isArray(saved?.directions) && saved.directions.length > 0) sanitized = saved.directions;
      }
      await go("design", { view: (sanitized ?? directions).length > 1 ? "compare" : "canvas", ...(sanitized ? { directions: sanitized } : {}), chatId });
    }, { icon: "palette", quiet: true, title: "Compare these design directions live in the Design Playground" }),
    isLast && !app.chat?.reminder && buildable !== false && button("Build this", () => go("build", buildRequestFrom(shown)), { icon: "build", quiet: true, title: "Put a clean build request in the box" }),
    reuseMark(use),
  );
};

function thoughts(text = "", ms = null) {
  const body = el("div", { text });
  const label = ms === null ? alive("Thinking") : el("span", { text: `Thought for ${Math.max(1, Math.round(ms / 1000))} s` });
  return { node: el("details", { class: "thoughts" }, el("summary", {}, icon("right"), label), body), add: (t) => body.append(t), done: (n) => { label.className = ""; label.textContent = n == null ? "Thoughts" : `Thought for ${Math.max(1, Math.round(n / 1000))} s`; } };
}

function lookups(steps = []) {
  const list = el("div");
  const label = el("span");
  let [n, project, files] = [0, true, false];
  const add = (s) => {
    const verb = { addon: "Used", list_files: "Looked into", find_files: "Searched for", read_files: "Read", locate_files: "Looked for", open_files: "Opened", run_command: "Ran", run_own_command: "Ran", move_files: "Would move", bin_files: "Would put in the bin", make_files: "Would make", change_files: "Would change", leave_files: "Took off the list", files: "Tried", search: "Searched for", skill: "Followed the skill", mcp: "Used", figma: "Read the Figma design:", read_design: "Checked Design mode for", read_session_designs: "Read saved designs:", update_design: "Updated Design canvas:", diagram_manual: "Checked Diagram catalog:", update_diagram: "Updated Diagram:" }[s.tool] ?? "Looked at";
    list.append(el("div", { text: `${verb} ${s.target}${s.ok ? "" : ["mcp", "figma", "addon"].includes(s.tool) ? " (it did not work)" : /^(?:move|bin|make|change|leave)_files$/.test(s.tool) ? " (it may not)" : s.tool === "open_files" ? " (you did not open it)" : " (not found)"}` }));
    files ||= /_files$|^run_\w*command$/.test(s.tool);
    project &&= !["skill", "mcp", "figma", "addon"].includes(s.tool);
    label.textContent = `${files ? "Looked at your files" : project ? "Looked at your project" : "Looked things up"} (${n += 1})`;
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
  const buddy = mascot("think");
  const wait = el("div", { class: "working with-mascot" }, working("Thinking"));
  /** The mascot sits on the text box until the end; the words go once something else says what happens. */
  const does = (action) => { buddy.act(action); wait.querySelector(".working")?.remove(); };
  const body = el("div", { class: "prose" });
  const node = el("div", { class: "msg" }, body, wait);
  const source = new EventSource(`/api/streams/${id}`);
  let text = "";
  let timer = null;
  let thought = null;
  let looked = null;
  let asked = null;
  let ended = false;
  const paint = () => {
    timer = null;
    const follow = isAtEnd();
    body.replaceChildren(markdown(cleanReply(text)));
    if (follow) toEnd();
  };
  const on = (name, use) => source.addEventListener(name, (ev) => {
    if (ended) return;
    let payload = {};
    if (ev.data !== undefined) {
      try { payload = JSON.parse(ev.data); } catch { return; }
    }
    const follow = isAtEnd();
    use(payload);
    if (follow && app.chat?.id === chat.id) toEnd();
  });
  const end = async () => {
    if (ended) return;
    ended = true;
    source.close();
    clearTimeout(timer);
    wait.remove();
    buddy.node.remove();
    if (streams.get(chat.id)?.id === id) streams.delete(chat.id);
    askCommand(chat.id, null);
    runs.forEach(stopTool);
    if (app.chat?.id === chat.id) app.chat = await get(`/api/chats/${chat.id}`).catch(() => app.chat);
    go("chats");
    go("sync");
    void takeLimits();
    void loadProgress({ celebrate: true });
  };
  const cancel = () => {
    if (ended) return;
    if (text) paint();
    thought?.done();
    node.append(el("p", { class: "remark", text: "Stopped." }));
    void end();
  };
  streams.set(chat.id, { id, node, cancel, buddy: buddy.node });
  perch();
  view().querySelector(".col")?.append(node);
  on("text", (d) => {
    does("write");
    thought?.done();
    text += d.text;
    timer ??= setTimeout(paint, 60);
  });
  on("thinking", (d) => {
    if (thought === null) node.insertBefore((thought = thoughts()).node, body);
    does("think");
    thought.add(d.text);
  });
  const steps = [];
  on("read", (d) => {
    steps.push(d);
    buddy.act(actionOf(null, d.tool));
    if (d.tool.startsWith("page")) return;
    if (looked === null) node.insertBefore((looked = lookups()).node, body);
    looked.add(d);
  });
  on("command", (d) => {
    does(d.waits ? "ask" : "test");
    if (d.waits) return askCommand(chat.id, d);
    node.insertBefore(el("details", { class: "thoughts" }, el("summary", {}, icon("right"), `Runs a command it wrote: ${d.description}`), el("div", {}, el("p", { text: d.action }), codeBlock(d.writtenFor, d.command))), body);
  });
  on("commandOver", () => askCommand(chat.id, null));
  const runs = new Set();
  on("tool", (d) => {
    does("search");
    runs.add(d.run);
    runTool(d);
  });
  on("toolOver", (d) => {
    runs.delete(d.run);
    stopTool(d.run);
  });
  on("helper", (d) => {
    does("think");
    if (asked === null) node.insertBefore((asked = helperRows()).node, body);
    asked.set(d, d.id);
  });
  let paintedCanvas = false;
  let paintedDiagram = false;
  on("design", (d) => {
    paintedCanvas = true;
    if (!REMOTE) void applyToDesign(d);
  });
  on("diagram", (d) => {
    paintedDiagram = true;
    if (!REMOTE) void applyToDiagram(d);
  });
  on("notice", (d) => node.insertBefore(el("p", { class: "remark" }, d.text, " ", d.text.includes("Settings → Models") && !REMOTE && button("Open Settings", () => go("settings", "models"))), body));
  on("done", (d) => {
    thought?.done(d.thinkingMs);
    paint();
    if (!REMOTE && !paintedCanvas && !app.chat?.reminder) {
      const canvas = extractDesignCanvas(text);
      if (canvas) void applyToDesign(canvas);
    }
    if (!REMOTE && !paintedDiagram && !app.chat?.reminder) {
      const code = extractMermaidBlock(text);
      if (code) void applyToDiagram({ title: "Diagram", code });
    }
    const buildable = d.finish === "stopped" ? false : d.buildable;
    node.append(...[unproven(d.unfound), d.changes && changesCard(d.changes, true)].filter(Boolean), ...pageRows(steps), ...[after(text, true, d.usage, buildable)].filter(Boolean));
    announce("The reply is finished.");
    void end().then(guessNext);
  });
  on("error", (d) => {
    const why = d.error ?? "The connection was lost.";
    if (text) paint();
    const plain = inPlainWords(why);
    node.append(problem(plain ?? sentence(why)), ...(plain === null ? [] : [el("p", { class: "note", text: why })]), el("div", { class: "row" }, button("Try again", again, { primary: true }), others().slice(0, 3).map((m) => button(`Hand over to ${nameOf(m)}`, async () => {
      await handOver(m);
      await again();
    }, { icon: "people" })), !REMOTE && /connect|refused|unreachable|ECONN|no model|not listed/i.test(why) && button("Open Models", () => go("settings", "models"))));
    void end();
  });
  toEnd();
}

/** The page without a chat: the question, and a few ways to begin. */
export function drawHome() {
  const { configured } = app.state;
  place(true);
  view().replaceChildren(configured ? ready() : REMOTE ? el("div", { class: "home" }, el("h2", { text: "Not set up yet" }), el("p", { text: "Set up a model on the computer first." })) : setup());
  $("starters").toggleAttribute("data-quiet", app.state.chats.length > 0); // who has chats knows the way
  $("starters").replaceChildren(...starters());
}

const ready = () => el("div", { class: "home" }, el("h2", { text: "What should we build?" }), homeNote(), el("div", { class: "hub" }, homeTasks(), homeProgress()));

function starters() {
  const card = (sign, text, action, title = null, best = false) => {
    const b = el("button", { type: "button", class: best ? "best" : null, title, onclick: async () => {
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
  const site = !REMOTE && !app.state.missing?.includes("npm") && card("globe", "Make a website", () => makeWebsite(), "With VB Scoot, Astro, Next.js, Vite or plain HTML.", true);
  if (REMOTE || app.projects.length === 0) return [site, !REMOTE && app.state.chats.length === 0 && card("chat", "Bring my old chats", () => go("settings", "import"), "From other apps on this computer or an export file"), card("play", "Watch a demo build", runDemo, "It touches none of your files")].filter(Boolean);
  const askAbout = (text) => () => {
    lookAtProject();
    loadDraft(text);
    $("input").focus();
  };
  return [site, card("eye", "Explain how my project works", askAbout("Look at my project and explain in plain words how it works.")), card("sparkles", "Suggest small improvements", askAbout("Look at my project and suggest three small improvements. Say why each one helps."))].filter(Boolean);
}

/** After a model was chosen: back to the start page, now ready, and drawn again once it is known what the model can do. */
async function chosen() {
  go("home");
  await probed();
  await loadState();
  go("home");
}

let connected = false; // once per page, so a model that cannot be used is not tried again and again

/**
 * The first page. It shows one thing to do, and that button does every step; the rest waits behind "Other choices". It
 * keeps looking, so a model that is started while the page is open is used without a click.
 */
function setup() {
  const device = app.state.android ? "phone" : "computer";
  const box = el("div", { class: "first" }, working(`Looking for a model on this ${device}`));
  const use = async (m) => {
    connected = true;
    box.replaceChildren(working(`Connecting ${m.model}`));
    try {
      await post("/api/providers/use", { ...m, async: true });
      await loadState();
      go("model");
      await chosen();
    } catch (e) {
      box.replaceChildren(problem(e.message), button("Try again", () => drawHome(), { primary: true }));
    }
  };
  let lastSetup = null;
  const look = async () => {
    const { up, installed } = await whatRuns();
    const all = up.flatMap((p) => p.models.map((model) => ({ kind: p.kind, baseUrl: p.baseUrl, model })));
    if (!box.isConnected || box.querySelector("button:disabled")) return; // left, or busy with a click
    if (all.length === 1 && !connected) return use(all[0]);
    const now = JSON.stringify([all, installed?.kind]);
    if (now === lastSetup) return;
    lastSetup = now;
    const signedInAssistant = all.length > 0 || app.state.android ? null : (await get("/api/assistants")).find((a) => a.installed && a.signedIn === true);
    const main = firstStep(all, installed, signedInAssistant, use);
    const more = button("Other choices", () => menu(more, [
      ...all.slice(1, 7).map((m) => ({ label: `Use ${m.model}`, icon: "chip", action: () => use(m) })),
      { label: `Use ${assistantNames()}`, icon: "people", action: () => go("settings", "assistants") },
      { label: "All models", icon: "sliders", action: () => go("settings", "models") },
      { label: "Watch a demo", detail: "Needs no model and touches none of your files", icon: "play", action: runDemo },
    ]), { quiet: true });
    box.replaceChildren(...main, more);
  };
  void (async () => {
    do {
      await look().catch((e) => { if (lastSetup === null) box.replaceChildren(problem(e.message)); });
      await new Promise((r) => setTimeout(r, 4000));
    } while (box.isConnected && !app.state.configured);
  })();
  return el("div", { class: "home" }, el("img", { class: "logo", src: "/logo.svg", alt: "" }), el("h2", { text: "Welcome to VB Harness" }), el("p", { text: "Say what you want. Your own model builds it, and every piece is checked." }), box);
}

/** The one next step, from what is on this computer: a button and one line about it. */
function firstStep(all, installed, assistant, use) {
  const line = (text) => el("p", { class: "note", text });
  if (all.length > 0) return [button("Start", () => use(all[0]), { primary: true }), line(`With ${all[0].model}, on this ${app.state.android ? "phone" : "computer"}`)];
  if (app.state.android) return [el("p", { text: "Start your model: in Termux, press Ctrl+C and type" }), el("div", { class: "row" }, el("code", { text: "vbh model" }), copyButton("vbh model")), line("Then type vbh to come back here.")];
  if (installed?.kind === "lmstudio") return [button("Start my model", (b) => startLmStudio(b, use), { primary: true }), line(`${installed.label} is installed. This starts it.`)];
  if (assistant) return [button(`Start with ${assistant.label}`, async () => {
    await post("/api/assistants/connect", { id: assistant.id });
    await loadState();
    await chosen();
  }, { primary: true }), line("Uses the plan you already have. What you write is sent to that company.")];
  if (installed) return [button("Get a model", () => go("settings", "models"), { primary: true }), line(`${installed.label} is installed and needs a model.`)];
  return [el("a", { class: "btn primary", href: "https://lmstudio.ai/", target: "_blank", rel: "noopener noreferrer", text: "Get LM Studio" }), line("Free. Install it and start a model in it. This page then goes on by itself.")];
}

/** Everything between "installed" and "running": the server, the model, and the connection. */
async function startLmStudio(anchor, use) {
  const act = async (action, model) => {
    const r = await post("/api/providers/action", { kind: "lmstudio", action, model });
    if (!r.ok) throw new Error(r.output || "That did not work.");
    return r;
  };
  const { all } = await whatRuns();
  if (!all.find((p) => p.kind === "lmstudio")?.up) await act("server_start");
  const { models } = await act("ls");
  if (models.length === 0) throw new Error("LM Studio has no model yet. Download one in it, then click again.");
  const load = async (model) => {
    anchor.replaceChildren(working("Starting your model. This can take a minute"));
    await act("load", model);
    const p = (await whatRuns()).up.find((o) => o.kind === "lmstudio");
    if (!p) throw new Error("The model did not start. Look in LM Studio for the reason.");
    await use({ kind: p.kind, baseUrl: p.baseUrl, model: p.models.find((m) => m === model) ?? p.models[0] });
  };
  if (models.length === 1) {
    try {
      return await load(models[0]);
    } finally {
      anchor.replaceChildren("Start my model");
    }
  }
  menu(anchor, [{ heading: "Which one?" }, ...models.slice(0, 12).map((m) => ({ label: m, icon: "chip", action: () => load(m).catch((e) => anchor.replaceWith(problem(e.message))) }))]);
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
