// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { blocksOf, inlineOf } from "./blocks.js";
import { copyButton, el } from "./dom.js";
import { highlight, langOf } from "./highlight.js";

// The Markdown a model writes, as elements with text in them. Only http(s) links open in a new tab (or the user's
// browser in the desktop app); nothing here can send anything or start an action (I15).

function safeUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

const inline = (text) => inlineOf(text).map(drawn);
function drawn(part) {
  if (typeof part === "string") return part;
  if (part.type === "break") return el("br");
  if (part.type === "code") return el("code", { text: part.text });
  if (part.type !== "link") return el(part.type, {}, part.inside.map(drawn));
  const href = safeUrl(part.url);
  if (href) return el("a", { href, target: "_blank", rel: "noopener noreferrer", title: href, text: part.text });
  return part.text === part.url ? part.url : el("span", { class: "link", text: `${part.text} (${part.url})` });
}

/** Code the way the chat shows it: what it is, a button to copy it, and the code. */
export const codeBlock = (label, code, syntax = langOf(label.toLowerCase()), isDesign = false) =>
  el("div", { class: `code${isDesign ? " design-block" : ""}` }, el("div", { class: "row" }, el("span", { text: label }), el("span", { class: "grow" }), copyButton(code)), el("pre", {}, el("code", {}, highlight(code, syntax))));

function block(b) {
  switch (b.type) {
    case "code": {
      const isDesign = /^(?:design|design-directions?|theme)$/i.test(b.lang);
      const label = isDesign ? (/^theme$/i.test(b.lang) ? "Theme" : "Design directions") : (b.lang || "code");
      return codeBlock(label, b.code, isDesign ? (/^\s*[:.]/.test(b.code) ? "css" : "json") : langOf(b.lang), isDesign);
    }
    case "heading": return el(/** @type {"h2"} */ (`h${Math.min(b.level + 1, 4)}`), {}, inline(b.text));
    case "rule": return el("hr");
    case "quote": return el("blockquote", {}, b.blocks.map(block));
    case "table": {
      const row = (tag, all) => el("tr", {}, all.map((c, n) => el(tag, { class: b.right[n] ? "right" : null }, inline(c))));
      return el("div", { class: "wide" }, el("table", {}, el("thead", {}, row("th", b.head)), el("tbody", {}, b.rows.map((r) => row("td", r)))));
    }
    case "list": return el(b.start === null ? "ul" : "ol", { start: b.start !== null && b.start !== 1 ? String(b.start) : null }, b.items.map(item));
    default: return el("p", {}, inline(b.text));
  }
}

// Its first words stand beside the mark; more of them, another list or code come below.
function item({ tick, blocks }) {
  const [first, ...more] = blocks;
  const words = first?.type === "text" ? inline(first.text) : first ? [block(first)] : [];
  return el("li", { class: tick === null ? null : "ticked" }, tick !== null && el("input", { type: "checkbox", disabled: true, checked: tick, "aria-label": tick ? "Done" : "Open" }), words, more.map(block));
}

export function markdown(text) {
  const root = document.createDocumentFragment();
  root.append(...blocksOf(text).map(block));
  return root;
}
