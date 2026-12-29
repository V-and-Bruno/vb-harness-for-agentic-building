// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// What the harness can tell about a page without a model: its shape, its links and pictures, and whether the files and commands it names are
// in the project. It says what is right too: a writer who only hears about faults writes worse.

export interface PageCheck { /** what must change, in words for the writer */ faults: string[]; /** names that are nowhere in the project */ unknown: string[]; good: string[] }
export interface Known { pages: ReadonlySet<string>; pictures: ReadonlySet<string>; files: readonly string[]; /** everything the writer was shown */ shown: string }

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const PATHLIKE = /^(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.[\]-]+)*(?:\/|\.(?:[cm]?[jt]sx?|json|md|mdx|astro|vue|svelte|css|scss|html|ya?ml|toml|py|rb|php|go|rs|java|kt|cs|sh|ps1|sql|env|lock|txt|svg|png))$/;
const RUNS = /\b(?:npm|pnpm|yarn|bun)\s+run\s+([\w:.-]+)/g;

/** @returns a page without its wrapping: a fence around all of it, front matter, and the heading the site shows by itself */
export function tidyPage(text: string): string {
  let out = text.replaceAll("\r\n", "\n").trim();
  const whole = /^(`{3,}|~{3,})(?:markdown|md)?[ \t]*\n([^]*)\n\1$/.exec(out);
  // Only when the fence at the end is the one from the start.
  if (whole !== null && (whole[2]!.match(new RegExp(`^${whole[1]}`, "gm")) ?? []).length % 2 === 0) out = whole[2]!.trim();
  out = out.replace(/^---\n[^]*?\n---\n/, "").trim();
  return out.replace(/^#\s+[^\n]*\n+/, "").trim();
}

/** The text of a page outside its code blocks, line by line. */
function prose(page: string): { lines: string[]; code: string[]; isOpen: boolean } {
  const [lines, code]: [string[], string[]] = [[], []];
  let fence: string | null = null;
  for (const l of page.split("\n")) {
    const mark = FENCE.exec(l)?.[1];
    if (fence === null && mark !== undefined) fence = mark;
    else if (fence !== null && mark !== undefined && mark[0] === fence[0] && mark.length >= fence.length && /^\s*[`~]+\s*$/.test(l)) fence = null;
    else (fence === null ? lines : code).push(l);
  }
  return { lines, code, isOpen: fence !== null };
}

export function checkPage(page: string, known: Known): PageCheck {
  const { lines, code, isOpen } = prose(page);
  const text = lines.join("\n");
  const [faults, good]: [string[], string[]] = [[], []];
  if (page.length < 160) faults.push("The page is almost empty. Write what the reader needs, in a few short sections.");
  if (isOpen) faults.push("A code block is never closed: end it with ``` on its own line.");
  const open = text.replace(/`[^`\n]+`/g, "");
  // A remark to whoever asked, printed for every reader.
  if (/(?:^|\n)\W*(?:notes? (?:for|to) (?:you|the (?:user|editor|reviewer))\b|here is the (?:page|rewritten)|let me know if|if you(?:'d| would) like me to)|\byour brief\b|\btell me and I/i.test(open)) faults.push("Part of this speaks to me, not to the reader: leave that out.");
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim());
  const pictures = [...open.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]!);
  const links = [...open.matchAll(/(?<!!)\[[^\]]+\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]!).filter((u) => !/^(?:https?:|mailto:|#)/i.test(u));
  const lostLinks = links.filter((u) => !known.pages.has(u.split("#")[0]!.replace(/^(?:\.{0,2}\/)+/, "").replace(/(?:index)?\.mdx?$/, "").replace(/\/$/, "") || "index"));
  const lostPictures = pictures.filter((p) => !known.pictures.has(p));
  if (lostLinks.length > 0) faults.push(`These links lead to no page: ${list(lostLinks)}. The pages are: ${list([...known.pages].filter((p) => p !== "index"))}.`);
  if (lostPictures.length > 0) faults.push(`These pictures do not exist: ${list(lostPictures)}. ${known.pictures.size === 0 ? "There are no pictures: leave them out." : `There are: ${list([...known.pictures])}.`}`);
  const isKnown = (name: string): boolean => {
    const path = name.replace(/^(?:\.{0,2}\/)+/, "").replace(/\/$/, "");
    return path === "" || known.shown.includes(path) || known.files.some((f) => f === path || f.endsWith(`/${path}`) || f.startsWith(`${path}/`) || f.includes(`/${path}/`));
  };
  const runs = [...[...spans, ...code].join("\n").matchAll(RUNS)].filter(([, script]) => !new RegExp(`"${script!.replace(/[.]/g, "\\.")}"\\s*:`).test(known.shown)).map(([all]) => all);
  const paths = spans.filter((s) => PATHLIKE.test(s) && !isKnown(s));
  const unknown = [...new Set([...paths, ...runs])].slice(0, 12);
  if (unknown.length > 0) faults.push(`I cannot find these in the project: ${list(unknown)}. Use the real names from the files, or leave them out. If the reader is to make such a file, say so.`);
  if (links.length > lostLinks.length) good.push("the links work");
  if (spans.some((s) => PATHLIKE.test(s)) && paths.length === 0) good.push("every file it names is real");
  if (code.length > 0 && !isOpen) good.push("it shows real code");
  return { faults, unknown, good };
}

const list = (all: readonly string[]): string => [...new Set(all)].slice(0, 12).map((s) => `\`${s.slice(0, 80)}\``).join(", ");
