// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

/** One diff line. kind "@" is a hunk header; newLine and oldLine are file line numbers. */
export interface DiffLine { kind: "+" | "-" | " " | "@"; text: string; oldLine: number | null; newLine: number | null }

export interface DiffFile {
  path: string;
  /** set when it differs from path (a rename), or as the diff gives it */
  oldPath: string | null;
  lines: DiffLine[];
  binary: boolean;
  added: boolean;
  deleted: boolean;
  /** lines left out to fit a prompt */
  truncated: number;
}

/** @returns the lines of a file without hunk headers */
export function codeLines(file: DiffFile): DiffLine[] {
  return file.lines.filter((l) => l.kind !== "@");
}

/** @returns the line's number in the new file, or in the old one for a deleted line */
export function lineNumber(line: DiffLine): number {
  return line.newLine ?? line.oldLine ?? 0;
}

/** Parse git diff output, with a line number on every line. */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  // Line numbers, and the lines the current hunk still has: a "--- a/x" inside a hunk is a deleted line, not a header.
  let [oldLine, newLine, oldLeft, newLeft] = [0, 0, 0, 0];
  for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (!inHunk && raw.startsWith("diff --git ")) {
      const path = samePath(raw.slice(11)) ?? /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(raw)?.[2] ?? raw.slice(11);
      cur = { path, oldPath: null, lines: [], binary: false, added: false, deleted: false, truncated: 0 };
      files.push(cur);
    } else if (cur === undefined) continue;
    else if (!inHunk && raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      [oldLine, oldLeft, newLine, newLeft] = m ? [Number(m[1]), Number(m[2] ?? 1), Number(m[3]), Number(m[4] ?? 1)] : [0, 0, 0, 0];
      cur.lines.push({ kind: "@", text: raw, oldLine: null, newLine: null });
    } else if (cur.lines.length === 0) readHeader(cur, raw);
    else if (raw.startsWith("+")) {
      cur.lines.push({ kind: "+", text: raw.slice(1), oldLine: null, newLine: newLine++ });
      newLeft -= 1;
    } else if (raw.startsWith("-")) {
      cur.lines.push({ kind: "-", text: raw.slice(1), oldLine: oldLine++, newLine: null });
      oldLeft -= 1;
    } else if (raw.startsWith(" ") || (raw === "" && inHunk)) {
      cur.lines.push({ kind: " ", text: raw.slice(1), oldLine: oldLine++, newLine: newLine++ });
      oldLeft -= 1;
      newLeft -= 1;
    } else if (/^(?:Binary files|GIT binary patch)/.test(raw)) cur.binary = true;
  }
  return files;
}

// "a/x b/x" names one path twice, and the path itself may hold " b/": so compare the two halves instead of searching.
// @returns the path, or null when the halves differ (a rename)
function samePath(names: string): string | null {
  const half = (names.length - 1) / 2;
  const [a, b] = [names.slice(0, half), names.slice(half + 1)].map((n) => n.replace(/^"(.*)"$/, "$1"));
  return names[half] === " " && a?.startsWith("a/") && b?.startsWith("b/") && a.slice(2) === b.slice(2) ? a.slice(2) : null;
}

function readHeader(cur: DiffFile, raw: string): void {
  const unquote = (p: string): string => p.trim().replace(/^"|"$/g, "");
  const side = (p: string): string | null => (p.trim() === "/dev/null" ? null : unquote(p).replace(/^[ab]\//, ""));
  if (raw.startsWith("+++ ")) cur.path = side(raw.slice(4)) ?? cur.path;
  else if (raw.startsWith("--- ")) cur.oldPath = side(raw.slice(4));
  else if (raw.startsWith("rename from ")) cur.oldPath = unquote(raw.slice(12));
  else if (raw.startsWith("rename to ")) cur.path = unquote(raw.slice(10));
  else if (raw.startsWith("deleted file mode")) cur.deleted = true;
  else if (raw.startsWith("new file mode")) cur.added = true;
  else if (/^(?:Binary files|GIT binary patch)/.test(raw)) cur.binary = true;
}
