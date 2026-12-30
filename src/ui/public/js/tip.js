// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { el } from "./dom.js";

// One hover card for the whole app, in its own look, instead of the browser's yellow or grey box. Every title="…" gets it by itself; tipWith
// gives an element a card with more than words. Fingers get none: there is no hover to end it.

const [WAIT_MS, NEXT_MS, GAP, EDGE] = [420, 350, 8, 8];
const rich = new WeakMap();
let [card, on, timer, closed] = [null, null, null, 0];
let words = null; // the title that was taken off, so that the browser does not show its own as well

/** @param make returns the card's content, asked each time it opens */
export function tipWith(node, make) {
  rich.set(node, make);
  node.dataset.tip = "";
  return node;
}

/**
 * Below the element, or above where there is no room; never outside the window.
 * @param beside to its right instead, so that a list in the sidebar stays in view
 */
export function placeFor(box, size, view, beside = false) {
  if (beside && box.right + GAP + size.width + EDGE <= view.width) {
    return { left: Math.round(box.right + GAP), top: Math.round(Math.max(EDGE, Math.min(box.top + box.height / 2 - size.height / 2, view.height - size.height - EDGE))) };
  }
  const below = box.bottom + GAP;
  const top = below + size.height + EDGE <= view.height || box.top < size.height + GAP + EDGE ? below : box.top - GAP - size.height;
  const left = Math.min(Math.max(EDGE, box.left + box.width / 2 - size.width / 2), Math.max(EDGE, view.width - size.width - EDGE));
  return { left: Math.round(left), top: Math.round(Math.max(EDGE, Math.min(top, view.height - size.height - EDGE))) };
}

function show(node, byPointer) {
  const title = node.getAttribute("title");
  const content = rich.get(node)?.() ?? title;
  if (!content || !node.isConnected) return;
  // What is on the element already says nothing new, unless it is cut off there.
  if (typeof content === "string" && content === node.textContent.trim() && node.scrollWidth <= node.clientWidth && ![...node.querySelectorAll("*")].some((n) => n.scrollWidth > n.clientWidth)) return;
  if (byPointer && title !== null) {
    words = title;
    node.removeAttribute("title");
  }
  card ??= document.body.appendChild(el("div", { id: "tip", class: "tip", role: "tooltip", popover: "manual" }));
  card.classList.toggle("rich", typeof content !== "string");
  card.replaceChildren(content);
  card.showPopover();
  const { left, top } = placeFor(node.getBoundingClientRect(), card.getBoundingClientRect(), { width: innerWidth, height: innerHeight }, node.matches(".side .side-part *"));
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function hide() {
  clearTimeout(timer);
  if (on === null) return;
  // The app may have set a new title in the meantime.
  if (words !== null && !on.hasAttribute("title")) on.setAttribute("title", words);
  [on, words] = [null, null];
  if (card?.matches(":popover-open")) {
    card.hidePopover();
    closed = Date.now();
  }
}

function look(target, byPointer) {
  const node = target instanceof Element ? target.closest("[title], [data-tip]") : null;
  if (node === on || (on !== null && node === null && on.contains(target))) return;
  hide();
  if (node === null || node.closest("svg") !== null) return;
  on = node;
  timer = setTimeout(() => { if (on === node) show(node, byPointer); }, Date.now() - closed < NEXT_MS ? 0 : WAIT_MS);
}

export function wireTips() {
  document.addEventListener("pointerover", (ev) => { if (ev.pointerType !== "touch") look(ev.target, true); });
  document.documentElement.addEventListener("pointerleave", hide);
  document.addEventListener("focusin", (ev) => { if (/** @type {Element} */ (ev.target).matches(":focus-visible")) look(ev.target, false); });
  for (const name of ["focusout", "pointerdown", "keydown"]) document.addEventListener(name, hide, true);
  addEventListener("scroll", hide, { capture: true, passive: true });
  addEventListener("blur", hide);
}
