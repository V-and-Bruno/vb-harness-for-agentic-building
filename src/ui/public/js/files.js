// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Files attached to a message, taken apart in the browser: .csv, .xlsx (a ZIP of XML) and .pdf. The server bounds and
// fences what comes out; the files themselves are never sent.

export const MAX_FILES = 3;
export const MAX_PICTURES = 3;
const PICTURES = MAX_PICTURES;
const PICTURE_SIDE = 1280;
const PICTURE_CHARS = 290000;
const MAX_CSV_BYTES = 512000;

/** Read one document. @throws Error with a message for the user */
export async function readDocument(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (ext === "xlsx") return parseXlsx(await file.arrayBuffer(), file.name);
  if (ext === "pdf") return parsePdf(await file.arrayBuffer(), file.name);
  if (ext !== "csv") throw new Error("Only .csv, .xlsx and .pdf files can be attached.");
  if (file.size > MAX_CSV_BYTES) throw new Error(`${file.name} is larger than 512 KB.`);
  return { kind: "csv", name: file.name, text: await file.text(), meta: "" };
}

async function inflateBytes(bytes, format) {
  if (typeof DecompressionStream === "undefined") throw new Error("This browser does not support DecompressionStream.");
  const ds = new DecompressionStream(format);
  const w = ds.writable.getWriter();
  w.write(bytes);
  w.close();
  const chunks = [];
  const r = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > 8 * 1024 * 1024) throw new Error("Decompressed stream exceeds 8 MB safety cap.");
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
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
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .xlsx (ZIP) archive.");
  const cdCount = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder("utf-8");
  const entries = new Map();
  let pos = cdOffset;
  for (let k = 0; k < cdCount && pos + 46 <= u8.length; k++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) break;
    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOff = dv.getUint32(pos + 42, true);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (pos + 46 + nameLen > u8.length || nextPos > u8.length) throw new Error("Corrupt .xlsx central directory.");
    const entryName = dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    entries.set(entryName, { method, compSize, localOff });
    pos = nextPos;
  }
  const readEntry = async (path) => {
    const e = entries.get(path);
    if (!e) return null;
    if (e.localOff + 30 > u8.length || dv.getUint32(e.localOff, true) !== 0x04034b50) {
      throw new Error("Corrupt .xlsx entry header for " + path + ".");
    }
    const fnLen = dv.getUint16(e.localOff + 26, true);
    const exLen = dv.getUint16(e.localOff + 28, true);
    const start = e.localOff + 30 + fnLen + exLen;
    if (start < e.localOff || start + e.compSize > u8.length) {
      throw new Error("Corrupt .xlsx entry bounds for " + path + ".");
    }
    const raw = u8.subarray(start, start + e.compSize);
    if (e.method === 0) return dec.decode(raw);
    if (e.method === 8) return dec.decode(await inflateBytes(raw, "deflate-raw"));
    throw new Error("Unsupported ZIP compression in .xlsx.");
  };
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
    for (const k of entries.keys()) {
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

function pdfUnescape(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => {
    if (e === "n") return "\n";
    if (e === "r") return "\r";
    if (e === "t") return "\t";
    if (e === "b") return "\b";
    if (e === "f") return "\f";
    if (e === "(" || e === ")" || e === "\\") return e;
    return String.fromCharCode(parseInt(e, 8));
  });
}

function extractPdfTextFromStream(str) {
  const out = [];
  for (const bt of str.matchAll(/BT([\s\S]*?)ET/g)) {
    const block = bt[1];
    const line = [];
    for (const m of block.matchAll(/\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|\[((?:[^\[\]]|\((?:\\.|[^\\()])*\))*)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
      if (m[1] !== undefined) {
        for (const part of m[1].matchAll(/\((?:\\.|[^\\()])*\)|<([0-9a-fA-F]+)>/g)) {
          if (part[1]) {
            let h = "";
            for (let i = 0; i + 1 < part[1].length; i += 2) h += String.fromCharCode(parseInt(part[1].slice(i, i + 2), 16));
            line.push(h);
          } else line.push(pdfUnescape(part[0].slice(1, -1)));
        }
      } else if (m[2] !== undefined) {
        let h = "";
        for (let i = 0; i + 1 < m[2].length; i += 2) h += String.fromCharCode(parseInt(m[2].slice(i, i + 2), 16));
        line.push(h);
      } else {
        const lit = m[0].match(/\(((?:\\.|[^\\()])*)\)/);
        if (lit) line.push(pdfUnescape(lit[1]));
      }
    }
    const joined = line.join("").replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, " ").replace(/\s+/g, " ").trim();
    if (joined) out.push(joined);
  }
  return out.join("\n");
}

// Deterministic zero-dependency PDF extractor: pulls text streams and embedded JPEG/RGB images.
async function parsePdf(buf, name) {
  const u8 = new Uint8Array(buf);
  const latin = new TextDecoder("latin1").decode(u8);
  if (!latin.startsWith("%PDF-")) throw new Error(name + " is not a valid PDF file.");
  if (/\/Encrypt\b/.test(latin)) throw new Error(name + " is password-protected or encrypted.");
  const pages = Math.max(1, (latin.match(/\/Type\s*\/Page\b(?!s)/g) || []).length);
  const textParts = [];
  let textLen = 0;
  const images = [];
  const re = /<<([\s\S]{0,2000}?)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(latin)) !== null) {
    const dict = m[1];
    const start = m.index + m[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    let rawEnd = end;
    if (rawEnd > start && u8[rawEnd - 1] === 10) rawEnd--;
    if (rawEnd > start && u8[rawEnd - 1] === 13) rawEnd--;
    const raw = u8.subarray(start, rawEnd);
    const isImage = /\/Subtype\s*\/Image\b/.test(dict);
    const isJpeg = /\/DCTDecode\b/.test(dict);
    const isFlate = /\/FlateDecode\b/.test(dict);
    if (isImage && isJpeg && images.length < PICTURES) {
      try { images.push(await shrink(new Blob([raw], { type: "image/jpeg" }))); } catch (_) { /* skip unreadable image */ }
    } else if (isImage && isFlate && images.length < PICTURES) {
      const w = parseInt((dict.match(/\/Width\s+(\d+)/) || [])[1] || "0", 10);
      const h = parseInt((dict.match(/\/Height\s+(\d+)/) || [])[1] || "0", 10);
      const bpc = parseInt((dict.match(/\/BitsPerComponent\s+(\d+)/) || [])[1] || "8", 10);
      if (w > 0 && h > 0 && w * h <= 4_000_000 && bpc === 8) {
        try {
          const px = await inflateBytes(raw, "deflate");
          const rgb = px.length === w * h * 3;
          const gray = px.length === w * h;
          if (rgb || gray) {
            const canvas = document.createElement("canvas");
            canvas.width = w; canvas.height = h;
            const g = canvas.getContext("2d");
            const imgData = g.createImageData(w, h);
            for (let i = 0, j = 0; i < w * h; i++, j += 4) {
              if (rgb) { imgData.data[j] = px[i * 3]; imgData.data[j + 1] = px[i * 3 + 1]; imgData.data[j + 2] = px[i * 3 + 2]; }
              else { imgData.data[j] = imgData.data[j + 1] = imgData.data[j + 2] = px[i]; }
              imgData.data[j + 3] = 255;
            }
            g.putImageData(imgData, 0, 0);
            const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
            if (blob) images.push(await shrink(blob));
          }
        } catch (_) { /* skip unsupported pixel format */ }
      }
    } else if (!isImage && textLen < 10000) {
      try {
        const bytes = isFlate ? await inflateBytes(raw, "deflate") : raw;
        const decoded = new TextDecoder("latin1").decode(bytes);
        const extracted = extractPdfTextFromStream(decoded);
        if (extracted) {
          textLen += extracted.length + (textParts.length ? 1 : 0);
          textParts.push(extracted);
        }
      } catch (_) { /* skip non-text or unsupported stream */ }
    }
    re.lastIndex = end + 9;
  }
  const text = textParts.join("\n").trim();
  if (!text && !images.length) throw new Error("Could not extract text or images from " + name + ".");
  const meta = pages + " page" + (pages === 1 ? "" : "s") + (images.length ? " · " + images.length + " image" + (images.length === 1 ? "" : "s") : "");
  return { kind: "pdf", name, pages, text, images, meta };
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
