// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { el, icon } from "./dom.js";

// What the AI remembered and did not have to read again. The model's server counts it; one that does not shows nothing
// here. The time comes from the reading speed measured on this model, and is left out when that is not known.

const WORDS_PER_TOKEN = 0.75;
const WORDS_PER_PAGE = 500;

/** @returns whether there is something to show */
export const hasReuse = (use) => use?.cached > 0 && use.in > 0;

const many = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

/** Tokens in a size people know: "43 pages", or "730 words" when it is less than two pages. */
export function sizeOf(tokens) {
  const words = tokens * WORDS_PER_TOKEN;
  return words >= 2 * WORDS_PER_PAGE ? many(Math.round(words / WORDS_PER_PAGE), "page") : many(words < 10 ? Math.ceil(words) : Math.round(words / 10) * 10, "word");
}

/** "48 seconds", "3 minutes"; null when it is under a second or was not measured. */
export function timeOf(ms) {
  if (!(ms >= 1000)) return null;
  const seconds = Math.round(ms / 1000);
  return seconds < 90 ? many(seconds, "second") : seconds < 5400 ? many(Math.round(seconds / 60), "minute") : many(Math.round(seconds / 360) / 10, "hour");
}

const exactly = (use) => `Remembered ${use.cached.toLocaleString()} of ${use.in.toLocaleString()} tokens. A page is about ${WORDS_PER_PAGE} words.`;
const headline = (use) => {
  const time = timeOf(use.savedMs);
  return time === null ? `About ${sizeOf(use.cached)} not read twice` : `Saved about ${time} of waiting`;
};

/** For a finished build: what was saved, why, and how much was remembered next to how much was read. */
export function reuseLane(use) {
  if (!hasReuse(use)) return null;
  const lane = el("span", { class: "lane", "aria-hidden": "true" }, el("i"));
  lane.style.setProperty("--reused", `${Math.min(100, Math.max(2, Math.floor((100 * use.cached) / use.in)))}%`);
  return el("div", { class: "reuse", title: exactly(use) }, icon("forward"), el("div", { class: "grow" },
    el("strong", { text: headline(use) }), el("p", { text: "The AI remembered what it had already read, instead of reading it all again at every step." }),
    lane, el("div", { class: "lane-ends" }, el("span", {}, el("b", { text: sizeOf(use.cached) }), " remembered"), use.in > use.cached && el("span", { text: `${sizeOf(use.in - use.cached)} read` }))));
}

/** For a reply in the chat: one small mark. */
export function reuseMark(use) {
  if (!hasReuse(use)) return null;
  const time = timeOf(use.savedMs);
  return el("span", { class: "reuse-mark", title: `The AI remembered about ${sizeOf(use.cached)} of this chat, instead of reading them again. ${exactly(use)}` }, icon("forward"),
    time === null ? `Remembered ${sizeOf(use.cached)}` : `Saved about ${time}`);
}

/** For Progress: everything so far. */
export function reuseTotal(use) {
  if (!(use.cached > 0)) return null;
  return el("div", { class: "reuse" }, icon("forward"), el("div", { class: "grow" }, el("strong", { text: headline(use) }),
    el("p", { text: `So far, your AI remembered about ${sizeOf(use.cached)} it had already read, instead of reading them again.` })));
}

/** For "Details": the exact numbers. */
export const reuseNote = (use) => (hasReuse(use) ? `${use.cached.toLocaleString()} of ${use.in.toLocaleString()} tokens remembered, not read again` : "");
