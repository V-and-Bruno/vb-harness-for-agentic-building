// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, post } from "./api.js";
import { drawChat, streamOf } from "./chat.js";
import { nameOf } from "./composer.js";
import { button, comeForward, confirmed, dialog, dropdown, el, icon, menu, problem, redraw } from "./dom.js";

// Reminders: at their time a model reads the Taskmaster page and writes in the reminder's own chat. The harness decides
// when; this shows them, and tells the user.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const PLACES = { online: "Online model", network: "On another computer" };
let all = [];
let list = null; // where they are drawn, while the Taskmaster page is open
let shownKey = "";
let changed = () => {};

export const unread = () => all.filter((r) => r.unread).length;
/** The reminder that comes next, or null. */
export const nextReminder = () => all.filter((r) => !r.paused && r.next).sort((a, b) => (a.next < b.next ? -1 : 1))[0] ?? null;
/** Call this when the number of unread reminders may be another one. */
export const onReminders = (then) => { changed = then; };

const today = (days = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** "Today 09:00", "Tomorrow 09:00", "Fri 16:00", "Fri 9 Jan, 16:00" */
export function when(slot) {
  if (!slot) return "Not scheduled";
  const [day, time] = slot.split("T");
  if (day === today()) return `Today ${time}`;
  if (day === today(1)) return `Tomorrow ${time}`;
  if (day === today(-1)) return `Yesterday ${time}`;
  const date = new Date(`${day}T12:00:00`);
  return day > today() && day < today(7) ? `${DAYS[date.getDay()]} ${time}` : `${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

export async function loadReminders() {
  if (REMOTE) return;
  const now = await get("/api/reminders").catch(() => null);
  if (now === null) return;
  all = now;
  for (const r of all.filter((x) => x.unread)) await tell(r);
  await followChat();
  changed();
  draw();
}

/** The open chat shows what is written into it. */
async function followChat() {
  const r = app.chat?.reminder && all.find((x) => x.chat === app.chat.id);
  if (!r) return void (shownKey = "");
  const key = JSON.stringify([r.chat, r.writing, r.last]);
  if (key === shownKey || streamOf(app.chat)) return;
  const chat = await get(`/api/chats/${r.chat}`).catch(() => null);
  if (chat === null || app.chat?.id !== chat.id || streamOf(chat)) return;
  shownKey = key;
  app.chat = { ...chat, writing: r.writing };
  drawChat();
  go("chats");
}

async function tell(r) {
  if (app.chat?.id === r.chat && !document.hidden && document.hasFocus()) {
    await post(`/api/reminders/${r.id}/seen`);
    r.unread = false;
  } else if ("Notification" in window && Notification.permission === "granted" && (await post(`/api/reminders/${r.id}/tell`)).show) {
    // Nothing of the page or the answer: a notification can show on a locked screen.
    new Notification(r.title, { body: r.last?.missed ? "You missed this one. Click to read it." : "Your reminder is here. Click to read it.", tag: r.id }).addEventListener("click", () => {
      comeForward();
      void open(r.id);
    });
  }
}

/** Open a reminder's chat: from now on it is read. */
async function open(id) {
  const r = all.find((x) => x.id === id);
  if (!r?.chat) return;
  if (r.unread) await post(`/api/reminders/${id}/seen`).catch(() => {});
  await go("chat", r.chat);
  await loadReminders();
}

export async function runNow(id) {
  try {
    const { chat } = await post(`/api/reminders/${id}/run`);
    await go("chat", chat);
    await loadReminders();
  } catch (e) {
    dialog("That did not work", el("p", { text: e.message }));
  }
}

export function reminderList() {
  list = el("div", { class: "reminders" });
  draw();
  void loadReminders();
  return list;
}

function draw() {
  if (list) redraw(list, [all, today()], () => all.map(row));
}

function row(r) {
  const state = r.writing ? [el("span", { class: "spin" }), "Writing"] : r.unread ? [r.last?.missed ? "Missed, read it now" : "New message"] : [r.paused ? "Paused" : when(r.next)];
  const more = el("button", { type: "button", class: "icon-btn", "aria-label": `More for ${r.title}`, onclick: () => menu(more, [
    { label: "Run now", icon: "play", action: () => runNow(r.id) }, { label: "Edit", icon: "edit", action: () => editReminder(r) },
    { label: r.paused ? "Resume" : "Pause", icon: r.paused ? "again" : "pause", action: () => act(r, r.paused ? "resume" : "pause") }, { line: true }, { label: "Delete", icon: "trash", danger: true, action: () => remove(r) }], { right: true }) }, icon("more"));
  return el("div", { class: "reminder", "data-new": r.unread, "data-off": r.paused },
    el("button", { type: "button", class: "open", title: r.chat ? "Open its chat" : "Edit", onclick: () => r.chat ? open(r.id) : editReminder(r) },
      icon("bell"), el("strong", { class: "path", text: r.title }), PLACES[r.place] && el("span", { class: "tag online", title: `${nameOf(r.model)} gets your page`, text: PLACES[r.place] }), r.place === null && el("span", { class: "problem", text: "Choose a model" }), el("span", { class: "grow" }), el("span", { class: "when" }, state)), more);
}

async function act(r, action) {
  try {
    await post(`/api/reminders/${r.id}/${action}`);
  } catch (e) {
    dialog("That did not work", el("p", { text: e.message }));
  }
  await loadReminders();
}

async function remove(r) {
  if (await confirmed(`Delete “${r.title}”?`, "It will not come again. Its chat stays.", "Delete", true)) await act(r, "delete");
}

const sameModel = (a, b) => a?.profile === b?.profile && a?.model === b?.model;

/** Say where the page would go, and ask. @returns whether the user agreed, or there is nothing to agree to */
export const agrees = (m) => m.place === "here" || confirmed(`Send your page to ${nameOf(m)}?`, `${where(m)} Your whole Taskmaster page and this chat are sent to it, each time.`, "Use it");
const where = (m) => m.place === "online" ? `${nameOf(m)} is an online model: it does not run on this computer.` : `${nameOf(m)} runs on another computer in your network.`;

/** VBH-themed time picker (replaces native browser time popup). Returns { node, value() -> "HH:MM" }. */
function timePicker(initial = "09:00") {
  const [rawH, rawM] = String(initial ?? "09:00").split(":").map((n) => Number.parseInt(n, 10));
  let h24 = Number.isFinite(rawH) && rawH >= 0 && rawH <= 23 ? rawH : 9;
  let min = Number.isFinite(rawM) && rawM >= 0 && rawM <= 59 ? rawM : 0;
  let pm = h24 >= 12;
  let h12 = h24 % 12 || 12;
  const pad2 = (n) => String(n).padStart(2, "0");
  const hours = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => [n, pad2(n)]);
  const minSet = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
  if (!minSet.includes(min)) minSet.push(min);
  const mins = minSet.sort((a, b) => a - b).map((n) => [n, pad2(n)]);
  const wrap = el("div", { class: "time-pick", role: "group", "aria-label": "Time" });
  const drawTime = () => {
    const amBtn = el("button", { type: "button", class: "tp-mer", "aria-pressed": String(!pm), onclick: () => { pm = false; drawTime(); } }, "AM");
    const pmBtn = el("button", { type: "button", class: "tp-mer", "aria-pressed": String(pm), onclick: () => { pm = true; drawTime(); } }, "PM");
    wrap.replaceChildren(
      dropdown("Hour", hours, h12, (v) => { h12 = v; drawTime(); }),
      el("span", { class: "tp-colon", "aria-hidden": "true", text: ":" }),
      dropdown("Minute", mins, min, (v) => { min = v; drawTime(); }),
      el("div", { class: "tp-ampm", role: "group", "aria-label": "AM or PM" }, amBtn, pmBtn),
    );
  };
  drawTime();
  return {
    node: wrap,
    value: () => `${pad2((h12 % 12) + (pm ? 12 : 0))}:${pad2(min)}`,
  };
}

/** Add a reminder, or change one. */
export function editReminder(r = null) {
  const models = app.state.models.filter((m) => m.reminds && (!m.error || sameModel(m, r?.model)));
  let chosen = r === null ? models.find((m) => m.place === "here") ?? null : models.find((m) => sameModel(m, r.model)) ?? null;
  const days = new Set(r?.days ?? [1, 2, 3, 4, 5]);
  const title = el("input", { class: "input", value: r?.title ?? "", maxlength: "80", placeholder: "Daily goal", "aria-label": "Name" });
  const text = el("textarea", { class: "input", rows: "4", maxlength: "4000", placeholder: "Read my page and write my goal for today in three short lines.", "aria-label": "What should it write?" });
  text.value = r?.text ?? "";
  const time = timePicker(r?.time ?? "09:00");
  const pills = el("div", { class: "weekdays", role: "group", "aria-label": "Days" }, WEEK.map((d) => el("button", { type: "button", "aria-pressed": String(days.has(d)), onclick: (ev) => {
    if (!days.delete(d)) days.add(d);
    ev.currentTarget.setAttribute("aria-pressed", String(days.has(d)));
  } }, DAYS[d])));
  const model = el("div", { class: "stack" });
  const wrong = el("div");
  const save = button("Save", async () => {
    wrong.replaceChildren();
    // Asked while the click still counts, or the browser does not show its question.
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
    try {
      const keepThinking = r?.model && chosen && sameModel(chosen, r.model) && r.model.thinking ? { thinking: r.model.thinking } : {};
      await post("/api/reminders", { id: r?.id ?? null, title: title.value, text: text.value, days: [...days], time: time.value(), model: chosen && { profile: chosen.profile, model: chosen.model, ...keepThinking }, online: chosen !== null && chosen.place !== "here" });
      box.close();
      await loadReminders();
    } catch (e) {
      wrong.replaceChildren(problem(`${e.message[0].toUpperCase()}${e.message.slice(1)}.`));
    }
  }, { primary: true });
  const drawModel = () => {
    model.replaceChildren(models.length === 0 ? el("p", { class: "note", text: "No model is running. Start one first." }) :
      dropdown("Model", [...(chosen === null ? [[null, "Choose a model"]] : []), ...models.map((m) => [m, m.place === "here" ? nameOf(m) : `${nameOf(m)} · ${PLACES[m.place].toLowerCase()}`])], chosen, (m) => {
        chosen = m;
        drawModel();
      }), ...(chosen === null || chosen.place === "here" ? [] : [el("p", { class: "warn" }, icon("question"), el("span", { text: `${where(chosen)} Your whole page is sent to it each time.` }))]));
    save.textContent = chosen === null || chosen.place === "here" ? "Save" : chosen.place === "online" ? "Save with online model" : "Save with this model";
  };
  drawModel();
  const field = (label, ...what) => el("div", { class: "field" }, el("label", { text: label }), what);
  const box = dialog(r === null ? "New reminder" : "Edit reminder", el("div", { class: "stack reminder-form" }, field("Name", title), field("What should it write?", text), field("When", el("div", { class: "row" }, pills, time.node)), field("Model", model), wrong), [button("Cancel", () => box.close()), save]);
  title.focus();
}
