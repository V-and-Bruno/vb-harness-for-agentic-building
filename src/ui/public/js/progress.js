// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, post } from "./api.js";
import { badge, pennant, sign } from "./badges.js";
import { $, announce, choices, el, icon } from "./dom.js";
import { slant } from "./limits.js";

// Points, levels, a daily goal, a streak and milestones. The server counts them from checked work only; this file shows
// them, and celebrates when one is reached.

export const POINTS = { part: 100, firstTry: 50, build: 200 };
let now = null;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const many = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
const share = (a, b) => Math.min(100, Math.round((100 * a) / Math.max(1, b)));

export const isOn = () => now?.on === true;

/** @param celebrate say what was reached since the last time */
export async function loadProgress({ celebrate = false } = {}) {
  if (REMOTE) return;
  const before = now;
  now = await get("/api/progress").catch(() => now);
  drawLevel();
  if (celebrate && before?.on && now.on) reached(before, now);
}

function reached(before, after) {
  const has = (p, id) => p.milestones.some((m) => m.id === id && m.now >= m.goal);
  const news = after.milestones.filter((m) => m.now >= m.goal && !has(before, m.id)).map((m) => [m.name, m.text, badgeOf(m)]);
  if (after.today >= after.goal && before.today < after.goal) news.unshift(["Goal reached", `${many(after.today, "piece")} checked today`, badge("goal")]);
  if (after.level > before.level) levelUp(after.level, news);
  else news.slice(0, 3).forEach((n, i) => setTimeout(() => toast(...n), i * 900));
  if (after.sound && (news.length > 0 || after.level > before.level)) chime(after.level > before.level ? [523, 659, 784, 1047] : [659, 880]);
}

function toast(title, text, mark) {
  announce(`${title}. ${text}`);
  const note = el("div", { class: "reached" }, mark, el("span", {}, el("strong", { text: title }), el("small", { text })));
  $("toasts").append(note);
  setTimeout(() => note.remove(), 4500);
}

function levelUp(level, news) {
  announce(`Level ${level}.`);
  const show = el("div", { class: "level-up", "aria-hidden": "true" }, el("i"), el("i"), el("i"), el("div", {}, el("span", { text: "Level" }), pennant(level, { big: true }), news[0] && el("small", { text: `${news[0][0]}: ${news[0][1]}` })));
  document.body.append(show);
  setTimeout(() => show.remove(), calm() ? 2200 : 2600);
  news.slice(1, 4).forEach((n, i) => setTimeout(() => toast(...n), 2700 + i * 900));
}

function chime(notes) {
  const audio = new AudioContext();
  notes.forEach((hz, i) => {
    const [tone, volume, at] = [audio.createOscillator(), audio.createGain(), audio.currentTime + i * 0.09];
    tone.type = "triangle";
    tone.frequency.value = hz;
    volume.gain.setValueAtTime(0.0001, at);
    volume.gain.exponentialRampToValueAtTime(0.12, at + 0.015);
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.28);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.3);
  });
  setTimeout(() => audio.close(), 1200);
}

/** The line at the bottom of the sidebar. */
function drawLevel() {
  const row = $("level");
  row.hidden = !isOn();
  if (row.hidden) return;
  row.title = `${now.into.toLocaleString()} of ${now.need.toLocaleString()} points to level ${now.level + 1}. ${now.today} of ${now.goal} pieces today. ${many(now.streak, "day")} in a row.`;
  row.replaceChildren(pennant(now.level), slant(share(now.into, now.need), { tone: "points", label: `Level ${now.level}` }), el("span", { class: "today", "data-met": now.today >= now.goal }, sign("goal"), `${now.today}/${now.goal}`), ...(now.streak > 0 ? [el("span", { class: "days-on", "data-met": now.streakToday }, sign("streak"), now.streak)] : []));
}

const open = () => now.milestones.filter((m) => m.now < m.goal);
const MOST_NOTCHES = 5;
/** A milestone's badge. Its id is its kind and goal, such as "parts-10"; the further along its kind it is, the more notches. */
function badgeOf(m) {
  const kind = m.id.split("-")[0];
  const all = now.milestones.filter((o) => o.id.startsWith(`${kind}-`));
  const step = all.findIndex((o) => o.id === m.id) + 1;
  return badge(kind, { met: m.now >= m.goal, steps: all.length > MOST_NOTCHES ? Math.ceil((MOST_NOTCHES * step) / all.length) : step });
}
/** The milestones the user is closest to, one of each kind. */
function closest(most) {
  const kinds = new Set();
  const first = open().filter((m) => !kinds.has(m.id.split("-")[0]) && kinds.add(m.id.split("-")[0]));
  const near = (m) => (m.id.startsWith("level-") ? (m.now - 1) / (m.goal - 1) : m.now / m.goal); // everyone starts at level 1
  return first.sort((a, b) => near(b) - near(a) || a.goal - b.goal).slice(0, most);
}

const card = (mark, name, value, bar, text, title = null) => el("div", { class: "stat", title }, mark, el("span", { class: "stat-name", text: name }), el("strong", { text: value }), bar, el("small", { text }));
const barOf = (n, goal, met) => {
  const bar = el("i", { "data-met": met });
  bar.style.height = `${n === 0 ? 3 : Math.max(8, Math.round((96 * n) / goal))}px`;
  return bar;
};

function stats() {
  const next = closest(1)[0];
  return [
    card(pennant(now.level), "Level", now.level, slant(share(now.into, now.need), { tone: "points", label: "To the next level" }), `${(now.need - now.into).toLocaleString()} points to go`),
    card(badge("goal", { met: now.today >= now.goal }), "Today", `${now.today} of ${now.goal}`, slant(share(now.today, now.goal), { tone: now.today >= now.goal ? "met" : "points", label: "Today's goal" }), now.today >= now.goal ? "Goal reached" : `${many(now.goal - now.today, "piece")} to go`),
    card(badge("streak", { met: now.streakToday }), "Streak", many(now.streak, "day"), slant(now.streakToday ? 100 : 0, { tone: "met", label: "Today counts" }), now.streakToday ? "Safe for today" : now.streak > 0 ? "1 piece keeps it going" : "Starts with 1 piece"),
    next && card(badgeOf(next), "Next", next.name, slant(share(next.now, next.goal), { tone: "points", label: next.name }), `${next.now.toLocaleString()} of ${next.goal.toLocaleString()}`, next.text),
  ];
}

/** For the first page: where the user stands, once there is something to show. */
export function homeProgress() {
  if (!isOn() || now.parts === 0) return null;
  return el("button", { type: "button", class: "stats", title: "See your progress", onclick: () => go("settings", "progress") }, stats());
}

/** What a build earned, from its parts: {done, first, complete} */
export function pointsOf({ done, first, complete }) {
  return done * POINTS.part + first * POINTS.firstTry + (complete ? POINTS.build : 0);
}

/** What a finished build earned, as a line of slabs, with the level it leads to. */
export function earned({ done, first, complete }) {
  if (!isOn() || done === 0) return null;
  const slab = (kind, points, text) => el("span", { class: "slab" }, sign(kind), el("strong", { text: `+${points}` }), text);
  return [slab("parts", done * POINTS.part, many(done, "checked piece")), first > 0 && slab("row", first * POINTS.firstTry, `${first === done && done > 1 ? "all " : ""}at the first try`), complete && slab("builds", POINTS.build, "nothing left out"), el("span", { class: "grow" }),
    now.row > 1 && el("span", { class: "note", text: `${now.row} first tries in a row` })];
}

const tile = (m) => el("div", { class: "milestone", "data-met": m.now >= m.goal }, badgeOf(m), el("strong", { text: m.name }), el("small", { text: m.text }),
  slant(share(m.now, m.goal), { tone: m.now >= m.goal ? "met" : "points", label: m.name }), el("small", { text: `${m.now.toLocaleString()} of ${m.goal.toLocaleString()}` }));

/** The milestones by what they count, the weekdays together. */
function groups() {
  const by = new Map();
  for (const m of now.milestones) {
    const name = /^on[a-z]+day-/.test(m.id) ? "Days of the week" : m.group;
    by.set(name, [...(by.get(name) ?? []), m]);
  }
  return [...by];
}

/** Settings, Progress. */
export async function progressTab(again) {
  await loadProgress();
  const save = async (rewards) => {
    await post("/api/connections", { rewards });
    await again();
  };
  const settings = !app.state.configured ? [] : [
    el("h3", { text: "Daily goal" }),
    el("p", { class: "note", text: "How many finished pieces of work do you want each day? A piece counts when it passes its checks." }),
    choices("Daily goal", [["1", "1 piece", "Keep it moving."], ["3", "3 pieces", "A solid day."], ["5", "5 pieces", "A big day."], ["10", "10 pieces", "All in."]], String(now.goal), (goal) => save({ goal: Number(goal) })),
    el("h3", { text: "Points and levels" }), choices("Points and levels", [["on", "On", "Show points, levels and the streak."], ["sound", "On, with sound", "A short sound when you reach something."], ["off", "Off", "Hide all of it. Your progress is still counted."]], now.on ? (now.sound ? "sound" : "on") : "off", (v) => save({ on: v !== "off", sound: v === "sound" })),
  ];
  if (!now.on) return settings;
  const top = Math.max(now.goal, ...now.days.map((d) => d.parts));
  const met = now.milestones.length - open().length;
  const day = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return [
    el("div", { class: "stats flat" }, stats()),
    el("h3", { text: "The last 14 days" }),
    el("div", { class: "days", role: "img", "aria-label": now.days.map((d) => `${day(d.day)}: ${many(d.parts, "piece")}`).join(", ") }, now.days.map((d, i) => el("div", { class: "day", title: `${day(d.day)}: ${many(d.parts, "checked piece")}` },
      el("span", { class: "day-no", text: d.parts || "" }), barOf(d.parts, top, d.parts >= now.goal), el("small", { text: i === now.days.length - 1 ? "today" : day(d.day).slice(0, 2) })))),
    el("p", { class: "note", text: `${many(now.parts, "piece")} checked, ${many(now.builds, "build")} with nothing left out, ${many(now.caught, "wrong answer")} caught before you saw ${now.caught === 1 ? "it" : "them"}. Best run of first tries: ${now.bestRow}.` }),
    el("h3", { text: "Milestones" }),
    el("p", { class: "note", text: open().length === 0 ? "You reached every milestone." : `${met.toLocaleString()} of ${now.milestones.length} reached. These are the closest:` }),
    el("div", { class: "milestones" }, closest(6).map(tile)),
    el("details", { class: "all-milestones" }, el("summary", {}, icon("right"), `See all ${now.milestones.length} milestones`), groups().map(([name, list]) => {
      const done = list.filter((m) => m.now >= m.goal).length;
      return el("details", {}, el("summary", {}, icon("right"), badgeOf(list[Math.max(0, done - 1)]), el("strong", { text: name }), el("span", { class: "grow" }), el("small", { text: `${done} of ${list.length}` })), el("div", { class: "milestones" }, list.map(tile)));
    })),
    ...settings,
    el("p", { class: "note", text: "Most points come from pieces that passed your project's own checks. Chats, answers from several models and Taskmaster tasks add a few. Nothing is random, nothing runs out, and a day off does not end a streak. Demos do not count." }),
  ];
}
