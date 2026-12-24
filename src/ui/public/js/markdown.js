// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { copyButton, el } from "./dom.js";
import { highlight, langOf } from "./highlight.js";

// The Markdown a model writes, as elements with text in them. Links are shown, not made clickable; nothing here can send
// anything or start an action (I15).

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|\b_[^_\n]+_\b)|(\[[^\]\n]+\]\([^)\s]+\))/g;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const HTML_ENTITY = { "&lt;": "<", "&gt;": ">", "&amp;": "&" };

function inline(text) {
  const out = document.createDocumentFragment();
  let last = 0;
  const plain = (s) => s.replace(/&(?:lt|gt|amp);/g, (e) => HTML_ENTITY[e]).replaceAll("\\|", "|");
  for (const m of text.matchAll(INLINE)) {
    out.append(plain(text.slice(last, m.index)));
    const [t, code, strong, em] = m;
    if (code) out.append(el("code", { text: t.slice(1, -1) }));
    else if (strong) out.append(el("strong", { text: plain(t.slice(2, -2)) }));
    else if (em) out.append(el("em", { text: plain(t.slice(1, -1)) }));
    else {
      const at = t.indexOf("](");
      out.append(el("span", { class: "link", text: `${t.slice(1, at)} (${t.slice(at + 2, -1)})` }));
    }
    last = m.index + t.length;
  }
  out.append(plain(text.slice(last)));
  return out;
}

const cells = (row) => row.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/).map((c) => c.trim());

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
      root.append(el("div", { class: "code" }, el("div", { class: "row" }, el("span", { text: fence[2] || "code" }), el("span", { class: "grow" }), copyButton(code.join("\n"))),
        el("pre", {}, el("code", {}, highlight(code.join("\n"), langOf(fence[2]))))));
    } else if (heading) {
      flush();
      root.append(el(`h${Math.min(heading[1].length + 1, 4)}`, {}, inline(heading[2])));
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
