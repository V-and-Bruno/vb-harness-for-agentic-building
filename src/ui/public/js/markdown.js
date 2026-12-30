// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { copyButton, el } from "./dom.js";
import { highlight, langOf } from "./highlight.js";

// The Markdown a model writes, as elements with text in them. Only http(s) links open in a new tab (or the user's
// browser in the desktop app); nothing here can send anything or start an action (I15).

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|\b_[^_\n]+_\b)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>\]"']+)/g;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const HTML_ENTITY = { "&lt;": "<", "&gt;": ">", "&amp;": "&" };

function safeUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function trimUrl(raw) {
  let url = raw;
  let tail = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last) || (last === ")" && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))) {
      tail = last + tail;
      url = url.slice(0, -1);
    } else break;
  }
  return [url, tail];
}

function linkNode(href, label) {
  return el("a", { href, target: "_blank", rel: "noopener noreferrer", title: href, text: label });
}

function inline(text) {
  const out = document.createDocumentFragment();
  let last = 0;
  const plain = (s) => s.replace(/&(?:lt|gt|amp);/g, (e) => HTML_ENTITY[e]).replaceAll("\\|", "|");
  for (const m of text.matchAll(INLINE)) {
    out.append(plain(text.slice(last, m.index)));
    const [t, code, strong, em, mdLink, bare] = m;
    if (code) out.append(el("code", { text: t.slice(1, -1) }));
    else if (strong) out.append(el("strong", {}, inline(t.slice(2, -2))));
    else if (em) out.append(el("em", {}, inline(t.slice(1, -1))));
    else if (mdLink) {
      const at = t.indexOf("](");
      const label = plain(t.slice(1, at));
      const raw = t.slice(at + 2, -1);
      const href = safeUrl(raw);
      out.append(href ? linkNode(href, label) : el("span", { class: "link", text: `${label} (${raw})` }));
    } else if (bare) {
      const [url, tail] = trimUrl(bare);
      const href = safeUrl(url);
      out.append(href ? linkNode(href, url) : url);
      if (tail) out.append(tail);
    }
    last = m.index + t.length;
  }
  out.append(plain(text.slice(last)));
  return out;
}

const cells = (row) => row.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/).map((c) => c.trim());

/** Code the way the chat shows it: what it is, a button to copy it, and the code. */
export const codeBlock = (label, code, syntax = langOf(label.toLowerCase()), isDesign = false) =>
  el("div", { class: `code${isDesign ? " design-block" : ""}` }, el("div", { class: "row" }, el("span", { text: label }), el("span", { class: "grow" }), copyButton(code)), el("pre", {}, el("code", {}, highlight(code, syntax))));

export function markdown(text) {
  const root = document.createDocumentFragment();
  const lines = String(text ?? "").replaceAll("\r\n", "\n").split("\n");
  let para = [];
  let i = 0;
  const flush = () => {
    if (para.length > 0) root.append(el("p", {}, inline(para.join(" "))));
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (fence) {
      flush();
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith(fence[1]); i += 1) code.push(lines[i]);
      i += 1;
      const rawLang = fence[2] || "";
      const isDesign = /^(?:design|design-directions?|theme)$/i.test(rawLang);
      const label = isDesign ? (/^theme$/i.test(rawLang) ? "Theme" : "Design directions") : (rawLang || "code");
      const syntax = isDesign ? (/^\s*[:.]/.test(code.join("\n")) ? "css" : "json") : langOf(rawLang);
      root.append(codeBlock(label, code.join("\n"), syntax, isDesign));
    } else if (heading) {
      flush();
      root.append(el(/** @type {"h2"} */ (`h${Math.min(heading[1].length + 1, 4)}`), {}, inline(heading[2])));
      i += 1;
    } else if (/^\s*\|/.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      flush();
      const body = el("tbody");
      const head = el("thead", {}, el("tr", {}, cells(line).map((c) => el("th", {}, inline(c)))));
      for (i += 2; /^\s*\|/.test(lines[i] ?? ""); i += 1) body.append(el("tr", {}, cells(lines[i]).map((c) => el("td", {}, inline(c)))));
      root.append(el("div", { class: "wide" }, el("table", {}, head, body)));
    } else if (ITEM.test(line)) {
      flush();
      const ordered = /\d/.test(ITEM.exec(line)[1]);
      const list = el(ordered ? "ol" : "ul");
      for (let m = ITEM.exec(line); m && /\d/.test(m[1]) === ordered; m = ITEM.exec(lines[i += 1] ?? "")) list.append(el("li", {}, inline(m[2])));
      root.append(list);
    } else {
      if (line.trim() === "") flush();
      else para.push(line.trim());
      i += 1;
    }
  }
  flush();
  return root;
}
