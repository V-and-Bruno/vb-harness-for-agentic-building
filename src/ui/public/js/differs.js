// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

/** The lines that differ: what stays at both ends is cut to two lines around them. */
export function differs(before, after) {
  const [a, b] = [before === null ? [] : before.split(/\r?\n/), after.replace(/\r?\n$/, "").split(/\r?\n/)];
  if (before === null) return b.map((text) => ({ sign: "+", text }));
  if (a.at(-1) === "") a.pop();
  let [start, end] = [0, 0];
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start += 1;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const same = (text) => ({ sign: " ", text });
  return [...a.slice(Math.max(0, start - 2), start).map(same), ...a.slice(start, a.length - end).map((text) => ({ sign: "−", text })), ...b.slice(start, b.length - end).map((text) => ({ sign: "+", text })), ...a.slice(a.length - end, a.length - end + 2).map(same)];
}
