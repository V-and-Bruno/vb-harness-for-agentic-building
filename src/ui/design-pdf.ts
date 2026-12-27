// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { type Env, envLookup } from "../exec.ts";
import { isDir, join, writeAtomic } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

// Pure-TypeScript PDF 1.4 document builder for Design Mode exports (zero external deps, I14).
// Renders a clean multi-page PDF with accent header banner, KPI metrics, and structured sections into ~/Downloads.

const PAGE_W = 595; // A4 width in pt
const PAGE_H = 842; // A4 height in pt
const MARGIN = 48;
const CONTENT_W = PAGE_W - MARGIN * 2;
const HEX = /^#[0-9a-f]{6}$/i;

export interface PdfMetric {
  label: string;
  value: string;
}

export interface PdfSection {
  title: string;
  summary: string;
  items: string[];
}

export interface DesignPdfInput {
  title: string;
  brand: string;
  heading: string;
  subhead: string;
  accent: string;
  bg: string;
  text: string;
  muted: string;
  metrics: PdfMetric[];
  sections: PdfSection[];
}

function rgbOf(hex: string, fallback: [number, number, number]): [number, number, number] {
  if (!HEX.test(hex)) return fallback;
  return [
    +(parseInt(hex.slice(1, 3), 16) / 255).toFixed(3),
    +(parseInt(hex.slice(3, 5), 16) / 255).toFixed(3),
    +(parseInt(hex.slice(5, 7), 16) / 255).toFixed(3),
  ];
}

// Built-in Helvetica Type1 font supports WinAnsi/Latin-1; normalize common typographic punctuation safely.
function pdfSafeText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapText(text: string, maxChars: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const out: string[] = [];
  let line = "";
  for (const w of words) {
    if (line && line.length + 1 + w.length > maxChars) {
      out.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) out.push(line);
  return out;
}

const cleanStr = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\r\n]+/g, " ").trim().slice(0, max) : "";

/** Validate and normalize a client/design payload for PDF export. @throws ParseError */
export function parseDesignPdfInput(raw: Json): DesignPdfInput {
  const title = cleanStr(raw["title"] ?? raw["heading"] ?? raw["brand"], 100) || "Design Brief";
  const brand = cleanStr(raw["brand"], 80) || title;
  const heading = cleanStr(raw["heading"], 140) || title;
  const subhead = cleanStr(raw["subhead"], 320);
  const accent = typeof raw["accent"] === "string" && HEX.test(raw["accent"].trim()) ? raw["accent"].trim() : "#2563eb";
  const bg = typeof raw["bg"] === "string" && HEX.test(raw["bg"].trim()) ? raw["bg"].trim() : "#ffffff";
  const text = typeof raw["text"] === "string" && HEX.test(raw["text"].trim()) ? raw["text"].trim() : "#14161a";
  const muted = typeof raw["muted"] === "string" && HEX.test(raw["muted"].trim()) ? raw["muted"].trim() : "#5a6270";

  const metrics: PdfMetric[] = Array.isArray(raw["metrics"])
    ? raw["metrics"].slice(0, 8).flatMap((m): PdfMetric[] => {
      if (!isObject(m)) return [];
      const label = cleanStr(m["label"], 48);
      const value = cleanStr(m["value"], 48);
      return label && value ? [{ label, value }] : [];
    })
    : [];

  const sections: PdfSection[] = Array.isArray(raw["sections"])
    ? raw["sections"].slice(0, 24).flatMap((s): PdfSection[] => {
      if (!isObject(s)) return [];
      const st = cleanStr(s["title"], 100);
      const summary = cleanStr(s["summary"], 600);
      const items = Array.isArray(s["items"])
        ? s["items"].slice(0, 20).map((it) => cleanStr(it, 240)).filter(Boolean)
        : [];
      return st || summary || items.length > 0 ? [{ title: st || "Section", summary, items }] : [];
    })
    : [];

  if (sections.length === 0 && !subhead) {
    throw new ParseError("Nothing to export yet. Add a title, summary, or sections first.");
  }
  return { title, brand, heading, subhead, accent, bg, text, muted, metrics, sections };
}

/** Build a valid PDF 1.4 binary Buffer from a DesignPdfInput. */
export function buildDesignPdf(input: DesignPdfInput): Buffer {
  const accentRgb = rgbOf(input.accent, [0.145, 0.388, 0.922]);
  const textRgb: [number, number, number] = [0.09, 0.1, 0.13];
  const mutedRgb: [number, number, number] = [0.36, 0.4, 0.46];
  const lineRgb: [number, number, number] = [0.87, 0.89, 0.92];
  const tintRgb: [number, number, number] = [0.96, 0.97, 0.985];

  const pages: string[][] = [[]];
  let cur = pages[0]!;
  let y = PAGE_H - MARGIN;

  const newPage = () => {
    cur = [];
    pages.push(cur);
    y = PAGE_H - MARGIN;
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN + 20) newPage();
  };

  const drawText = (str: string, x: number, ty: number, size: number, bold: boolean, color: [number, number, number]) => {
    cur.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${color[0]} ${color[1]} ${color[2]} rg 1 0 0 1 ${x.toFixed(1)} ${ty.toFixed(1)} Tm (${pdfSafeText(str)}) Tj ET`);
  };

  const drawRect = (x: number, ry: number, w: number, h: number, fill: [number, number, number]) => {
    cur.push(`${fill[0]} ${fill[1]} ${fill[2]} rg ${x.toFixed(1)} ${ry.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f`);
  };

  const drawLine = (x1: number, ly: number, x2: number, color: [number, number, number], width = 0.8) => {
    cur.push(`${color[0]} ${color[1]} ${color[2]} RG ${width} w ${x1.toFixed(1)} ${ly.toFixed(1)} m ${x2.toFixed(1)} ${ly.toFixed(1)} l S`);
  };

  // Top accent bar
  drawRect(0, PAGE_H - 10, PAGE_W, 10, accentRgb);

  // Header block
  drawText(input.brand.toUpperCase(), MARGIN, y - 12, 9.5, true, accentRgb);
  y -= 28;
  for (const line of wrapText(input.heading, 42)) {
    drawText(line, MARGIN, y - 16, 20, true, textRgb);
    y -= 26;
  }
  if (input.subhead) {
    y -= 2;
    for (const line of wrapText(input.subhead, 82)) {
      drawText(line, MARGIN, y - 10, 11, false, mutedRgb);
      y -= 16;
    }
  }
  y -= 10;
  drawLine(MARGIN, y, PAGE_W - MARGIN, lineRgb, 1);
  y -= 18;

  // Metrics strip (up to 4 per row)
  if (input.metrics.length > 0) {
    const cols = Math.min(4, input.metrics.length);
    const gap = 10;
    const cardW = (CONTENT_W - gap * (cols - 1)) / cols;
    const cardH = 48;
    for (let i = 0; i < input.metrics.length; i += cols) {
      ensureSpace(cardH + 16);
      const row = input.metrics.slice(i, i + cols);
      row.forEach((m, ci) => {
        const cx = MARGIN + ci * (cardW + gap);
        drawRect(cx, y - cardH, cardW, cardH, tintRgb);
        drawRect(cx, y - 3, cardW, 3, accentRgb);
        drawText(m.value.slice(0, 22), cx + 10, y - 24, 13.5, true, textRgb);
        drawText(m.label.slice(0, 26), cx + 10, y - 39, 8.5, false, mutedRgb);
      });
      y -= cardH + 14;
    }
    y -= 4;
  }

  // Sections
  for (let si = 0; si < input.sections.length; si += 1) {
    const sec = input.sections[si]!;
    ensureSpace(54);
    drawText(`${si + 1}. ${sec.title}`, MARGIN, y - 12, 13, true, textRgb);
    y -= 22;
    if (sec.summary) {
      for (const line of wrapText(sec.summary, 86)) {
        ensureSpace(16);
        drawText(line, MARGIN, y - 10, 10.5, false, mutedRgb);
        y -= 15;
      }
      y -= 4;
    }
    for (const item of sec.items) {
      const wrapped = wrapText(item, 80);
      for (let wi = 0; wi < wrapped.length; wi += 1) {
        ensureSpace(16);
        const prefix = wi === 0 ? "- " : "  ";
        drawText(`${prefix}${wrapped[wi]!}`, MARGIN + 10, y - 10, 10.5, false, textRgb);
        y -= 15;
      }
      y -= 2;
    }
    y -= 12;
  }

  // Footer with page numbers
  pages.forEach((p, idx) => {
    const footer = `Generated by VB Harness  |  Page ${idx + 1} of ${pages.length}`;
    p.push(`BT /F1 8.5 Tf ${mutedRgb[0]} ${mutedRgb[1]} ${mutedRgb[2]} rg 1 0 0 1 ${MARGIN} 24 Tm (${pdfSafeText(footer)}) Tj ET`);
  });

  // Assemble PDF 1.4 objects
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj(""); // placeholder 1
  const pagesId = addObj(""); // placeholder 2
  const fontRegularId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const fontBoldId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  const pageIds: number[] = [];
  for (const ops of pages) {
    const stream = `${ops.join("\n")}\n`;
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(chunks[0]!, "latin1");
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(bytePos);
    const entry = `${i + 1} 0 obj\n${objects[i]!}\nendobj\n`;
    chunks.push(entry);
    bytePos += Buffer.byteLength(entry, "latin1");
  }
  const xrefOffset = bytePos;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i += 1) {
    chunks.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.from(chunks.join(""), "latin1");
}

/** Resolve the user's Downloads folder (or home fallback) and save a unique .pdf file. */
export function saveDesignPdf(input: DesignPdfInput, env: Env, outDir?: string): { path: string; filename: string; bytes: number } {
  const home = envLookup(env, "USERPROFILE") ?? envLookup(env, "HOME");
  const targetDir = outDir ?? (home !== undefined ? join(home, "Downloads") : null);
  if (targetDir === null) throw new ParseError("Could not find your Downloads folder.");
  if (!isDir(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const slug = input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "design";
  let filename = `${slug}.pdf`;
  let full = join(targetDir, filename);
  for (let n = 2; fs.existsSync(full) && n < 1000; n += 1) {
    filename = `${slug}-${n}.pdf`;
    full = join(targetDir, filename);
  }
  const pdf = buildDesignPdf(input);
  writeAtomic(full, pdf);
  return { path: full, filename, bytes: pdf.byteLength };
}
