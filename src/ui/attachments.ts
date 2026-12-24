// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { asciiUpcase, count } from "../text.ts";
import { fence } from "../untrusted.ts";
import type { AttachedFile } from "./chats.ts";

// Files attached to a chat message (.csv, .xlsx, .pdf). The page takes them apart; here their text becomes bounded, fenced
// tables a small model can read. The files themselves are never kept or changed.

const KINDS = ["csv", "xlsx", "pdf"] as const;
const MAX_FILES = 3;
/** Characters of all attachments of one message together. */
const MAX_CHARS = 8000;
const MAX_CSV_BYTES = 512_000;
const MAX_ROWS = 200;
const MAX_COLS = 40;
const MAX_SHEETS = 10;
const MAX_CELL = 240;
const READ_ONLY = "Read-only parsed attachment; the source file cannot be modified.";
const NEEDS_VISION = "PDF attachments require a vision-capable model to inspect extracted text and images";

type Parsed = AttachedFile & { images?: string[] };
export interface AttachmentOptions {
  /** whether the chat's model sees pictures */
  seesImages: boolean;
  /** checks the pictures taken out of a PDF */
  checkImages: (raw: unknown) => string[];
}

/** @param raw what the page sent. @throws ParseError */
export function parseAttachments(raw: unknown, { seesImages, checkImages }: AttachmentOptions): { files: AttachedFile[]; images: string[] } {
  if (raw == null) return { files: [], images: [] };
  if (!Array.isArray(raw) || raw.length > MAX_FILES) throw new ParseError(`up to ${MAX_FILES} files per message`);
  const files: AttachedFile[] = [];
  const images: string[] = [];
  let room = MAX_CHARS;
  for (const item of raw as unknown[]) {
    if (!isObject(item)) throw new ParseError("each attachment must be an object");
    const kind = KINDS.find((k) => k === String(item["kind"]).toLowerCase());
    if (kind === undefined) throw new ParseError("only .csv, .xlsx and .pdf files are supported");
    if (kind === "pdf" && !seesImages) throw new ParseError(NEEDS_VISION);
    const name = cleanName(item["name"], kind);
    const { images: pictures = [], ...file } = room <= 0
      ? { kind, name, meta: "omitted (context budget full)", content: wrap(asciiUpcase(kind), name, "", "_(omitted: attachment context budget exhausted)_") }
      : kind === "csv" ? csvFile(name, item, room) : kind === "xlsx" ? workbook(name, item, room) : pdf(name, item, room, checkImages);
    room -= file.content.length;
    files.push(file);
    images.push(...pictures);
  }
  return { files, images };
}

function csvFile(name: string, item: Json, room: number): Parsed {
  let table: Table;
  let warning = "";
  if (typeof item["text"] === "string") {
    if (Buffer.byteLength(item["text"]) > MAX_CSV_BYTES) throw new ParseError(`${name} is too large (max ${MAX_CSV_BYTES / 1000} KB)`);
    const { rows, unclosed } = parseCsv(item["text"]);
    table = tableOf(rows, name);
    if (unclosed) warning = "\n_(warning: unclosed quote at end of CSV; later rows may be merged)_";
  } else if (Array.isArray(item["rows"])) table = tableOf(item["rows"], name);
  else throw new ParseError(`${name}: missing CSV content`);
  if (table.rows.length === 0) throw new ParseError(`${name}: no rows found`);
  const meta = `${count(table.height, "row")} × ${count(table.width, "col")}`;
  return { kind: "csv", name, meta, content: wrap("CSV", name, meta, tableText(table, room - 200), warning) };
}

function workbook(name: string, item: Json, room: number): Parsed {
  const all = item["sheets"];
  if (!Array.isArray(all) || all.length === 0) throw new ParseError(`${name}: could not parse Excel sheets`);
  const sheets = all.slice(0, MAX_SHEETS) as unknown[];
  const dropped = all.length - sheets.length;
  let rows = 0;
  const parts = sheets.map((sheet, i) => {
    if (!isObject(sheet) || !Array.isArray(sheet["rows"])) throw new ParseError(`${name}: malformed sheet data`);
    const table = tableOf(sheet["rows"], name);
    rows += table.height;
    const title = String(sheet["name"] ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 60) || `Sheet ${i + 1}`;
    return `### Sheet: ${title} (${table.height} × ${table.width})\n${tableText(table, Math.floor(room / sheets.length))}`;
  });
  if (dropped > 0) parts.push(`_(${count(dropped, "more sheet")} omitted; limit is ${MAX_SHEETS})_`);
  const meta = `${count(sheets.length, "sheet")} · ${rows} rows${dropped > 0 ? ` (${dropped} omitted)` : ""}`;
  return { kind: "xlsx", name, meta, content: wrap("Excel workbook", name, meta, parts.join("\n\n")) };
}

function pdf(name: string, item: Json, room: number, checkImages: (raw: unknown) => string[]): Parsed {
  const images = checkImages(item["images"]);
  const text = String(item["text"] ?? "").replace(/\r\n?/g, "\n").trim();
  if (text === "" && images.length === 0) throw new ParseError(`${name}: no readable text or images could be extracted (PDF may be encrypted)`);
  const pages = Number.isInteger(item["pages"]) && Number(item["pages"]) > 0 ? Number(item["pages"]) : 1;
  const meta = [count(pages, "page"), ...(images.length > 0 ? [count(images.length, "image")] : [])].join(" · ");
  const cap = Math.max(0, room - 200);
  const body = text === "" ? "(no embedded text; see attached page images)" : text.length > cap ? `${text.slice(0, cap)}\n_(truncated for context budget)_` : text;
  return { kind: "pdf", name, meta, content: wrap("PDF", name, meta, body), images };
}

function wrap(what: string, name: string, meta: string, body: string, warning = ""): string {
  return fence(`Attached ${what}: ${name}${meta === "" ? "" : ` (${meta})`}\n${READ_ONLY}${warning}\n\n${body}`);
}

/** RFC 4180: quoted commas and line breaks, doubled quotes, CRLF, a byte order mark. */
export function parseCsv(text: string): { rows: string[][]; unclosed: boolean } {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src.charAt(i);
    if (quoted) {
      if (c !== '"') field += c;
      else if (src.charAt(i + 1) === '"') {
        field += c;
        i += 1;
      } else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === "," || c === "\n") {
      row.push(field);
      field = "";
      if (c === "\n") {
        rows.push(row);
        row = [];
      }
    } else field += c;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return { rows: rows.filter((r) => r.some((v) => v.trim() !== "")), unclosed: quoted };
}

/** The rows that are kept, with the size of the whole table. */
interface Table { rows: string[][]; height: number; width: number }

function tableOf(raw: readonly unknown[], name: string): Table {
  const rows = raw.map((r) => {
    if (!Array.isArray(r)) throw new ParseError(`${name}: each row must be an array`);
    return r.map((v: unknown) => String(v ?? ""));
  }).filter((r) => r.some((v) => v.trim() !== ""));
  return { rows: rows.slice(0, MAX_ROWS), height: rows.length, width: rows.reduce((n, r) => Math.max(n, r.length), 0) };
}

// A Markdown table within room characters, saying what was left out.
function tableText({ rows, height, width }: Table, room: number): string {
  if (rows.length === 0) return "(empty sheet)";
  const cols = Math.min(width, MAX_COLS);
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  const lines = rows.map((r) => line(Array.from({ length: cols }, (_, i) => (r[i] ?? "").replace(/[\r\n]+/g, " ").replaceAll("|", "\\|").trim().slice(0, MAX_CELL))));
  const out = [lines[0] ?? "", line(Array<string>(cols).fill("---"))];
  let used = out.join("\n").length;
  for (const l of lines.slice(1)) {
    used += l.length + 1;
    if (used > room) break;
    out.push(l);
  }
  const notes = [...(out.length - 1 < height ? [`showing ${out.length - 2} of ${height - 1} data rows`] : []), ...(cols < width ? [`showing ${cols} of ${width} columns`] : [])];
  return [...out, ...(notes.length > 0 ? [`_(truncated for context budget; ${notes.join(", ")})_`] : [])].join("\n");
}

function cleanName(raw: unknown, kind: string): string {
  const base = String(raw ?? "").replaceAll("\\", "/").split("/").at(-1) ?? "";
  return base.replace(/[^\w.\- ()]/g, "_").trim().slice(0, 120) || `attachment.${kind}`;
}
