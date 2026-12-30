// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ICONS } from "./icons.js";

// Building blocks of the page. Text goes in with textContent only: nothing here can turn a string into markup (I15).

const SVG = "http://www.w3.org/2000/svg";

export function icon(name, cls = "") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", `icon ${cls}`.trim());
  svg.setAttribute("aria-hidden", "true");
  for (const part of ICONS[name]) {
    const [tag, attrs] = typeof part === "string" ? ["path", { d: part }] : part;
    const node = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}

/**
 * el("div", {class, text, title, onclick, ...}, children); null and false are left out.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, any>} [attrs]
 * @param {any[]} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "value") /** @type {any} */ (node).value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/**
 * A part of index.html, or one the page made itself. A test holds that every name asked for exists.
 * @param {string} id
 */
export const $ = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));

/** Show why something failed next to what the user clicked, instead of the last message there. */
function failAt(b, text) {
  const row = b.closest(".row") ?? b;
  if (row.nextElementSibling?.matches(".problem")) row.nextElementSibling.remove();
  if (text) row.after(problem(text));
}

/**
 * A button that is off while its action runs, and says why it failed. attrs.icon names an icon.
 * @param {any} label
 * @param {(b: HTMLButtonElement) => any} action
 * @param {Record<string, any>} [attrs]
 * @param {any} [before]
 */
export function button(label, action, { icon: name, primary, quiet, keep, ...attrs } = {}, before = []) {
  const b = el("button", { type: "button", class: `btn${primary ? " primary" : ""}${quiet ? " quiet" : ""}${keep ? " keep-btn" : ""}`, ...attrs }, name && icon(name), before, label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    b.ariaBusy = "true";
    failAt(b);
    try {
      await action(b);
    } catch (e) {
      failAt(b, e.message);
    } finally {
      b.disabled = false;
      b.ariaBusy = null;
    }
  });
  return b;
}

/** Copy text and say so on the button. */
export async function copy(text, b) {
  const { textContent } = b;
  try {
    await navigator.clipboard.writeText(text);
    b.lastChild.textContent = "Copied";
  } catch {
    b.lastChild.textContent = "Select and copy it";
  }
  setTimeout(() => { b.lastChild.textContent = textContent; }, 1500);
}
export const copyButton = (text, label = "Copy") => button(label, (b) => copy(text, b), { icon: "copy", quiet: true });

/** Say something to screen readers. */
export function announce(text) { $("status").textContent = text; }

export const working = (text) => el("p", { class: "working" }, el("span", { class: "spin" }), alive(text));
/** Text that shimmers while something goes on. */
export const alive = (text) => el("span", { class: "alive", text });
/** An error is written as part of a line; alone on the page it is a sentence. */
export function sentence(text) {
  const s = String(text).trim();
  if (s.includes("\n")) return s;
  return `${s.replace(/^[a-z][a-z']*(?= )/, (w) => w[0].toUpperCase() + w.slice(1))}${/[\p{L}\p{N})"”%]$/u.test(s) ? "." : ""}`;
}

export const problem = (text) => el("p", { class: "problem", role: "alert", text });

/** A menu below or above an element. items: {label, detail, icon, action, checked, danger, disabled} or {heading, extra} */
export function menu(anchor, items, { right = false, focus = true } = {}) {
  const open = document.querySelector(".menu");
  if (open) {
    open.shut();
    if (open.anchor === anchor) return; // a second click closes it
  }
  const clearFocus = (ev) => { if (ev.pointerType === "mouse" && box.contains(document.activeElement)) document.activeElement.blur(); };
  const box = el("div", { class: "menu", role: "menu", onpointermove: clearFocus }, items.filter(Boolean).map((i) => i.heading ? el("div", { class: "heading" }, i.heading, i.extra) : i.line ? el("hr") :
    el("button", { type: "button", role: i.checked === undefined ? "menuitem" : "menuitemradio", "aria-checked": i.checked === undefined ? null : String(i.checked), class: i.danger ? "danger" : null, disabled: i.disabled ? true : null, onclick: () => {
      if (i.disabled || !i.action) return;
      close();
      i.action();
    } }, i.icon && icon(i.icon), el("span", { class: "grow" }, el("span", { class: "path", text: i.label }), i.detail && el("small", { text: i.detail })), i.checked && icon("check"))));
  const close = () => {
    box.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", key, true);
  };
  Object.assign(box, { anchor, shut: close });
  anchor.setAttribute("aria-expanded", "true");
  const outside = (ev) => { if (!box.contains(ev.target) && !anchor.contains(ev.target)) close(); };
  const key = (ev) => {
    const all = [...box.querySelectorAll("button:not(:disabled)")];
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (step) {
      ev.preventDefault();
      if (all.length === 0) return;
      const idx = all.indexOf(/** @type {any} */ (document.activeElement));
      const next = idx === -1 ? (step > 0 ? 0 : all.length - 1) : (idx + step + all.length) % all.length;
      all[next]?.focus();
    } else if (ev.key === "Escape") {
      ev.stopPropagation();
      close();
      anchor.focus();
    }
  };
  document.body.append(box);
  const at = anchor.getBoundingClientRect();
  box.style.left = `${Math.max(8, Math.min(right ? at.right - box.offsetWidth : at.left, innerWidth - box.offsetWidth - 8))}px`;
  box.style.top = `${at.bottom + box.offsetHeight + 8 > innerHeight ? Math.max(8, at.top - box.offsetHeight - 6) : at.bottom + 6}px`;
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", key, true);
  if (focus) (box.querySelector('[aria-checked="true"]:not(:disabled)') ?? box.querySelector("button:not(:disabled)"))?.focus({ focusVisible: false });
}

/** Bring the window to the front, after a click on a notification. */
export function comeForward() {
  window.focus();
  if (document.documentElement.classList.contains("desktop")) window.open("about:blank#show"); // the desktop app takes this as "show the window"
}

/**
 * A dialog; actions are drawn at the bottom.
 * @param {string} title
 * @param {any} body
 * @param {any[]} [actions]
 * @param {() => void} [onclose]
 */
export function dialog(title, body, actions = [], onclose = () => {}) {
  const box = el("dialog", { "aria-label": title }, el("div", { class: "row head" }, el("h2", { text: title }), el("span", { class: "grow" }),
    el("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: () => box.close() }, icon("x"))), body, el("div", { class: "row actions" }, actions));
  box.addEventListener("close", () => {
    box.remove();
    onclose();
  });
  document.body.append(box);
  box.showModal();
  return { close: () => box.close(), actions: /** @type {HTMLElement} */ (box.lastChild) };
}

/** @returns {Promise<boolean>} whether the user said yes */
export function confirmed(title, text, yes, danger = false) {
  return new Promise((done) => {
    let answer = false;
    const box = dialog(title, el("p", { text }), [button("Cancel", () => box.close()), button(yes, () => {
      answer = true;
      box.close();
    }, danger ? { class: "btn danger" } : { primary: true })], () => done(answer));
  });
}

/** Redraw part of the page only when what it shows has changed, so a text box in it keeps what was typed. */
export function redraw(node, key, draw) {
  const now = JSON.stringify(key);
  if (node.shown === now) return;
  node.shown = now;
  node.replaceChildren(...[draw()].flat().filter(Boolean));
}

/** A button that opens a list and shows the chosen one. options: [value, name] */
export function dropdown(label, options, current, choose) {
  const b = el("button", { type: "button", class: "btn", "aria-label": label, "aria-haspopup": "menu", onclick: () => menu(b, options.map(([value, name]) => ({ label: name, checked: value === current, action: () => choose(value) }))) },
    el("span", { class: "path", text: options.find(([value]) => value === current)?.[1] ?? options[0]?.[1] ?? "" }), icon("updown"));
  return b;
}

/** Remembered in this browser; storage may be off. */
export const remember = (key, value) => { try { localStorage.setItem(`harness.${key}`, value); } catch { /* not remembered then */ } };
export const remembered = (key) => { try { return localStorage.getItem(`harness.${key}`) ?? ""; } catch { return ""; } };

const lastPart = new Map(); // which part of each page was open last
let tabGroup = 0;
/** A long page in short parts. parts: [name, draw] with draw giving the part's elements; the one open last opens again */
export function tabbed(label, parts) {
  const group = `tabs-${++tabGroup}`;
  const panelId = `${group}-panel`;
  const body = el("div", { id: panelId, class: "stack", role: "tabpanel" });
  const show = (name, focus = false) => {
    lastPart.set(label, name);
    for (const tab of tabs.children) {
      const on = tab.textContent === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on) {
        body.setAttribute("aria-labelledby", tab.id);
        if (focus) tab.focus();
      }
    }
    body.replaceChildren(...parts.find(([n]) => n === name)[1]().filter(Boolean));
  };
  const onKey = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const list = [...tabs.children];
    const target = e.target instanceof Element ? e.target.closest('[role="tab"]') : e.target;
    const i = list.indexOf(target);
    if (i < 0) return;
    let next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % list.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    show(list[next].textContent, true);
  };
  const tabs = el("div", { class: "tabs", role: "tablist", "aria-label": label, onkeydown: onKey },
    parts.map(([name], i) => el("button", { id: `${group}-tab-${i}`, type: "button", role: "tab", "aria-controls": panelId, onclick: () => show(name) }, name)));
  show(lastPart.get(label) ?? parts[0][0]);
  return [tabs, body];
}

/** One of a few choices, as cards with an explanation. options: [value, name, text, icon] */
export function choices(label, options, current, choose) {
  const group = el("div", { class: "choices", role: "radiogroup", "aria-label": label });
  const activeIdx = Math.max(0, options.findIndex(([value]) => value === current));
  const buttons = options.map(([value, name, text, sign, mark], i) =>
    el("button", { type: "button", role: "radio", "aria-checked": String(value === current), tabindex: i === activeIdx ? "0" : "-1", onclick: () => choose(value) }, sign && icon(sign), el("strong", {}, name, mark && el("span", { class: "tag", text: mark })), el("span", { text })));
  group.addEventListener("keydown", (ev) => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    let next = -1;
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") next = (i + 1) % buttons.length;
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") next = (i - 1 + buttons.length) % buttons.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = buttons.length - 1;
    if (next < 0) return;
    ev.preventDefault();
    for (let j = 0; j < buttons.length; j += 1) buttons[j].tabIndex = j === next ? 0 : -1;
    buttons[next].focus();
    choose(options[next][0]);
  });
  group.append(...buttons);
  return group;
}
