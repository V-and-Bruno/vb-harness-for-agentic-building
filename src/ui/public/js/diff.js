// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { el, icon } from "./dom.js";
import { highlight, langOf } from "./highlight.js";

const KINDS = { added: "new", deleted: "deleted", renamed: "renamed", binary: "not text" };
const MAX_COLOURED = 1500; // lines

/** Which part of a changed line is different from the line it replaced: [from, to], or null when most of it is. */
/** @returns {[number, number] | null} */
function changedPart(text, other) {
  const most = Math.min(text.length, other.length);
  let [start, end] = [0, 0];
  while (start < most && text[start] === other[start]) start += 1;
  while (end < most - start && text.at(-1 - end) === other.at(-1 - end)) end += 1;
  return start + end < most * 0.4 || start === text.length - end ? null : [start, text.length - end];
}

// The line it replaced or was replaced by, for each line of a block of removed lines followed by as many added ones.
function partners(lines) {
  const of = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const from = i;
    while (lines[i]?.kind === "-") i += 1;
    const removed = i - from;
    let added = 0;
    while (removed > 0 && lines[i + added]?.kind === "+") added += 1;
    if (removed === added) for (let n = 0; n < removed; n += 1) of.set(lines[from + n], lines[i + n]).set(lines[i + n], lines[from + n]);
    if (removed > 0) i += added - 1;
  }
  return of;
}

/** Put the characters from..to of some coloured text in a mark. */
function mark(content, [from, to]) {
  const out = document.createDocumentFragment();
  const marked = el("mark");
  let at = 0;
  for (const node of [...content.childNodes]) {
    const text = node.textContent;
    const cut = [0, Math.max(0, from - at), Math.max(0, to - at), text.length].map((n) => Math.min(n, text.length));
    for (const n of [0, 1, 2]) {
      const part = text.slice(cut[n], cut[n + 1]);
      if (part === "") continue;
      if (n > 0 && marked.parentNode === null) out.append(marked);
      const piece = node.cloneNode(false);
      piece.textContent = part;
      (n === 1 ? marked : out).append(piece);
    }
    at += text.length;
  }
  return out;
}

function rows(file) {
  const lang = file.lines.length <= MAX_COLOURED ? langOf(file.path) : null;
  const pairs = partners(file.lines);
  return file.lines.map((l, i) => {
    if (l.kind === "@") {
      const line = /\+(\d+)/.exec(l.text)?.[1];
      return i === 0 && line === "1" ? null : el("tr", { class: "hunk" }, el("td", { colspan: 3, text: line ? `Line ${line}` : l.text }));
    }
    const other = pairs.get(l);
    const part = other && changedPart(l.text, other.text);
    const text = highlight(l.text, lang);
    return el("tr", { class: l.kind === "+" ? "add" : l.kind === "-" ? "del" : null }, el("td", { class: "n", text: l.newLine ?? l.oldLine ?? "" }), el("td", { class: "sign", text: l.kind === "-" ? "−" : l.kind.trim() }),
      el("td", {}, part ? mark(text, part) : text));
  });
}

/** One changed file, folded or open. The lines are what the server parsed; they are shown as text. */
export function fileDiff(file, { open, edit }) {
  const slash = file.path.lastIndexOf("/") + 1;
  return el("details", { class: "file", open, "data-path": file.path }, el("summary", { title: file.path }, icon("right"), el("span", { class: "path" }, el("span", { class: "faint", text: file.path.slice(0, slash) }), file.path.slice(slash)),
    KINDS[file.kind] && el("span", { class: "tag", text: KINDS[file.kind] }), el("span", { class: "grow" }), file.added > 0 && el("span", { class: "plus", text: `+${file.added}` }), file.removed > 0 && el("span", { class: "minus", text: `−${file.removed}` }),
    edit && el("button", { type: "button", class: "icon-btn", title: "Edit this file", "aria-label": `Edit ${file.path}`, onclick: (ev) => {
      ev.preventDefault();
      edit();
    } }, icon("edit"))),
  file.oldPath && el("p", { class: "note", text: `was ${file.oldPath}` }),
  el("div", { class: "wide" }, el("table", { class: "diff" }, el("tbody", {}, rows(file)))),
  file.hidden > 0 && el("p", { class: "note", text: `${file.hidden} more lines are not shown here.` }));
}
