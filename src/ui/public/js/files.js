// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Files attached to a message, taken apart in the browser: tables (.csv, .xlsx), documents (.pdf, .docx, .pptx), and any
// other file that is plain text. The server bounds and fences what comes out; the files themselves are never sent.

import { inflate, readPdf } from "./pdf.js";

export const MAX_FILES = 5;
export const MAX_PICTURES = 3;
const PICTURE_SIDE = 1280;
const PICTURE_CHARS = 290000;
const MAX_TEXT_BYTES = 512000;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_TEXT = 150_000;
const PICTURE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
/** What the file picker offers first; any other text file may be dropped or chosen as well. */
export const DOCUMENTS = ".pdf,.docx,.pptx,.xlsx,.csv,.txt,.md,.html,.json,.xml,.log,text/*";
const OLD = { doc: ".docx", ppt: ".pptx", xls: ".xlsx", rtf: ".docx", odt: ".docx", ods: ".xlsx", odp: ".pptx", pages: ".docx or .pdf", numbers: ".xlsx", key: ".pptx or .pdf" };

/** @returns whether a file is looked at, not read. An .svg is text. */
export const isPicture = (file) => PICTURE.test(file.name) || (file.type.startsWith("image/") && !/\.svg$/i.test(file.name));

/** Read one document. @param sees whether the model sees pictures. @throws Error with a message for the user */
export async function readDocument(file, sees = true) {
  const { name } = file;
  const ext = name.split(".").pop().toLowerCase();
  if (file.size > MAX_FILE_BYTES) throw new Error(`${name} is larger than 30 MB.`);
  if (file.size === 0) throw new Error(`${name} is empty.`);
  if (ext === "xlsx") return parseXlsx(await file.arrayBuffer(), name);
  if (ext === "pdf") return parsePdf(await file.arrayBuffer(), name, sees);
  if (ext === "docx") return asText(name, wordText(await (await unzip(await file.arrayBuffer(), name)).read("word/document.xml") ?? ""));
  if (ext === "pptx") return asText(name, await slidesText(await unzip(await file.arrayBuffer(), name)));
  if (OLD[ext] && !(await looksLikeText(file))) throw new Error(`${name} cannot be read here. Save it as ${OLD[ext]} first.`);
  if (file.size > MAX_TEXT_BYTES) throw new Error(`${name} is larger than 512 KB.`);
  const text = textOf(new Uint8Array(await file.arrayBuffer()));
  if (text === null) throw new Error(`${name} is not a file a model can read. Documents, tables, text and pictures work.`);
  return ext === "csv" ? { kind: "csv", name, text, meta: "" } : asText(name, text);
}

function asText(name, text) {
  if (text.trim() === "") throw new Error(`No words were found in ${name}.`);
  return { kind: "text", name, text: text.slice(0, MAX_TEXT), meta: "" };
}

const looksLikeText = async (file) => textOf(new Uint8Array(await file.slice(0, 4096).arrayBuffer())) !== null;

/** @returns the bytes as text, or null when they are none */
function textOf(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.subarray(0, 65536).some((b) => b < 9 || (b > 13 && b < 27))) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Open a ZIP. @returns its file names, and a way to read one as text (null when it is not there) */
async function unzip(buf, name) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  const broken = () => new Error(`${name} is damaged, or not the kind of file its name says.`);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw broken();
  const dec = new TextDecoder("utf-8");
  const entries = new Map();
  let pos = dv.getUint32(eocd + 16, true);
  for (let k = dv.getUint16(eocd + 10, true); k > 0 && pos + 46 <= u8.length && dv.getUint32(pos, true) === 0x02014b50; k--) {
    const [nameLen, extraLen, commentLen] = [28, 30, 32].map((at) => dv.getUint16(pos + at, true));
    if (pos + 46 + nameLen > u8.length) throw broken();
    entries.set(dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen)), { method: dv.getUint16(pos + 10, true), size: dv.getUint32(pos + 20, true), at: dv.getUint32(pos + 42, true) });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return { names: [...entries.keys()], read: async (path) => {
    const e = entries.get(path);
    if (!e) return null;
    if (e.at + 30 > u8.length || dv.getUint32(e.at, true) !== 0x04034b50) throw broken();
    const start = e.at + 30 + dv.getUint16(e.at + 26, true) + dv.getUint16(e.at + 28, true);
    if (start + e.size > u8.length || ![0, 8].includes(e.method)) throw broken();
    const raw = u8.subarray(start, start + e.size);
    return dec.decode(e.method === 0 ? raw : await inflate(raw, "deflate-raw"));
  } };
}

/** The words of a Word document: a line for each paragraph, and for each row of a table. */
function wordText(xml) {
  let out = "";
  let cells = 0;
  for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:pStyle\s[^>]*w:val="Heading(\d)"|<(\/?)w:(p|tab|br|tc|tr)(?=[\s/>])[^>]*?(\/?)>/g)) {
    if (m[1] !== undefined) out += decodeXml(m[1]);
    else if (m[2]) out += `${"#".repeat(Math.min(6, Number(m[2])))} `;
    else if (m[4] === "tab") out += "\t";
    else if (m[4] === "br") out += "\n";
    else if (m[4] === "tc" && !m[3]) cells += 1;
    else if (m[4] === "tc") {
      cells -= 1;
      out = `${out.trimEnd()} | `;
    } else if (m[4] === "tr" && m[3]) out = `${out.replace(/ \| $/, "")}\n`;
    else if (m[4] === "p" && (m[3] || m[5])) out += cells > 0 ? " " : "\n";
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

async function slidesText(zip) {
  const slides = zip.names.flatMap((n) => { const no = /^ppt\/slides\/slide(\d+)\.xml$/.exec(n)?.[1]; return no ? [[Number(no), n]] : []; }).sort(([a], [b]) => a - b);
  const parts = [];
  for (const [no, path] of slides) {
    const lines = [...(await zip.read(path) ?? "").matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g)].map((p) => [...p[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((t) => decodeXml(t[1])).join("")).filter((l) => l.trim() !== "");
    if (lines.length > 0) parts.push(`[Slide ${no}]\n${lines.join("\n")}`);
  }
  return parts.join("\n\n");
}

function decodeXml(s) {
  return String(s || "").replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    const code = ent.startsWith("#x") || ent.startsWith("#X") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function xmlAttr(attrs, name) {
  const re = new RegExp("(?:^|\\s)(?:[\\w-]+:)?" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
  const m = String(attrs || "").match(re);
  return m ? decodeXml(m[1] !== undefined ? m[1] : m[2]) : "";
}

function collectXmlText(fragment) {
  const clean = String(fragment || "").replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
  const parts = [];
  for (const m of clean.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) parts.push(decodeXml(m[1]));
  return parts.join("");
}

function resolveZipPath(baseDir, target) {
  const raw = String(target || "").replace(/\\/g, "/");
  const joined = raw.startsWith("/") ? raw.slice(1) : (baseDir ? baseDir + "/" + raw : raw);
  const out = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (out.length) out.pop(); }
    else out.push(seg);
  }
  return out.join("/");
}

function colToIndex(ref) {
  const letters = (ref || "").replace(/[^A-Z]/gi, "").toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return Math.max(0, n - 1);
}

// Deterministic zero-dependency .xlsx (OOXML ZIP) parser. Never hands raw XML/binary to the model.
async function parseXlsx(buf, name) {
  const { names, read: readEntry } = await unzip(buf, name);
  const shared = [];
  const ssXml = await readEntry("xl/sharedStrings.xml");
  if (ssXml) {
    for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(collectXmlText(m[1]));
  }
  const rels = new Map();
  const relXml = await readEntry("xl/_rels/workbook.xml.rels");
  if (relXml) {
    for (const m of relXml.matchAll(/<Relationship\b([^>]*?)\/?\s*>/g)) {
      const id = xmlAttr(m[1], "Id");
      const target = xmlAttr(m[1], "Target");
      if (id && target) rels.set(id, resolveZipPath("xl", target));
    }
  }
  const sheetDefs = [];
  const wbXml = await readEntry("xl/workbook.xml");
  if (wbXml) {
    for (const m of wbXml.matchAll(/<sheet\b([^>]*?)\/?\s*>/g)) {
      const sname = xmlAttr(m[1], "name") || "Sheet";
      const rid = xmlAttr(m[1], "id");
      const path = (rid && rels.get(rid)) || "xl/worksheets/sheet" + (sheetDefs.length + 1) + ".xml";
      sheetDefs.push({ name: sname, path });
    }
  }
  if (!sheetDefs.length) {
    for (const k of names) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) sheetDefs.push({ name: k.split("/").pop().replace(/\.xml$/i, ""), path: k });
    }
  }
  const sheets = [];
  let totalRows = 0;
  for (const def of sheetDefs.slice(0, 10)) {
    const xml = await readEntry(def.path);
    if (!xml) continue;
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (rows.length >= 200) break;
      const rowBody = rm[1];
      if (!rowBody) continue;
      const cells = [];
      for (const cm of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1] || "";
        const body = cm[2] || "";
        const ref = xmlAttr(attrs, "r");
        const type = xmlAttr(attrs, "t");
        const col = ref ? colToIndex(ref) : cells.length;
        if (col >= 40) continue;
        let val = "";
        if (type === "inlineStr") {
          val = collectXmlText(body);
        } else {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const raw = vm ? decodeXml(vm[1]) : "";
          if (type === "s") val = shared[parseInt(raw, 10)] ?? "";
          else if (type === "b") val = raw === "1" ? "TRUE" : "FALSE";
          else val = raw;
        }
        while (cells.length < col) cells.push("");
        cells[col] = val;
      }
      if (cells.some((c) => String(c || "").trim() !== "")) rows.push(cells);
    }
    totalRows += rows.length;
    sheets.push({ name: def.name, rows });
  }
  if (!sheets.length || totalRows === 0) throw new Error("No readable rows found in " + name + ".");
  return { kind: "xlsx", name, sheets, meta: sheets.length + " sheet" + (sheets.length === 1 ? "" : "s") + " · " + totalRows + " rows" };
}

/** A PDF: its text, and for a model that sees them the first pictures in it (a scanned page is one). */
async function parsePdf(buf, name, sees) {
  const { pages, text, unread, pictures } = await readPdf(new Uint8Array(buf), name, MAX_TEXT);
  const images = [];
  let left = 0;
  for (const picture of pictures) {
    if (!sees || images.length === MAX_PICTURES) left += 1;
    else {
      try {
        images.push(await shrink(picture.jpeg ? new Blob([picture.jpeg], { type: "image/jpeg" }) : await painted(await picture.dots(), picture)));
      } catch { /* a kind of picture the browser cannot show */ }
    }
  }
  if (text === "" && images.length === 0) {
    throw new Error(left > 0 ? `${name} holds only pictures of its pages. Choose a model that sees pictures.` : `No words were found in ${name}${unread ? ": its letters are stored in a way that cannot be read" : ""}.`);
  }
  return { kind: "pdf", name, pages, text, images, left, meta: "" };
}

/** Rows of dots as a picture. @throws when there are not as many as its size says */
async function painted(dots, { width, height }) {
  const each = dots === null ? 0 : dots.length / (width * height);
  if (![1, 3].includes(each)) throw new Error("not a plain picture");
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const g = canvas.getContext("2d");
  const image = g.createImageData(width, height);
  for (let i = 0, from = 0, to = 0; i < width * height; i++, from += each, to += 4) {
    for (let c = 0; c < 3; c++) image.data[to + c] = dots[from + (each > 1 ? c : 0)];
    image.data[to + 3] = 255;
  }
  g.putImageData(image, 0, 0);
  return new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.85));
}

/** @returns the picture as a data URL small enough to send. @throws when it is not a picture */
export async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  let side = PICTURE_SIDE;
  for (;;) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff"; // a see-through screenshot on black would hide dark text
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", 0.85);
    if (url.length <= PICTURE_CHARS || side <= 320) return url;
    side = Math.round(side * 0.75);
  }
}
