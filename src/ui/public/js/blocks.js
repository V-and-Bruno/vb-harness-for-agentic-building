// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// What a piece of Markdown consists of, as data: markdown.js draws it. It follows what models write, not every rule of
// Markdown: a star between numbers or letters is a star, so "2*3*4" stays what it is.

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TICK = /^\[([ xX])\]\s+/;
const MAX_DEPTH = 8;

/**
 * @typedef {{type: "code", lang: string, code: string} | {type: "heading", level: number, text: string} | {type: "text", text: string} | {type: "rule"} | {type: "quote", blocks: Block[]}
 *   | {type: "table", head: string[], rows: string[][], right: boolean[]} | {type: "list", start: number | null, items: {tick: boolean | null, blocks: Block[]}[]}} Block
 */

const widthOf = (line) => /^\s*/.exec(line)?.[0].replaceAll("\t", "    ").length ?? 0;
/** @returns the line with up to that much space taken off its start */
function dedent(line, by) {
  const text = line.replace(/^\s*/, (space) => space.replaceAll("\t", "    "));
  return text.slice(Math.min(by, widthOf(text)));
}
const cells = (row) => row.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/).map((c) => c.trim());
const isTable = (line, next) => line.includes("|") && next.includes("-") && TABLE_RULE.test(next) && cells(line).length === cells(next).length && (next.includes("|") || /^\s*\|/.test(line));

/** @returns {Block[]} */
export function blocksOf(text, depth = 0) {
  const lines = String(text ?? "").replaceAll("\r\n", "\n").split("\n");
  /** @type {Block[]} */
  const out = [];
  let para = [];
  let i = 0;
  const flush = () => {
    if (para.length > 0) out.push({ type: "text", text: para.map((l, n) => (n === para.length - 1 ? l.trim() : `${l.trim()}${/ {2,}$/.test(l) ? "\n" : " "}`)).join("") });
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (fence) {
      flush();
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith(fence[2]); i += 1) code.push(dedent(lines[i], fence[1].length));
      i += 1;
      out.push({ type: "code", lang: fence[3], code: code.join("\n") });
    } else if (heading) {
      flush();
      out.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
    } else if (RULE.test(line)) {
      flush();
      out.push({ type: "rule" });
      i += 1;
    } else if (/^\s{0,3}>/.test(line) && depth < MAX_DEPTH) {
      flush();
      const inside = [];
      for (; /^\s{0,3}>/.test(lines[i] ?? ""); i += 1) inside.push(lines[i].replace(/^\s{0,3}> ?/, ""));
      out.push({ type: "quote", blocks: blocksOf(inside.join("\n"), depth + 1) });
    } else if (isTable(line, lines[i + 1] ?? "")) {
      flush();
      const right = cells(lines[i + 1]).map((c) => /^-+:$/.test(c));
      const rows = [];
      for (i += 2; (lines[i] ?? "").includes("|"); i += 1) rows.push(cells(lines[i]));
      out.push({ type: "table", head: cells(line), rows, right });
    } else if (ITEM.test(line) && depth < MAX_DEPTH) {
      flush();
      i = list(lines, i, depth, out);
    } else {
      if (line.trim() === "") flush();
      else para.push(line);
      i += 1;
    }
  }
  flush();
  return out;
}

function fullAfter(lines, i) {
  for (let n = i + 1; n < lines.length; n += 1) if (lines[n].trim() !== "") return n;
  return -1;
}

// One list with what is inside its items. @returns the line after it
function list(lines, from, depth, out) {
  const [, space = "", mark = "-"] = ITEM.exec(lines[from]) ?? [];
  const at = widthOf(space);
  const isOrdered = /\d/.test(mark);
  const items = [];
  let i = from;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || RULE.test(lines[i]) || /\d/.test(m[2]) !== isOrdered || widthOf(m[1]) > at + 1 || widthOf(m[1]) < at - 1) break;
    const inside = [m[3]];
    const room = widthOf(m[1]) + m[2].length + 1;
    for (i += 1; i < lines.length; i += 1) {
      if (lines[i].trim() === "") {
        // An empty line ends the item, unless what follows is still inside it.
        const next = fullAfter(lines, i);
        if (next < 0 || widthOf(lines[next]) < at + 2) break;
        inside.push("");
      } else if (widthOf(lines[i]) >= at + 2) inside.push(dedent(lines[i], room));
      else break;
    }
    const tick = TICK.exec(inside[0]);
    if (tick) inside[0] = inside[0].slice(tick[0].length);
    items.push({ tick: tick ? tick[1] !== " " : null, blocks: blocksOf(inside.join("\n"), depth + 1) });
    // Items with an empty line between them are one list.
    if ((lines[i] ?? "").trim() === "") {
      const next = fullAfter(lines, i);
      const after = next < 0 ? null : ITEM.exec(lines[next]);
      if (after && !RULE.test(lines[next]) && /\d/.test(after[2]) === isOrdered && Math.abs(widthOf(after[1]) - at) <= 1) i = next;
    }
  }
  out.push({ type: "list", start: isOrdered ? parseInt(mark, 10) : null, items });
  return i;
}

const INLINE = new RegExp([
  /\\([*_`|~])/, // a mark that is meant as itself
  /(`+)(?!`)(.+?)(?<!`)\2(?!`)/,
  /(?<![A-Za-z0-9*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/,
  /(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/,
  /~~(?=\S)(.+?)(?<=\S)~~/,
  /(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/,
  /(?<!\w)_(?![\s_])(.+?)(?<![\s_])_(?!\w)/,
  /!?\[([^\]\n]+)\]\(([^)\s]+)\)/,
  /(https?:\/\/[^\s<>\]"']+)/,
].map((r) => r.source).join("|"), "g");

function trimUrl(raw) {
  let url = raw;
  while (/[.,;:!?*_~]$/.test(url) || (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))) url = url.slice(0, -1);
  return url;
}

/** @typedef {string | {type: "code", text: string} | {type: "strong" | "em" | "s", inside: Inline[]} | {type: "link", text: string, url: string} | {type: "break"}} Inline */

/** @returns {Inline[]} the words of one paragraph, with their marks */
export function inlineOf(text, depth = 0) {
  /** @type {Inline[]} */
  const out = [];
  const plain = (s) => {
    s.replace(/&(lt|gt|amp|quot|nbsp|#39);/g, (all, e) => ({ lt: "<", gt: ">", amp: "&", quot: "\"", nbsp: " ", "#39": "'" })[e] ?? all).split("\n").forEach((part, n) => {
      if (n > 0) out.push({ type: "break" });
      if (part === "") return;
      if (typeof out.at(-1) === "string") out[out.length - 1] += part;
      else out.push(part);
    });
  };
  if (depth >= MAX_DEPTH) return [text];
  INLINE.lastIndex = 0;
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    plain(text.slice(last, m.index));
    const [all, meant, , code, strong, strong2, struck, em, em2, label, url, bare] = m;
    last = m.index + all.length;
    if (meant !== undefined) plain(meant);
    else if (code !== undefined) out.push({ type: "code", text: code.includes("`") ? code.trim() : code });
    else if (strong !== undefined || strong2 !== undefined) out.push({ type: "strong", inside: inlineOf(strong ?? strong2, depth + 1) });
    else if (struck !== undefined) out.push({ type: "s", inside: inlineOf(struck, depth + 1) });
    else if (em !== undefined || em2 !== undefined) out.push({ type: "em", inside: inlineOf(em ?? em2, depth + 1) });
    else if (url !== undefined) out.push({ type: "link", text: label, url });
    else if (bare !== undefined) {
      const short = trimUrl(bare);
      out.push({ type: "link", text: short, url: short });
      plain(bare.slice(short.length));
    }
  }
  plain(text.slice(last));
  return out;
}
