// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { ParseError, PathError } from "../errors.ts";
import { basename, isDir, isFile, writeAtomic } from "../fsx.ts";
import * as parse from "../parse.ts";
import type { Json } from "../parse.ts";
import { OUTSIDE, normalizePath, normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";

const OPS = ["create", "replace", "delete"] as const;

/** One file edit from a model (DESIGN.md 5.4 step 2). */
export type Edit =
  | { op: "create"; path: string; content: string }
  | { op: "replace"; path: string; search: string; replace: string }
  | { op: "delete"; path: string };

/** The implementer's reply: edits, test edits and untrusted notes. */
export interface EditSet { edits: Edit[]; tests: Edit[]; notes: string }

const TEXT = { type: "string" };
const KEYS = { create: ["op", "path", "content"], replace: ["op", "path", "search", "replace"], delete: ["op", "path"] } as const;
// One shape per operation, so a server that follows the schema cannot mix up their keys.
const EDIT_SCHEMA: Json = {
  anyOf: OPS.map((op) => ({
    type: "object", required: KEYS[op], additionalProperties: false,
    properties: Object.fromEntries(KEYS[op].map((key) => [key, key === "op" ? { type: "string", enum: [op] } : TEXT])),
  })),
};
/** JSON schema of the implementer's and fixer's reply, sent to the server or put into the prompt. */
export const EDIT_SET_SCHEMA: Json = {
  type: "object", required: ["edits"],
  properties: { edits: { type: "array", items: EDIT_SCHEMA }, tests: { type: "array", items: EDIT_SCHEMA }, notes: TEXT },
};

/**
 * @param allowEmpty for a retry that kept valid edits, where an empty reply drops the refused ones
 * @throws ParseError with the exact path, e.g. "edits[1].search: expected non-empty string, got nothing"
 */
export function parseEditSet(raw: unknown, allowEmpty = false): EditSet {
  const h = parse.object(raw, "reply");
  parse.knownKeys(h, ["edits", "tests", "notes"], "");
  const list = (key: string, value: unknown): Edit[] => parse.array(value, key).map((e, i) => parseEdit(e, `${key}[${i}]`));
  const edits = list("edits", h["edits"]);
  const tests = list("tests", parse.field(h, "tests", []));
  const notes = h["notes"] ?? "";
  if (typeof notes !== "string") parse.fail("notes", "string", notes);
  if (!allowEmpty && edits.length + tests.length === 0) throw new ParseError("edits: the reply contains no edits");
  return { edits, tests, notes: notes as string };
}

function parseEdit(raw: unknown, at: string): Edit {
  const given = parse.object(raw, at);
  const op = parse.oneOf(given["op"], `${at}.op`, OPS);
  const h = op === "create" ? wholeFile(given) : given;
  parse.knownKeys(h, KEYS[op], at);
  const path = parse.str(h["path"], `${at}.path`);
  const text = (key: string): string => (typeof h[key] === "string" ? h[key] : parse.fail(`${at}.${key}`, "string", h[key]));
  if (op === "create") return { op, path, content: text("content") };
  if (op === "replace") return { op, path, replace: text("replace"), search: parse.str(h["search"], `${at}.search`) };
  return { op, path };
}

// Small models put a new file's text under "replace", or send the keys of a replacement along, empty or with the same text.
// With nothing to search for that has one meaning. Two different texts stay an error.
function wholeFile({ search, replace, ...rest }: Json): Json {
  if ((search ?? "") !== "") return { ...rest, search, ...(replace === undefined ? {} : { replace }) };
  const isSpare = (replace ?? "") === "" || replace === rest["content"];
  if (isSpare) return rest;
  return rest["content"] === undefined ? { ...rest, content: replace } : { ...rest, replace };
}

/** A refused edit, with a reason code from DESIGN.md 10.3 and a message for the model. */
export interface Rejection { edit: Edit; reason: string; message: string }

export interface ApplyResult {
  /** relative paths changed */
  written: string[];
  /** those that did not exist before */
  created: string[];
  rejections: Rejection[];
  /** when edits were refused: their files as the accepted edits left them (null: deleted), for the model's retry */
  staged: Map<string, string | null>;
}

export interface ApplyOptions {
  root: string;
  edits: readonly Edit[];
  /** the task's files.modify */
  modify: readonly string[];
  /** the task's files.create, plus test paths it may write */
  create: readonly string[];
  /** files it may only delete */
  remove?: readonly string[];
  protectedPaths?: readonly string[];
  rewriteMaxBytes?: number;
  /** files this task already created in an earlier attempt; it may write them whole again */
  own?: readonly string[];
}

interface Staged { rel: string; full: string; before: string | null; after: string | null; eol: string }
interface Allowed { write: Set<string>; modify: Set<string>; remove: Set<string>; own: Set<string>; rewriteMaxBytes: number }

/** Apply edits to the worktree, all or nothing (DESIGN.md 5.4 step 3): nothing is written unless every edit is accepted. */
export function applyEdits(o: ApplyOptions): ApplyResult {
  const { root, edits, protectedPaths = [], rewriteMaxBytes = 4096 } = o;
  // A declared path in normalized form; an invalid one declares nothing (plan checks report it).
  const declared = (list: readonly string[]): Set<string> => new Set(list.flatMap((p) => normalizedOrNull(p) ?? []));
  const modify = declared(o.modify);
  const write = new Set([...modify, ...declared(o.create)]);
  const allowed: Allowed = { write, modify, own: declared(o.own ?? []), rewriteMaxBytes, remove: new Set([...declared(o.remove ?? [])].filter((p) => !write.has(p))) };
  const files = new Map<string, Staged>();
  const rejections: Rejection[] = [];
  for (const edit of edits) {
    try {
      const rel = normalizePath(edit.path);
      const full = resolveInWorktree(root, rel, protectedPaths);
      const refused = undeclared(edit, rel, allowed) ?? stage(edit, files.get(rel) ?? load(rel, full, files), allowed);
      if (refused !== null) rejections.push({ edit, ...refused });
    } catch (error) {
      if (!(error instanceof PathError)) throw error;
      rejections.push({ edit, reason: error.reason, message: error.message });
    }
  }
  if (rejections.length > 0) {
    const refused = new Set(rejections.map((r) => normalizedOrNull(r.edit.path)));
    return { written: [], created: [], rejections, staged: new Map([...files.values()].filter((f) => refused.has(f.rel)).map((f) => [f.rel, f.after])) };
  }
  const changed = [...files.values()].filter((f) => f.before !== f.after);
  writeAll(changed, root, protectedPaths);
  const names = (list: Staged[]): string[] => list.map((f) => f.rel).sort();
  return { written: names(changed), created: names(changed.filter((f) => f.before === null)), rejections: [], staged: new Map() };
}

type Refusal = Omit<Rejection, "edit"> | null;

function undeclared(edit: Edit, rel: string, { write, remove }: Allowed): Refusal {
  if (write.has(rel) || (remove.has(rel) && edit.op === "delete")) return null;
  return { reason: "edit.undeclared_path", message: remove.has(rel)
    ? `${rel} is listed for deletion only (files.delete); delete it or leave it, do not change it`
    : `${rel} is not one of this task's files (${[...write, ...remove].join(", ")}); the plan must list it` };
}

function load(rel: string, full: string, files: Map<string, Staged>): Staged {
  if (isDir(full)) throw new PathError(`${basename(full)} is a directory`, OUTSIDE);
  let before: string | null = null;
  if (isFile(full)) {
    const data = fs.readFileSync(full);
    if (!isUtf8(data)) throw new PathError(`${basename(full)} is not valid UTF-8 text`, "edit.invalid_encoding");
    before = data.toString("utf8");
  }
  const file = { rel, full, before, after: before, eol: before?.includes("\r\n") ? "\r\n" : "\n" };
  files.set(rel, file);
  return file;
}

// Check one edit against the in-memory copy, and apply it there.
function stage(edit: Edit, f: Staged, allowed: Allowed): Refusal {
  if (edit.op === "create") return stageCreate(edit.content, f, allowed);
  if (f.after === null) return { reason: "edit.search_not_found", message: `${f.rel} does not exist` };
  if (edit.op === "delete") {
    f.after = null;
    return null;
  }
  // search must match exactly once; only line endings are normalized.
  // If a multi-line search misses only by a uniform leading-space shift (unique match), shift both search and replace by that delta.
  const [text, search] = [unix(f.after), unix(edit.search)];
  const found = occurrences(text, search);
  if (found.length === 0) {
    const shifted = reindentMatch(text, search, unix(edit.replace));
    if (shifted !== null) {
      f.after = withEol(shifted, f.eol);
      return null;
    }
    return { reason: "edit.search_not_found", message: `search text matched 0 times in ${f.rel}. Closest lines:\n${closestLines(text, search)}${missHint(text, search)}` };
  }
  if (found.length > 1) return { reason: "edit.search_ambiguous", message: `search text matched ${found.length} times in ${f.rel}; include more surrounding lines so it matches once` };
  const at = found[0] ?? 0;
  f.after = withEol(text.slice(0, at) + unix(edit.replace) + text.slice(at + search.length), f.eol);
  return null;
}

// A file this task created in an earlier attempt may be written whole again (a field run blocked a task on its own
// file). Any other existing file is refused unless it is small and in files.modify, so one task cannot overwrite a file
// another task created.
function stageCreate(content: string, f: Staged, { own, modify, rewriteMaxBytes }: Allowed): Refusal {
  if (f.after !== null && !own.has(f.rel)) {
    if (f.before === null) {
      return { reason: "edit.create_exists", message: `${f.rel} was already created by an earlier edit (duplicate create in this reply); send a single create edit with the final content` };
    }
    if (Buffer.byteLength(f.before) >= rewriteMaxBytes || !modify.has(f.rel)) {
      return { reason: "edit.create_exists", message: `${f.rel} already exists; use replace edits (whole-file rewrites are allowed only for files under ` +
        `${rewriteMaxBytes} bytes listed in files.modify)` };
    }
  }
  f.after = f.before === null ? content : withEol(unix(content), f.eol);
  return null;
}

const unix = (text: string): string => text.replaceAll("\r\n", "\n");
const withEol = (text: string, eol: string): string => (eol === "\n" ? text : text.replaceAll("\n", eol));

// If every non-blank line of a multi-line search matches a unique block shifted by one constant space count, apply that shift.
function reindentMatch(text: string, search: string, replace: string): string | null {
  const sLines = search.split("\n");
  const nonBlank = sLines.filter((l) => l.trim() !== "");
  if (nonBlank.length < 2) return null;
  const fileLines = text.split("\n");
  const lead = (s: string): number => s.match(/^ */)?.[0].length ?? 0;
  let match: { at: number; delta: number } | null = null;
  for (let i = 0; i <= fileLines.length - sLines.length; i += 1) {
    let delta: number | null = null;
    let ok = true;
    for (let j = 0; j < sLines.length; j += 1) {
      const fl = fileLines[i + j] ?? "";
      const sl = sLines[j] ?? "";
      if (sl.trim() === "" && fl.trim() === "") continue;
      if (sl.trimStart() !== fl.trimStart() || fl.includes("\t") || sl.includes("\t")) {
        ok = false;
        break;
      }
      const d = lead(fl) - lead(sl);
      if (delta === null) delta = d;
      else if (d !== delta) { ok = false; break; }
    }
    if (!ok || delta === null) continue;
    if (match !== null) return null; // ambiguous (including exact + shifted matches)
    match = { at: i, delta };
  }
  if (match === null || match.delta === 0) return null;
  const { at, delta } = match;
  const rLines = replace.split("\n");
  const shiftedReplace = rLines.map((l) => {
    if (l.trim() === "") return l;
    if (l.includes("\t")) return null;
    if (delta > 0) return `${" ".repeat(delta)}${l}`;
    if (lead(l) < -delta) return null;
    return l.slice(-delta);
  });
  if (shiftedReplace.some((l) => l === null)) return null;
  const before = fileLines.slice(0, at);
  const after = fileLines.slice(at + sLines.length);
  return [...before, ...(shiftedReplace as string[]), ...after].join("\n");
}

// Extra hint when a search misses only because of read_file line-number prefixes or leading/trailing whitespace.
function missHint(text: string, search: string): string {
  const sLines = search.split("\n");
  if (sLines.some((l) => /^\s*\d+(?:\||\s{2})/.test(l))) {
    const stripped = sLines.map((l) => l.replace(/^\s*\d+(?:\||\s{2})/, "")).join("\n");
    if (stripped !== "" && occurrences(text, stripped).length > 0) {
      return "\nHint: remove the leading line numbers and separator copied from read_file.";
    }
  }
  const trimmedLines = sLines.map((l) => l.trim());
  while (trimmedLines.length > 0 && trimmedLines[0] === "") trimmedLines.shift();
  while (trimmedLines.length > 0 && trimmedLines.at(-1) === "") trimmedLines.pop();
  const wanted = trimmedLines;
  if (wanted.length === 0 || wanted.every((l) => l === "")) return "";
  const fileLines = text.split("\n");
  const hits: number[] = [];
  for (let i = 0; i <= fileLines.length - wanted.length; i += 1) {
    if (wanted.every((w, j) => (fileLines[i + j] ?? "").trim() === w)) hits.push(i);
  }
  if (hits.length === 1) {
    const at = hits[0] ?? 0;
    const exact = fileLines.slice(at, at + wanted.length).join("\n");
    return `\nWhitespace differs at lines ${at + 1}-${at + wanted.length}. Exact text:\n${exact}`;
  }
  return "";
}

function occurrences(text: string, search: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(search); at >= 0; at = text.indexOf(search, at + 1)) out.push(at); // overlapping ones included
  return out;
}

/** @returns the file lines most similar to the longest non-blank line of the search text, as "  12: line" */
export function closestLines(text: string, search: string, limit = 3): string {
  const wanted = search.split("\n").map((l) => l.trim()).reduce((best, l) => (l.length > best.length ? l : best), "");
  const best = text.split("\n").map((line, i) => ({ n: i + 1, line: line.trimEnd(), score: similarity(wanted, line.trim()) })).filter((l) => l.score > 0)
    .sort((a, b) => b.score - a.score || a.n - b.n).slice(0, limit).sort((a, b) => a.n - b.n);
  return best.length === 0 ? "  (no similar lines)" : best.map((l) => `  ${l.n}: ${l.line.slice(0, 160)}`).join("\n");
}

// Dice coefficient over character pairs, 0 to 1.
function similarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) pairs.set(a.slice(i, i + 2), (pairs.get(a.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const left = pairs.get(b.slice(i, i + 2)) ?? 0;
    if (left > 0) pairs.set(b.slice(i, i + 2), (shared += 1, left - 1));
  }
  return (2 * shared) / (a.length + b.length - 2);
}

// On any failure restore what was already written, then rethrow. The I2 check runs again right before each write.
function writeAll(files: readonly Staged[], root: string, protectedPaths: readonly string[]): void {
  const put = (f: Staged, text: string | null): void => {
    resolveInWorktree(root, f.rel, protectedPaths);
    if (text === null) fs.rmSync(f.full, { force: true });
    else writeAtomic(f.full, text);
  };
  const done: Staged[] = [];
  try {
    for (const f of files) {
      put(f, f.after);
      done.push(f);
    }
  } catch (error) {
    for (const f of done) put(f, f.before);
    throw error;
  }
}
