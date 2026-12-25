// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { el } from "./dom.js";

// The signs of progress: solid shapes on a 24 px grid, unlike the thin icons of buttons. Each kind of milestone has its
// own; notches under a badge say which step of it this is.

const NS = "http://www.w3.org/2000/svg";
const ring = (r) => `M12 ${12 - r}a${r} ${r} 0 1 0 0 ${2 * r}a${r} ${r} 0 1 0 0 ${-2 * r}Z`;
const SIGNS = {
  // all milestones together
  all: "M6 2H18V4H22V8C22 10.8 20 12.8 17.3 13C16.4 14.6 15 15.7 13.5 16.1V18.5H17V22H7V18.5H10.5V16.1C9 15.7 7.6 14.6 6.7 13C4 12.8 2 10.8 2 8V4H6ZM4.25 6.25V8C4.25 9.3 4.9 10.2 6 10.6V6.25ZM18 6.25V10.6C19.1 10.2 19.75 9.3 19.75 8V6.25Z",
  // a checked part
  parts: "M2 12.75L5.75 9L10.25 13.5L18.5 5.25L22.25 9L10.25 21Z",
  // a whole build: every layer in place
  builds: "M12 1.5L22.5 6.75L12 12L1.5 6.75ZM1.5 11.25L4.5 9.75L12 13.5L19.5 9.75L22.5 11.25L12 16.5ZM1.5 15.75L4.5 14.25L12 18L19.5 14.25L22.5 15.75L12 21Z",
  // right at the first try
  row: "M14 1L3.5 13.75H10.25L8 23L20.5 9.5H13.25L17 1Z",
  // a wrong answer seen and stopped
  caught: `M12 1L21.5 4.5V11.5C21.5 17.25 17.5 21.25 12 23C6.5 21.25 2.5 17.25 2.5 11.5V4.5ZM12 7.25C8.5 7.25 6.25 9.5 5.25 11.5C6.25 13.5 8.5 15.75 12 15.75S17.75 13.5 18.75 11.5C17.75 9.5 15.5 7.25 12 7.25ZM12 9.1a2.4 2.4 0 1 0 0 4.8a2.4 2.4 0 1 0 0 -4.8Z`,
  // days in a row
  streak: "M13.25 1C13.5 5.5 20 8.25 20 14.75C20 19.5 16.5 23 12 23S4 19.5 4 15C4 11.5 6.25 9.5 7.25 7C8.25 8 8.9 9.1 9.75 9.75C10.75 7 10.25 3.75 13.25 1ZM12.25 12.5C12.25 14.5 15 15.4 15 17.75C15 19.5 13.7 20.75 12 20.75S9 19.5 9 17.75C9 15.75 11.6 14.75 12.25 12.5Z",
  // the daily goal
  goal: `${ring(10.75)}${ring(7.5)}${ring(4)}`,
  // real chats
  chats: "M3 4.5C3 3.4 3.9 2.5 5 2.5H19C20.1 2.5 21 3.4 21 4.5V15.5C21 16.6 20.1 17.5 19 17.5H9L4.5 21.5V17.5H5C3.9 17.5 3 16.6 3 15.5Z",
  // multiple models helping each other
  helpers: "M8.5 3.5a3.25 3.25 0 1 0 0 6.5a3.25 3.25 0 1 0 0 -6.5ZM16.5 5.5a2.75 2.75 0 1 0 0 5.5a2.75 2.75 0 1 0 0 -5.5ZM2.5 19.5C2.5 15.9 5.1 13 8.5 13C11.9 13 14.5 15.9 14.5 19.5V21H2.5ZM15.75 21V19.25C15.75 17.3 15 15.6 13.8 14.4C14.6 14 15.5 13.75 16.5 13.75C19.3 13.75 21.5 16.1 21.5 19.25V21Z",
  // Taskmaster tasks ticked off
  tasks: "M5 2.5H19C20.1 2.5 21 3.4 21 4.5V19.5C21 20.6 20.1 21.5 19 21.5H5C3.9 21.5 3 20.6 3 19.5V4.5C3 3.4 3.9 2.5 5 2.5ZM6.75 8.5L9.25 11L13.5 6.75L12.1 5.35L9.25 8.2L8.15 7.1ZM6.75 15.25L9.25 17.75L13.5 13.5L12.1 12.1L9.25 14.95L8.15 13.85ZM15 8.5H18.5V10.5H15ZM15 15.25H18.5V17.25H15Z",
  // projects
  projects: "M2 4.5H9.5L12 7.5H22V20.5H2Z",
  // a level reached
  level: "M12 1L22 10V14.5L12 5.5L2 14.5V10ZM12 9.5L22 18.5V23L12 14L2 23V18.5Z",
  // much done on one day
  day: "M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0 -10ZM10.75 1H13.25V4.75H10.75ZM10.75 19.25H13.25V23H10.75ZM1 10.75H4.75V13.25H1ZM19.25 10.75H23V13.25H19.25ZM3.9 5.7L5.7 3.9L8.2 6.4L6.4 8.2ZM18.3 3.9L20.1 5.7L17.6 8.2L15.8 6.4ZM6.4 15.8L8.2 17.6L5.7 20.1L3.9 18.3ZM17.6 15.8L20.1 18.3L18.3 20.1L15.8 17.6Z",
  // days worked, in total
  days: "M6 1.5H9V4H15V1.5H18V4H21.5V22H2.5V4H6ZM5.5 9.5V19H18.5V9.5ZM10 12H14V16.5H10Z",
  // a whole build at the first try
  clean: "M12 1.5L15.2 8.4L22.5 9.3L17.1 14.4L18.5 21.7L12 18.1L5.5 21.7L6.9 14.4L1.5 9.3L8.8 8.4Z",
  // a big build
  size: "M1.5 14.5H8V22H1.5ZM9 8H15V22H9ZM16 2H22.5V22H16Z",
  // here again after a while
  back: "M9.5 2.5V7.5H14.5C18.9 7.5 22 10.6 22 14.75S18.9 22 14.5 22H5V18H14.5C16.6 18 18 16.7 18 14.75S16.6 11.5 14.5 11.5H9.5V16.5L2 9.5Z",
  // different models tried
  models: "M12 1.5L14.8 9.2L22.5 12L14.8 14.8L12 22.5L9.2 14.8L1.5 12L9.2 9.2Z",
};

/** Kinds that count nearly the same thing share a sign. The days of the week have the calendar. */
const SAME = { first: "row", perfect: "clean", week: "day", months: "days", allweek: "days", messages: "chats", talk: "chats", points: "level" };

/** One sign, in the colour of the text around it. */
export function sign(kind) {
  const shape = SIGNS[kind] ?? SIGNS[SAME[kind] ?? "days"];
  const svg = document.createElementNS(NS, "svg");
  const path = document.createElementNS(NS, "path");
  for (const [k, v] of Object.entries({ class: "sign", viewBox: "0 0 24 24", "aria-hidden": "true" })) svg.setAttribute(k, v);
  path.setAttribute("d", shape);
  path.setAttribute("fill-rule", "evenodd");
  svg.append(path);
  return svg;
}

/** The sign on a slab. met: reached, so in full colour. steps: notches, for the first, second… milestone of a kind */
export const badge = (kind, { met = true, steps = 0, big = false } = {}) => el("span", { class: `badge${big ? " big" : ""}`, "data-kind": kind, "data-met": met, "aria-hidden": "true" },
  el("i"), sign(kind), steps > 0 && el("span", { class: "notches" }, Array.from({ length: steps }, () => el("b"))));

/** A level: its number on a pennant. */
export const pennant = (level, { big = false } = {}) => el("span", { class: `pennant${big ? " big" : ""}`, "aria-hidden": "true" }, el("i"), el("strong", { text: level }));
