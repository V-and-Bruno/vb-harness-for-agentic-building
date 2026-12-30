// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { go } from "./api.js";
import { button, dialog, el } from "./dom.js";
import { share } from "./stamp.js";

// What the user has made: a card for every finished build, and a week in one look.

const PAGE = { width: 1280, height: 800 };
const many = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
const sizes = new ResizeObserver((all) => all.forEach(({ target, contentRect }) => { /** @type {HTMLElement} */ (target.firstChild).style.transform = `scale(${contentRect.width / PAGE.width})`; }));

/** The page a build made, as a still picture: no script runs in it and it cannot be clicked. */
export function still(runId) {
  const frame = el("iframe", { src: `/api/runs/${runId}/still`, sandbox: "", loading: "lazy", tabindex: "-1", "aria-hidden": "true", title: "The finished page", width: PAGE.width, height: PAGE.height });
  const box = el("span", { class: "still" }, frame);
  sizes.observe(box);
  return box;
}

/** Without a page to show: the build itself, a leaning bar for each piece, full when it was right at the first try. */
const bars = (pieces) => el("span", { class: "bars", "aria-hidden": "true" }, pieces.slice(0, 16).map((first) => el("i", { "data-first": first })));

/** A finished build on the shelf. */
export function buildCover(build) {
  const day = new Date(build.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const first = build.pieces.filter(Boolean).length;
  const inside = [build.page ? still(build.id) : bars(build.pieces), el("strong", { text: build.title }), el("small", { text: [build.project, day].filter(Boolean).join(" · ") }), el("small", { text: `${many(build.pieces.length, "piece")}, ${first} at the first try` })];
  return build.chat ? el("button", { type: "button", class: "cover", title: build.title, onclick: () => go("chat", build.chat) }, inside) : el("div", { class: "cover", title: build.title }, inside);
}

/** A week in one look, and as a picture. It never holds the name of a project or build. */
export function week(w, isNow = false) {
  const day = w.best && new Date(`${w.best.day}T12:00:00`).toLocaleDateString("en-GB", { weekday: "long" });
  const facts = [`${many(w.pieces, "piece")} finished`, w.builds > 0 ? `${many(w.builds, "whole build")}` : `${w.first} at the first try`];
  const number = (n, text) => el("div", {}, el("strong", { text: n.toLocaleString() }), el("span", { text }));
  const box = dialog(isNow ? "Your week so far" : "Your last week", el("div", { class: "stack" },
    el("div", { class: "week" }, number(w.pieces, w.pieces === 1 ? "piece" : "pieces"), number(w.builds, w.builds === 1 ? "whole build" : "whole builds"), number(w.first, "at the first try"), number(w.days, w.days === 1 ? "day" : "days")),
    w.best && el("p", { text: `Your best day was ${day}, with ${many(w.best.pieces, "piece")}.` })), [
    button("Share as a picture", () => {
      box.close();
      share({ title: "Share your week", head: isNow ? "My week so far." : "My week.", line: `Worked on ${many(w.days, "day")}`, facts });
    }, { icon: "download" }), button("Close", () => box.close(), { primary: true })]);
}
