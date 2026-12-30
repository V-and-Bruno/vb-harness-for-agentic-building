// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The task lists on the Taskmaster page. A list is a "# Heading" with everything below it, up to the next one.

const HEAD = /^#\s+(.*?)\s*$/;
const nameAt = (line) => HEAD.exec(line)?.[1] ?? "";

/** @returns the names of the lists, in the order of the page */
export const listNames = (text) => [...new Set(text.split("\n").map(nameAt).filter(Boolean))];

/**
 * One list, cut out of the page, so that it can be edited by itself and nothing else changes.
 * @returns {{isNew: boolean, body: string, whole: (body: string) => string}} whole(body) is the page with that body in the list; a list that is not there yet comes last
 */
export function cutList(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => nameAt(l) === name);
  if (at < 0) return { isNew: true, body: "", whole: (body) => `${text.trimEnd() === "" ? "" : `${text.trimEnd()}\n\n`}# ${name}\n${body}` };
  const next = lines.findIndex((l, i) => i > at && nameAt(l) !== "");
  const head = lines.slice(0, at + 1).join("\n");
  const tail = next < 0 ? null : lines.slice(next).join("\n");
  const body = lines.slice(at + 1, next < 0 ? undefined : next).join("\n").trimEnd();
  return { isNew: false, body, whole: (now) => `${head}\n${now}${tail === null ? "" : `${now.endsWith("\n") || now === "" ? "" : "\n"}\n${tail}`}` };
}

/** @returns the name, or with a number when the page has a list called that */
export function freeName(text, wanted) {
  const name = wanted.replace(/\s+/g, " ").trim() || "New list";
  const taken = listNames(text);
  let free = name;
  for (let n = 2; taken.includes(free); n += 1) free = `${name} ${n}`;
  return free;
}

/** @returns the page with the list called something else */
export const renameList = (text, name, now) => text.split("\n").map((l) => (nameAt(l) === name ? `# ${now}` : l)).join("\n");

/**
 * @param at the number of the line when it was shown: another tick may have moved it since
 * @returns the lines with that ticket done, below the open ones beside it; the same lines when it is not there any more
 */
export function tickOff(lines, text, at) {
  const [i] = lines.flatMap((l, n) => (l === text ? [n] : [])).sort((a, b) => Math.abs(a - at) - Math.abs(b - at));
  if (i === undefined) return lines;
  let end = i;
  while (end + 1 < lines.length && /^\s*[-*] \[[ xX]\]/.test(lines[end + 1])) end += 1;
  const next = lines.toSpliced(i, 1);
  next.splice(end, 0, text.replace("[ ]", "[x]"));
  return next;
}

/** @returns the page without that list and what is below it */
export function dropList(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => nameAt(l) === name);
  if (at < 0) return text;
  const next = lines.findIndex((l, i) => i > at && nameAt(l) !== "");
  const before = lines.slice(0, at).join("\n").trimEnd();
  const after = next < 0 ? "" : lines.slice(next).join("\n");
  return before === "" || after === "" ? before || after : `${before}\n\n${after}`;
}

/** @returns the name as a tab shows it: about 20 characters */
export function shortName(name) {
  const all = [...name];
  return all.length <= 20 ? name : `${all.slice(0, 20).join("").trimEnd().replace(/[.…]+$/, "")}…`;
}
