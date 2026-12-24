// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

/** @returns at most max characters of text, never ending in half of a surrogate pair */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** @returns text with a-z turned into A-Z; every other character unchanged */
export function asciiUpcase(text: string): string {
  return text.replace(/[a-z]+/g, (s) => s.toUpperCase());
}

/** @returns text with its first character upper-cased if it is a-z and the rest lower-cased (A-Z only) */
export function asciiCapitalize(text: string): string {
  return asciiUpcase(text.slice(0, 1)) + text.slice(1).replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

/** @returns whether two names (headers, environment variables, path parts) match when A-Z and a-z are the same */
export function sameName(left: string, right: string): boolean {
  return left.length === right.length && asciiUpcase(left) === asciiUpcase(right);
}

/** @returns "1 task", "2 tasks" */
export function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** @returns UTC time without milliseconds, e.g. "2026-10-15T12:04:37Z" */
export function isoSeconds(time: Date): string {
  return `${time.toISOString().slice(0, 19)}Z`;
}

/** @returns local date parts: { date: "2026-10-15", compact: "20261015-120437" } */
export function localStamp(time: Date): { date: string; compact: string } {
  const p = (n: number): string => String(n).padStart(2, "0");
  const [y, m, d] = [String(time.getFullYear()), p(time.getMonth() + 1), p(time.getDate())];
  return { date: `${y}-${m}-${d}`, compact: `${y}${m}${d}-${p(time.getHours())}${p(time.getMinutes())}${p(time.getSeconds())}` };
}

/** @returns the lines of text without their line endings; "" has none, and a final newline adds no empty line */
export function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
