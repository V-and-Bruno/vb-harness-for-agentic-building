// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go } from "./api.js";
import { $, el } from "./dom.js";
import { tipWith } from "./tip.js";

// How much of each assistant's plan is used, as leaning bars: in the sidebar at all times, and in full in Settings.

const HOURS_5 = 300;
const DAYS_7 = 10_080;
const STALE_MS = 5 * 60_000;
let limits = [];
let asked = 0;

const nameOf = (minutes) => minutes % 1440 === 0 ? `${minutes / 1440} days` : `${Math.round(minutes / 60)} hours`;
const toneOf = (used) => used >= 90 ? "full" : used >= 70 ? "near" : "fine";

/** A bar in the lean of the logo. value: 0 to 100, or null when unknown */
export function slant(value, { tone = "fine", label = undefined, big = false } = {}) {
  const fill = el("i");
  fill.style.width = `${value === null ? 0 : value > 0 ? Math.max(4, value) : 0}%`; // not an attribute: the page's security policy refuses those
  return el("span", { class: `slant${big ? " big" : ""}`, "data-tone": value === null ? "unknown" : tone, role: "meter", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": value ?? false, "aria-valuetext": value === null ? "not reported" : `${value}%` }, fill);
}

/** "in 2 h 10 min" for a time, or the tool's own words. */
function resetWords(resets) {
  if (resets === null) return "";
  if (typeof resets === "string") return `starts again ${resets}`;
  const min = Math.max(0, Math.round((resets - Date.now()) / 60_000));
  return `starts again in ${min < 60 ? `${min} min` : min < 1440 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${Math.floor(min / 1440)} d ${Math.round((min % 1440) / 60)} h`}`;
}

/** The 5-hour and 7-day windows first, always; then any other the tool reports. */
function windowsOf(entry) {
  const find = (minutes) => entry.windows.find((w) => w.minutes === minutes) ?? { minutes, used: null, resets: null };
  return [find(HOURS_5), find(DAYS_7), ...entry.windows.filter((w) => w.minutes !== HOURS_5 && w.minutes !== DAYS_7)];
}

export const limitsOf = (id) => limits.find((l) => l.id === id) ?? null;

/** Two small bars, for the model menu; null when nothing is known. */
export function limitBars(id) {
  const entry = limitsOf(id);
  if (entry === null || entry.windows.length === 0) return null;
  return el("span", { class: "limit-bars" }, windowsOf(entry).slice(0, 2).map((w) => slant(w.used, { tone: toneOf(w.used), label: `${entry.label}, ${nameOf(w.minutes)}` })));
}

/** One assistant's limits in full. */
export function limitGraph(id) {
  const entry = limitsOf(id);
  if (entry === null) return null;
  if (entry.why) return el("p", { class: "note", text: entry.why });
  return el("div", { class: "limit-graph" }, windowsOf(entry).flatMap((w) => [
    el("span", { class: "limit-name", text: nameOf(w.minutes) }), slant(w.used, { tone: toneOf(w.used), label: `${entry.label}, ${nameOf(w.minutes)}`, big: true }),
    el("strong", { class: "limit-used", text: w.used === null ? "–" : `${w.used}%` }), el("span", { class: "note", text: w.used === null ? "not reported" : resetWords(w.resets) })]));
}

/** The card on hover: each window with its bar, and when there is more again. */
const limitCard = (l) => el("div", { class: "limit-card" }, el("strong", { text: l.label }), l.why ? el("p", { text: l.why }) : windowsOf(l).map((w) => el("div", { class: "limit-window" },
  el("span", { text: nameOf(w.minutes) }), el("b", { "data-tone": toneOf(w.used ?? 0), text: w.used === null ? "–" : `${w.used}% used` }), slant(w.used, { tone: toneOf(w.used), label: nameOf(w.minutes), big: true }),
  el("small", { text: w.used === null ? "not reported" : resetWords(w.resets) }))));

function draw() {
  const box = $("limits");
  // Two empty bars say nothing about a tool that never reports its limits.
  const shown = limits.filter((l) => !l.never || l.windows.length > 0);
  box.hidden = shown.length === 0 || REMOTE;
  box.replaceChildren(...(box.hidden ? [] : [el("div", { class: "limit-head", "aria-hidden": "true" }, el("span"), el("span", { text: "5h" }), el("span", { text: "7d" })),
    ...shown.map((l) => {
      const [five, seven] = windowsOf(l);
      return tipWith(el("button", { type: "button", class: "limit-row", onclick: () => go("settings", "assistants") },
        el("span", { class: "path", text: l.label }), [five, seven].map((w) => slant(w.used, { tone: toneOf(w.used), label: `${l.label}, ${nameOf(w.minutes)}` }))), () => limitCard(l));
    })]));
}

/** Ask again when what is shown is old. It uses none of the plan. */
export async function loadLimits({ now = false } = {}) {
  if (REMOTE || !app.state.assistants?.length) {
    limits = [];
    return draw();
  }
  if (!now && Date.now() - asked < STALE_MS) return;
  asked = Date.now();
  if (limits.length === 0) limits = app.state.assistants.filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i).map(({ id, label }) => ({ id, label, windows: [], why: null }));
  draw();
  limits = await get(`/api/limits${now ? "?refresh=1" : ""}`).catch(() => limits);
  draw();
}

/** A reply of an assistant brings its new limits along: show them without asking the tool. */
export async function takeLimits() {
  if (REMOTE || !app.state.assistants?.length) return;
  limits = await get("/api/limits").catch(() => limits);
  draw();
}
