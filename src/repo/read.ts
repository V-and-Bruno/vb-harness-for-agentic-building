// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

/** Files larger than this are not opened for a model. */
export const READ_FILE_BYTES = 2 * 1024 * 1024;
const LINE_BYTES = 2000;
export const READ_OUTPUT_BYTES = 32 * 1024;

/**
 * Lines for a model, numbered, with long lines and long results cut: one minified line must not fill the context.
 * @param from 1-based, within the file
 * @param to last line wanted
 * @returns the rows shown and the number of the last one
 */
export function numberedRange(lines: readonly string[], from: number, to: number): { rows: string[]; last: number } {
  const rows: string[] = [];
  let bytes = 0;
  for (let n = from; n <= Math.min(to, lines.length); n += 1) {
    const line = Buffer.from((lines[n - 1] ?? "").replace(/\r$/, ""));
    const shown = line.length > LINE_BYTES ? `${line.subarray(0, LINE_BYTES).toString("utf8").replace(/\uFFFD+$/, "")}... (line truncated at ${LINE_BYTES} bytes)` : line.toString("utf8");
    const row = `${String(n).padStart(5)}  ${shown}`;
    bytes += Buffer.byteLength(row) + 1;
    if (rows.length > 0 && bytes > READ_OUTPUT_BYTES) break;
    rows.push(row);
  }
  return { rows, last: from + rows.length - 1 };
}
