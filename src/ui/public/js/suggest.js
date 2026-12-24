// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, post } from "./api.js";
import { $, el } from "./dom.js";

// The grey words after what the user typed. Tab takes them, Esc or typing on drops them. They come only from a model on
// this computer, and only when Settings turns them on.

const PAUSE_MS = 450;
const input = () => $("input");
let shown = "";
let timer = 0;
let asked = 0;

function draw() {
  const ghost = $("ghost");
  ghost.hidden = shown === "";
  ghost.replaceChildren(...(shown === "" ? [] : [el("span", { class: "typed", text: input().value }), el("span", { text: shown }), el("kbd", { text: "Tab" })]));
  input().toggleAttribute("aria-describedby", false);
  if (shown !== "") input().setAttribute("aria-describedby", "ghost");
}

export const hasGuess = () => shown !== "";

export function dropGuess() {
  clearTimeout(timer);
  asked += 1;
  if (shown === "") return;
  shown = "";
  draw();
}

/** Ask for the words that could come next, after a short pause. @param about what the message is for */
export function guess(about) {
  const { value } = input();
  // Typing along with the guess keeps the rest of it.
  const kept = shown !== "" && value === $("ghost").firstChild.textContent + shown.slice(0, 1) ? shown.slice(1) : "";
  dropGuess();
  if (REMOTE || !app.state.suggests || value.startsWith("/")) return;
  if (kept !== "") {
    shown = kept;
    return draw();
  }
  const mine = asked;
  timer = setTimeout(async () => {
    const { text } = await post("/api/suggest", { text: value, ...about() }).catch(() => ({ text: "" }));
    const box = input();
    if (mine !== asked || text === "" || box.value !== value || box.selectionStart !== value.length || document.activeElement !== box) return;
    shown = text;
    draw();
    if (box.scrollHeight > box.clientHeight + 1) dropGuess(); // the text scrolls: the words would not line up
  }, PAUSE_MS);
}

/** @returns whether there was a guess to take */
export function takeGuess() {
  if (shown === "") return false;
  const words = shown;
  dropGuess();
  input().focus();
  input().setSelectionRange(input().value.length, input().value.length);
  document.execCommand("insertText", false, words); // so Ctrl+Z takes it back
  return true;
}
