// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { el } from "./dom.js";
import { movedLine } from "./merge.js";

// A small editor that shows a page as it looks and keeps it as Markdown. Every line of the text is one element, and what
// it is (heading, ticket, bullet) is data on that element, so text and page always match line by line. Text goes in as
// text only: nothing pasted or read can become markup (I15).

// A heading, bullet or number with nothing after it yet is one too: that is how an empty one is kept.
const LINE = /^(\s*)(?:(#{1,3})(?:\s+|$)|[-*]\s+\[([ xX])\](?:\s|$)|([-*])(?:\s+|$)|(\d+(?=[.)]\s)|\d{1,2}(?=\.$))[.)]\s*)(.*)$/;
const INLINE = /`([^`]+)`|\*\*(?=\S)(.*?\S)\*\*(?!\*)|~~(?=\S)(.*?\S)~~|\*(?=\S)([^*]*?[^\s*])\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
const TYPED = /^(?:(#{1,3})|([-*])(?! \[[ xX]?\] )|(1[.)])|(?:[-*] )?(\[[ xX]?\])) /;
const LISTS = ["check", "bullet", "number"];
const MAX_LEVEL = 6;

function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const [all, code, bold, struck, italic, name, url] = m;
    out.push(text.slice(last, m.index), code !== undefined ? el("code", { text: code }) : bold !== undefined ? el("b", {}, inline(bold)) : struck !== undefined ? el("s", {}, inline(struck)) :
      italic !== undefined ? el("i", {}, inline(italic)) : el("span", { class: "link", "data-url": url, title: url, text: name }));
    last = m.index + all.length;
  }
  return [...out, text.slice(last)].filter((part) => part !== "");
}

const MARKS = { B: "**", STRONG: "**", I: "*", EM: "*", S: "~~", STRIKE: "~~", DEL: "~~", CODE: "`" };
function marked(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.data.replaceAll("\u00a0", " ").replaceAll("\n", " ");
  const text = [...node.childNodes].map(marked).join("");
  if (node.dataset?.url && text.trim() !== "") return `[${text}](${node.dataset.url})`;
  const mark = MARKS[node.tagName];
  if (!mark || text.trim() === "") return text;
  const [, before, words, after] = /^(\s*)(.*?)(\s*)$/.exec(text);
  return `${before}${mark}${words}${mark}${after}`;
}
const textOf = (line) => marked(line).replaceAll("****", "");

function setKind(line, kind, { level = Number(line.dataset.level ?? 0), done = false } = {}) {
  const inList = LISTS.includes(kind);
  line.dataset.kind = kind;
  if (inList && level > 0) line.dataset.level = String(level);
  else delete line.dataset.level;
  line.style.setProperty("--level", inList ? level : 0);
  if (kind === "check" && done) line.dataset.done = "";
  else delete line.dataset.done;
}

const fillLine = (line, text) => line.replaceChildren(...(text === "" ? [el("br")] : inline(text)));

/** What a line of Markdown is, and its words. */
export function partsOf(text) {
  const [, indent = "", head, box, bullet, number, rest] = LINE.exec(text) ?? [];
  return { indent, kind: head ? `h${head.length}` : box !== undefined ? "check" : bullet ? "bullet" : number ? "number" : "p", box, rest };
}

/** One line of Markdown as it looks. */
export function lineOf(text) {
  const { indent, kind, box, rest } = partsOf(text);
  const line = el("div", { class: "line" });
  setKind(line, kind, { level: Math.min(MAX_LEVEL, Math.floor(indent.replaceAll("\t", "  ").length / 2)), done: /x/i.test(box ?? "") });
  fillLine(line, rest ?? text);
  return line;
}

// Numbered items count on from the one before at the same level.
function count(lines) {
  const counts = [];
  for (const line of lines) {
    const { kind } = line.dataset;
    const level = Number(line.dataset.level ?? 0);
    counts.length = Math.min(counts.length, kind === "number" ? level + 1 : LISTS.includes(kind) ? level : 0);
    if (kind === "number") line.dataset.no = String(counts[level] = (counts[level] ?? 0) + 1);
    else delete line.dataset.no;
  }
}

/** @returns the lines as Markdown */
export function markdownOf(lines) {
  count(lines);
  return lines.map((line) => {
    const { kind, no } = line.dataset;
    const level = Number(line.dataset.level ?? 0);
    const text = textOf(line);
    const start = { h1: "# ", h2: "## ", h3: "### ", check: line.dataset.done === "" ? "- [x] " : "- [ ] ", bullet: "- ", number: `${no}. ` }[kind] ?? "";
    return `${"  ".repeat(level)}${start}${text}`.replace(kind === "p" ? /$^/ : /\s+$/, "");
  }).join("\n");
}

/**
 * @param onchange called after every change
 * @returns the editor: its element, get() and set(text), do(what) for the toolbar, state() for its pressed buttons
 */
export function pad({ label, placeholder, onchange }) {
  const node = el("div", { class: "pad", contenteditable: "true", role: "textbox", "aria-multiline": "true", "aria-label": label, "data-hint": placeholder, spellcheck: "true" });
  let steps = [];
  let at = 0;
  let touched = 0;

  const lines = () => [...node.children];
  const get = () => (isBlank() ? "" : markdownOf(lines()));
  const isBlank = () => node.children.length === 1 && node.textContent.trim() === "" && ["p", "check"].includes(/** @type {HTMLElement} */ (node.firstChild).dataset?.kind);
  const lineAt = (n) => (n === node ? null : lines().find((l) => l.contains(n)) ?? null);

  function range() {
    const s = getSelection();
    return s.rangeCount > 0 && node.contains(s.anchorNode) ? s.getRangeAt(0) : null;
  }
  function caret() {
    const r = range();
    const line = r && lineAt(r.startContainer);
    if (!line) return { line: Math.max(0, lines().length - 1), offset: Infinity };
    const before = document.createRange();
    before.setStart(line, 0);
    before.setEnd(r.startContainer, r.startOffset);
    return { line: lines().indexOf(line), offset: before.toString().length };
  }
  function place({ line, offset }) {
    const target = lines()[Math.min(line, lines().length - 1)];
    if (!target) return;
    const walk = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let left = offset;
    /** @type {Text | null} */
    let last = null;
    const nextText = () => /** @type {Text | null} */ (walk.nextNode());
    for (let t = nextText(); t; t = nextText()) {
      last = t;
      if (left <= t.length) break;
      left -= t.length;
    }
    if (last) getSelection().collapse(last, Math.min(left, last.length));
    else getSelection().collapse(target, 0);
  }
  function chosen() {
    const r = range();
    if (!r) return [];
    const some = lines().filter((l) => r.intersectsNode(l));
    // A selection that ends at the very start of a line does not mean that line.
    if (some.length > 1 && r.endOffset === 0 && lineAt(r.endContainer) === some.at(-1)) some.pop();
    return some;
  }

  // The browser may leave text or its own elements beside the lines, e.g. after everything was deleted.
  function tidy() {
    if (/** @type {HTMLElement[]} */ ([...node.childNodes]).every((n) => n.classList?.contains("line")) && node.children.length > 0) return;
    const spot = caret();
    const kept = /** @type {HTMLElement[]} */ ([...node.childNodes]).filter((n) => n.nodeName !== "BR").map((n) => (n.classList?.contains("line") ? n : lineOf(marked(n))));
    node.replaceChildren(...(kept.length > 0 ? kept : [lineOf("")]));
    if (document.activeElement === node) place(spot);
  }

  function touch(isTyping = false) {
    tidy();
    node.classList.toggle("blank", isBlank());
    const step = { text: markdownOf(lines()), caret: caret() };
    if (steps[at]?.text === step.text) return;
    const goesOn = isTyping && at > 0 && Date.now() - touched < 700;
    if (!goesOn) at += 1;
    steps = [...steps.slice(Math.max(0, at - 200), at), step];
    at = steps.length - 1;
    touched = isTyping ? Date.now() : 0;
    onchange();
  }
  function travel(by) {
    if (!steps[at + by]) return;
    at += by;
    touched = 0;
    node.replaceChildren(...steps[at].text.split("\n").map(lineOf));
    place(steps[at].caret);
    node.classList.toggle("blank", isBlank());
    onchange();
  }

  function set(text) {
    const spot = document.activeElement === node ? caret() : null;
    if (spot) spot.line = movedLine(get(), text, spot.line);
    node.replaceChildren(...(text === "" ? ["- [ ] "] : text.split("\n")).map(lineOf));
    steps = [{ text: markdownOf(lines()), caret: { line: 0, offset: 0 } }];
    at = 0;
    node.classList.toggle("blank", isBlank());
    if (spot) place(spot);
  }

  function kindTo(kind) {
    const some = chosen();
    const same = some.every((l) => l.dataset.kind === kind);
    for (const l of some) setKind(l, same ? "p" : kind);
    touch();
  }
  /** Find the start/end indices of the top-level (# h1) section containing line. */
  function sectionBounds(line) {
    const all = lines();
    const idx = all.indexOf(line);
    let start = 0;
    for (let i = idx; i >= 0; i -= 1) {
      if (all[i].dataset.kind === "h1") { start = i; break; }
    }
    let end = all.length;
    for (let i = idx + 1; i < all.length; i += 1) {
      if (all[i].dataset.kind === "h1") { end = i; break; }
    }
    return { all, start, end };
  }

  function findHeading(all, start, end, name) {
    const low = name.toLowerCase();
    for (let i = start; i < end; i += 1) {
      if (all[i].dataset.kind === "h2" && all[i].textContent.trim().toLowerCase() === low) return i;
    }
    return -1;
  }

  function toggleDone(line) {
    const done = line.dataset.done !== "";
    setKind(line, "check", { done });
    if (done) {
      line.classList.add("just-done");
      const finish = () => {
        line.classList.remove("just-done");
        if (!line.isConnected || line.dataset.done !== "") return;
        const { all, start, end } = sectionBounds(line);
        const compIdx = findHeading(all, start, end, "Completed");
        if (compIdx !== -1) {
          all[compIdx].after(line);
        } else {
          // Move the completed task to the bottom of its consecutive checklist block.
          let tail = line;
          while (tail.nextElementSibling?.dataset?.kind === "check") tail = tail.nextElementSibling;
          if (tail !== line) tail.after(line);
        }
        touch();
      };
      setTimeout(finish, 380);
    } else {
      const { all, start, end } = sectionBounds(line);
      const dueIdx = findHeading(all, start, end, "Due");
      const compIdx = findHeading(all, start, end, "Completed");
      const myIdx = all.indexOf(line);
      if (dueIdx !== -1 && compIdx !== -1 && myIdx > compIdx) {
        let after = all[dueIdx];
        while (after.nextElementSibling && after.nextElementSibling !== all[compIdx] && after.nextElementSibling.dataset?.kind === "check") {
          after = after.nextElementSibling;
        }
        after.after(line);
      }
    }
    touch();
  }

  /** Take the selection away. What is left of its first and last line becomes one line. */
  function clear() {
    const r = range();
    const [first, last] = [r && lineAt(r.startContainer), r && lineAt(r.endContainer)];
    getSelection().deleteFromDocument();
    if (first && last && first !== last && first.isConnected && last.isConnected) {
      if (first.textContent === "") {
        place({ line: lines().indexOf(last), offset: 0 });
        first.remove();
      } else {
        const spot = { line: lines().indexOf(first), offset: first.textContent.length };
        first.append(...last.childNodes);
        last.remove();
        place(spot);
      }
    }
    for (const l of lines()) if (l.childNodes.length === 0) l.replaceChildren(el("br"));
    tidy();
  }

  function enter() {
    clear();
    const r = range();
    const line = r && lineAt(r.startContainer);
    if (!line) return;
    const { kind, level = 0 } = line.dataset;
    if (LISTS.includes(kind) && line.textContent.trim() === "") { // Enter on an empty item ends the list
      if (Number(level) > 0) setKind(line, kind, { level: Number(level) - 1 });
      else setKind(line, "p");
      return touch();
    }
    const rest = document.createRange();
    rest.setStart(r.startContainer, r.startOffset);
    rest.setEnd(line, line.childNodes.length);
    const next = el("div", { class: "line" }, ...rest.extractContents().childNodes);
    setKind(next, LISTS.includes(kind) ? kind : "p", { level: Number(level) });
    for (const l of [line, next]) if (l.textContent === "") l.replaceChildren(el("br"));
    line.after(next);
    place({ line: lines().indexOf(next), offset: 0 });
    next.scrollIntoView({ block: "nearest" });
    touch();
  }

  function paste(text) {
    if (!text.includes("\n")) return document.execCommand("insertText", false, text);
    clear();
    const r = range();
    const line = r && lineAt(r.startContainer);
    if (!line) return;
    const rest = document.createRange();
    rest.setStart(r.startContainer, r.startOffset);
    rest.setEnd(line, line.childNodes.length);
    const after = [...rest.extractContents().childNodes];
    const [first, ...more] = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
    const from = line.textContent === "" ? lineOf(first) : line;
    if (from === line) line.append(...inline(first));
    else line.replaceWith(from);
    const added = more.map(lineOf);
    from.after(...added);
    const last = added.at(-1) ?? from;
    const offset = last.textContent.length;
    if (after.some((n) => n.textContent !== "")) last.append(...after);
    place({ line: lines().indexOf(last), offset });
    touch();
  }

  // "- ", "# ", "1. " and "[] " at the start of a line turn it into what they mean.
  function typedMark() {
    const r = range();
    const line = r?.collapsed ? lineAt(r.startContainer) : null;
    if (!line || !["p", "bullet"].includes(line.dataset.kind)) return;
    const [all, head, bullet, , box] = TYPED.exec(line.textContent.replaceAll("\u00a0", " ")) ?? [];
    if (all === undefined || (line.dataset.kind === "bullet" && !box)) return;
    const { offset } = caret();
    fillLine(line, textOf(line).slice(all.length));
    setKind(line, head ? `h${head.length}` : box ? "check" : bullet ? "bullet" : "number", { done: /x/i.test(box ?? "") });
    place({ line: lines().indexOf(line), offset: Math.max(0, offset - all.length) });
  }

  const format = (what) => {
    document.execCommand("styleWithCSS", false, "false");
    document.execCommand(what);
    touch();
  };
  const act = { bold: () => format("bold"), italic: () => format("italic"), heading: () => kindTo("h2"), check: () => kindTo("check"), bullet: () => kindTo("bullet"), number: () => kindTo("number"), undo: () => travel(-1), redo: () => travel(1) };

  node.addEventListener("input", (event) => {
    const ev = /** @type {InputEvent} */ (event);
    if (ev.isComposing) return;
    tidy();
    if (ev.inputType === "insertText") typedMark();
    touch(true);
  });
  node.addEventListener("compositionend", () => touch(true));
  node.addEventListener("beforeinput", (ev) => { // from a menu, or a phone's keyboard
    const own = { historyUndo: act.undo, historyRedo: act.redo, insertParagraph: enter, insertLineBreak: enter }[ev.inputType];
    if (!own) return;
    ev.preventDefault();
    own();
  });
  node.addEventListener("paste", (ev) => {
    ev.preventDefault();
    paste(ev.clipboardData.getData("text/plain"));
  });
  const toClipboard = (ev) => {
    const some = chosen();
    if (some.length < 2) return false;
    ev.preventDefault();
    // Only what is marked: the first and the last line may be there in part.
    const part = /** @type {HTMLElement[]} */ ([...range().cloneContents().children]).slice(0, some.length);
    ev.clipboardData.setData("text/plain", markdownOf(part));
    return true;
  };
  node.addEventListener("copy", toClipboard);
  node.addEventListener("cut", (ev) => {
    if (!toClipboard(ev)) return;
    clear();
    touch();
  });
  node.addEventListener("drop", (ev) => ev.preventDefault());
  node.addEventListener("click", (ev) => {
    const line = lineAt(ev.target);
    if (line?.dataset.kind === "check" && ev.clientX < line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft)) toggleDone(line);
  });
  node.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    const mod = ev.ctrlKey || ev.metaKey;
    const [line] = chosen();
    const inList = LISTS.includes(line?.dataset.kind);
    const level = Number(line?.dataset.level ?? 0);
    const own = mod && ev.code === "KeyB" ? act.bold : mod && ev.code === "KeyI" ? act.italic : mod && ev.code === "KeyZ" ? (ev.shiftKey ? act.redo : act.undo) : mod && ev.code === "KeyY" ? act.redo :
      mod && ev.key === "Enter" && line?.dataset.kind === "check" ? () => toggleDone(line) : ev.key === "Enter" ? enter :
      ev.key === "Tab" && inList ? () => {
        for (const l of chosen()) if (LISTS.includes(l.dataset.kind)) setKind(l, l.dataset.kind, { level: Math.min(MAX_LEVEL, Math.max(0, Number(l.dataset.level ?? 0) + (ev.shiftKey ? -1 : 1))), done: l.dataset.done === "" });
        touch();
      } : ev.key === "Backspace" && range()?.collapsed && line && line.dataset.kind !== "p" && caret().offset === 0 ? () => {
        if (level > 0) setKind(line, line.dataset.kind, { level: level - 1, done: line.dataset.done === "" });
        else setKind(line, "p");
        touch();
      } : null;
    if (own) {
      ev.preventDefault();
      own();
    }
    if (own || (!mod && !ev.altKey && ev.key !== "Escape")) ev.stopPropagation(); // typing is not a shortcut of the app
  });

  return {
    node, get, set, do: (what) => {
      if (!range()) {
        node.focus();
        place({ line: lines().length, offset: Infinity });
      }
      act[what]();
    },
    state: () => {
      const some = chosen();
      const all = (kind) => some.length > 0 && some.every((l) => l.dataset.kind === kind);
      return range() === null ? {} : { bold: !some.some((l) => /^h/.test(l.dataset.kind)) && document.queryCommandState("bold"), italic: document.queryCommandState("italic"), heading: some.length > 0 && some.every((l) => /^h/.test(l.dataset.kind)), check: all("check"), bullet: all("bullet"), number: all("number") };
    },
    /** what the caret or the selection is on, without its marks */
    words: () => chosen().map((l) => l.textContent.trim()).filter(Boolean).join("\n"),
  };
}
