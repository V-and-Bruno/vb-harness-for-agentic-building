// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// A page that two sides changed at once: the user while typing, and a model or another window.

function changed(base, now) {
  let from = 0;
  while (from < base.length && from < now.length && base[from] === now[from]) from += 1;
  let same = 0;
  while (same < base.length - from && same < now.length - from && base[base.length - 1 - same] === now[now.length - 1 - same]) same += 1;
  return { from, to: base.length - same, lines: now.slice(from, now.length - same) };
}
const linesOf = (text) => (text === "" ? [] : text.split("\n"));

/** @returns the page with both changes, or null when both changed the same lines */
export function merge(base, mine, theirs) {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const lines = linesOf(base);
  const [a, b] = [changed(lines, linesOf(theirs)), changed(lines, linesOf(mine))];
  const [first, last] = a.to <= b.from ? [a, b] : b.to <= a.from ? [b, a] : [];
  if (!first) return null;
  return [...lines.slice(0, first.from), ...first.lines, ...lines.slice(first.to, last.from), ...last.lines, ...lines.slice(last.to)].join("\n");
}

/** @returns where a line of the old page is on the new one */
export function movedLine(old, now, line) {
  const c = changed(linesOf(old), linesOf(now));
  return line < c.from ? line : line >= c.to ? line + c.lines.length - (c.to - c.from) : Math.min(line, c.from + Math.max(0, c.lines.length - 1));
}
