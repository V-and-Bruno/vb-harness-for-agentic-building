// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { type DiffFile, type DiffLine, codeLines, lineNumber, parseDiff } from "../repo/diff.ts";
import { skipReason } from "../repo/filters.ts";

export interface Chunk { files: DiffFile[]; text: string }
/** A diff packed for prompts. skipped and omitted: [path, reason] pairs. */
export interface Prepared { chunks: Chunk[]; skipped: [string, string][]; omitted: [string, string][] }

const DOC_EXT = /\.(?:md|mdx|txt|rst)$/i;
const SOURCE_EXT = /\.(?:astro|[cm]?[jt]sx?|rb|erb|py|go|rs|java|kt|php|vue|svelte|sql|sh|ps1)$/i;
const MAX_LINE = 1000;

/** @returns why a file of a diff is not reviewed, or null */
export function whyNotReviewed(file: DiffFile): string | null {
  if (file.binary) return "binary";
  const reason = skipReason(file.path);
  if (reason !== null) return reason;
  if (file.deleted) return "deleted";
  if (file.lines.length === 0) return "no textual changes";
  const sizes = codeLines(file).map((l) => l.text.length);
  const long = sizes.filter((n) => n > MAX_LINE).length;
  const minified = long > 0 && (sizes.reduce((a, b) => a + b, 0) / sizes.length > 500 || long / sizes.length >= 0.2 || Math.max(...sizes) > MAX_LINE * 4);
  return minified ? "minified (very long lines)" : null;
}

/** @returns a line as the model sees it: the new-file number (the old one on deleted lines) first */
export function renderLine(line: DiffLine): string {
  return line.kind === "@" ? line.text : `${String(lineNumber(line)).padStart(5)} ${line.kind}${line.text}`;
}

export function renderFile(file: DiffFile): string {
  const status = file.added ? " (new file)" : file.oldPath !== null && file.oldPath !== file.path ? ` (renamed from ${file.oldPath})` : "";
  const cut = file.truncated > 0 ? [`... [truncated: ${file.truncated} more diff lines of this file were not shown]`] : [];
  return [`### FILE: ${file.path}${status}`, ...file.lines.map(renderLine), ...cut].join("\n");
}

/** Filter and pack a diff into chunks: source first, then config and data, prose last. */
export function prepareDiff(diff: string, { maxLines, maxChars, maxChunks }: { maxLines: number; maxChars: number; maxChunks: number }): Prepared {
  const skipped: [string, string][] = [];
  const omitted: [string, string][] = [];
  const files = parseDiff(diff).filter((f) => {
    const reason = whyNotReviewed(f);
    if (reason !== null) skipped.push([f.path, reason]);
    return reason === null;
  });
  const tier = (path: string): number => (DOC_EXT.test(path) ? 2 : SOURCE_EXT.test(path) ? 0 : 1);
  const chunks: { files: DiffFile[]; parts: string[]; lines: number; chars: number }[] = [];
  for (const whole of files.sort((a, b) => tier(a.path) - tier(b.path))) {
    const file = truncated(whole, maxLines, maxChars);
    const text = renderFile(file);
    const lines = text.split("\n").length;
    let cur = chunks.at(-1);
    if (cur === undefined || cur.lines + lines > maxLines || cur.chars + text.length + 1 > maxChars) {
      if (chunks.length >= maxChunks) {
        omitted.push([file.path, "size cap (max chunks reached)"]);
        continue;
      }
      chunks.push((cur = { files: [], parts: [], lines: 0, chars: 0 }));
    }
    cur.files.push(file);
    cur.parts.push(text);
    cur.lines += lines;
    cur.chars += text.length + 1;
  }
  return { chunks: chunks.map((c) => ({ files: c.files, text: c.parts.join("\n") })), skipped, omitted };
}

function truncated(file: DiffFile, maxLines: number, maxChars: number): DiffFile {
  const text = renderFile(file);
  if (text.length <= maxChars && text.split("\n").length <= maxLines) return file;
  let chars = 200; // room for the heading and the truncation note
  let kept = 0;
  for (const line of file.lines) {
    chars += renderLine(line).length + 1;
    if (kept + 3 >= maxLines || chars > maxChars) break;
    kept += 1;
  }
  return { ...file, lines: file.lines.slice(0, kept), truncated: file.lines.length - kept };
}
