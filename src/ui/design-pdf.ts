// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { type Env, envLookup } from "../exec.ts";
import { isDir, join, writeAtomic } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

// Pure-TypeScript PDF 1.4 renderer for Design Mode exports (zero external deps, I14).
// Renders the entire selected page (navbar, hero card, 3-column highlights, CTA band, footer) or
// strategy document (eyebrow, KPI metric cards, structured sections) using the design's exact palette.

const PAGE_W = 595; // A4 width in pt
const PAGE_H = 842; // A4 height in pt
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;
const HEX = /^#[0-9a-f]{6}$/i;

type Rgb = [number, number, number];

export interface PdfMetric {
  label: string;
  value: string;
}

export interface PdfSection {
  kind?: string;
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
  surface: string;
  border: string;
  text: string;
  muted: string;
  layout: "page" | "document";
  navLinks: string[];
  metrics: PdfMetric[];
  sections: PdfSection[];
}

function rgbOf(hex: string, fallback: Rgb): Rgb {
  if (!HEX.test(hex)) return fallback;
  return [
    +(parseInt(hex.slice(1, 3), 16) / 255).toFixed(3),
    +(parseInt(hex.slice(3, 5), 16) / 255).toFixed(3),
    +(parseInt(hex.slice(5, 7), 16) / 255).toFixed(3),
  ];
}

function mixRgb(a: Rgb, b: Rgb, ratio: number): Rgb {
  return [
    +(a[0] * ratio + b[0] * (1 - ratio)).toFixed(3),
    +(a[1] * ratio + b[1] * (1 - ratio)).toFixed(3),
    +(a[2] * ratio + b[2] * (1 - ratio)).toFixed(3),
  ];
}

function inkOnRgb(c: Rgb): Rgb {
  const lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return lum > 0.52 ? [0.08, 0.09, 0.12] : [1, 1, 1];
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

const pickHex = (v: unknown, fallback: string): string =>
  typeof v === "string" && HEX.test(v.trim()) ? v.trim() : fallback;

/** Validate and normalize a client/design payload for PDF export. @throws ParseError */
export function parseDesignPdfInput(raw: Json): DesignPdfInput {
  const title = cleanStr(raw["title"] ?? raw["heading"] ?? raw["brand"], 100) || "Design Brief";
  const brand = cleanStr(raw["brand"], 80) || title;
  const heading = cleanStr(raw["heading"], 140) || title;
  const subhead = cleanStr(raw["subhead"], 320);
  const accent = pickHex(raw["accent"], "#2563eb");
  const bg = pickHex(raw["bg"], "#ffffff");
  const surface = pickHex(raw["surface"], "#f7f8fa");
  const border = pickHex(raw["border"], "#e4e7ec");
  const text = pickHex(raw["text"], "#14161a");
  const muted = pickHex(raw["muted"], "#5a6270");
  const navLinks = Array.isArray(raw["navLinks"])
    ? raw["navLinks"].slice(0, 6).map((l) => cleanStr(l, 28)).filter(Boolean)
    : [];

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
      const kind = cleanStr(s["kind"], 32) || undefined;
      const st = cleanStr(s["title"], 100);
      const summary = cleanStr(s["summary"], 600);
      const items = Array.isArray(s["items"])
        ? s["items"].slice(0, 20).map((it) => cleanStr(it, 240)).filter(Boolean)
        : [];
      return st || summary || items.length > 0 ? [{ ...(kind ? { kind } : {}), title: st || "Section", summary, items }] : [];
    })
    : [];

  const layout: "page" | "document" = raw["layout"] === "page"
    ? "page"
    : raw["layout"] === "document" || metrics.length > 0 || sections.some((s) => s.items.length > 0)
      ? "document"
      : "page";

  if (sections.length === 0 && !subhead) {
    throw new ParseError("Nothing to export yet. Add a summary or sections first.");
  }
  return { title, brand, heading, subhead, accent, bg, surface, border, text, muted, layout, navLinks, metrics, sections };
}

/** Build a valid PDF 1.4 binary Buffer from a DesignPdfInput. */
export function buildDesignPdf(input: DesignPdfInput): Buffer {
  const accentRgb = rgbOf(input.accent, [0.145, 0.388, 0.922]);
  const bgRgb = rgbOf(input.bg, [1, 1, 1]);
  const surfaceRgb = rgbOf(input.surface, [0.97, 0.975, 0.985]);
  const borderRgb = rgbOf(input.border, [0.89, 0.91, 0.93]);
  const textRgb = rgbOf(input.text, [0.09, 0.1, 0.13]);
  const mutedRgb = rgbOf(input.muted, [0.36, 0.4, 0.46]);
  const onAccentRgb = inkOnRgb(accentRgb);
  const pillBgRgb = mixRgb(accentRgb, surfaceRgb, 0.14);

  const pages: string[][] = [];
  let cur: string[] = [];
  let y = PAGE_H - MARGIN;

  const paintPageBg = (ops: string[]) => {
    ops.push(`${bgRgb[0]} ${bgRgb[1]} ${bgRgb[2]} rg 0 0 ${PAGE_W} ${PAGE_H} re f`);
  };

  const newPage = () => {
    cur = [];
    paintPageBg(cur);
    pages.push(cur);
    y = PAGE_H - MARGIN;
  };
  newPage();

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN + 24) newPage();
  };

  const drawText = (str: string, x: number, ty: number, size: number, bold: boolean, color: Rgb) => {
    cur.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${color[0]} ${color[1]} ${color[2]} rg 1 0 0 1 ${x.toFixed(1)} ${ty.toFixed(1)} Tm (${pdfSafeText(str)}) Tj ET`);
  };

  const drawRect = (x: number, ry: number, w: number, h: number, fill: Rgb, stroke?: Rgb, strokeW = 0.8) => {
    if (stroke) {
      cur.push(`${fill[0]} ${fill[1]} ${fill[2]} rg ${stroke[0]} ${stroke[1]} ${stroke[2]} RG ${strokeW} w ${x.toFixed(1)} ${ry.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re B`);
    } else {
      cur.push(`${fill[0]} ${fill[1]} ${fill[2]} rg ${x.toFixed(1)} ${ry.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f`);
    }
  };

  const drawLine = (x1: number, ly: number, x2: number, color: Rgb, width = 0.8) => {
    cur.push(`${color[0]} ${color[1]} ${color[2]} RG ${width} w ${x1.toFixed(1)} ${ly.toFixed(1)} m ${x2.toFixed(1)} ${ly.toFixed(1)} l S`);
  };

  const approxTextW = (str: string, size: number, bold: boolean): number => str.length * size * (bold ? 0.56 : 0.51);

  const drawButton = (label: string, x: number, bottomY: number, primary: boolean): number => {
    const bw = Math.max(76, Math.min(160, approxTextW(label, 10, true) + 28));
    const bh = 28;
    drawRect(x, bottomY, bw, bh, primary ? accentRgb : bgRgb, primary ? undefined : borderRgb, 1);
    const tx = x + (bw - approxTextW(label, 10, true)) / 2;
    drawText(label, tx, bottomY + 10, 10, true, primary ? onAccentRgb : textRgb);
    return bw;
  };

  if (input.layout === "page") {
    // 1. Navbar
    const navH = 44;
    drawRect(0, PAGE_H - navH, PAGE_W, navH, bgRgb);
    drawLine(0, PAGE_H - navH, PAGE_W, borderRgb, 0.9);
    drawText(input.brand.slice(0, 32), MARGIN, PAGE_H - 27, 13, true, textRgb);
    const links = input.navLinks.length > 0 ? input.navLinks : ["Home", "About", "Contact"];
    let lx = MARGIN + 175;
    for (const lnk of links.slice(0, 4)) {
      drawText(lnk, lx, PAGE_H - 26, 10, false, mutedRgb);
      lx += Math.max(46, approxTextW(lnk, 10, false) + 20);
    }
    const navBtnW = 64;
    drawRect(PAGE_W - MARGIN - navBtnW, PAGE_H - 35, navBtnW, 25, accentRgb);
    drawText("Start", PAGE_W - MARGIN - navBtnW + 19, PAGE_H - 26, 10, true, onAccentRgb);
    y = PAGE_H - navH - 22;

    const sections = input.sections.length > 0
      ? input.sections
      : [{ kind: "hero", title: input.heading, summary: input.subhead, items: [] }];

    for (const sec of sections) {
      const kind = (sec.kind || "").toLowerCase();
      if (kind === "hero") {
        const titleLines = wrapText(input.heading || sec.title, 36);
        const subLines = wrapText(input.subhead || sec.summary, 74);
        const boxH = 34 + 28 + titleLines.length * 28 + (subLines.length > 0 ? subLines.length * 16 + 10 : 0) + 46;
        ensureSpace(boxH + 16);
        drawRect(MARGIN, y - boxH, CONTENT_W, boxH, surfaceRgb, borderRgb, 1);
        let cy = y - 24;
        // Pill badge
        const badge = input.brand.slice(0, 28);
        const pillW = Math.max(70, approxTextW(badge, 9, true) + 20);
        drawRect(MARGIN + 22, cy - 16, pillW, 20, pillBgRgb);
        drawText(badge, MARGIN + 32, cy - 9, 9, true, accentRgb);
        cy -= 34;
        // Heading
        for (const line of titleLines) {
          drawText(line, MARGIN + 22, cy - 16, 22, true, textRgb);
          cy -= 28;
        }
        if (subLines.length > 0) {
          cy -= 4;
          for (const line of subLines) {
            drawText(line, MARGIN + 22, cy - 10, 11, false, mutedRgb);
            cy -= 16;
          }
        }
        // Buttons
        cy -= 38;
        const w1 = drawButton("Get started", MARGIN + 22, cy, true);
        drawButton("Learn more", MARGIN + 22 + w1 + 10, cy, false);
        y -= boxH + 18;
      } else if (kind === "features" || kind === "highlights") {
        const subLines = wrapText(sec.summary, 74);
        const cardH = 88;
        const boxH = 26 + 22 + subLines.length * 15 + 16 + cardH + 22;
        ensureSpace(boxH + 16);
        drawRect(MARGIN, y - boxH, CONTENT_W, boxH, surfaceRgb, borderRgb, 1);
        let cy = y - 24;
        drawText(sec.title.slice(0, 48), MARGIN + 20, cy - 10, 15, true, textRgb);
        cy -= 22;
        for (const line of subLines) {
          drawText(line, MARGIN + 20, cy - 9, 10.5, false, mutedRgb);
          cy -= 15;
        }
        cy -= 12;
        const gap = 10;
        const innerW = CONTENT_W - 40;
        const colW = (innerW - gap * 2) / 3;
        for (let ci = 0; ci < 3; ci += 1) {
          const cx = MARGIN + 20 + ci * (colW + gap);
          drawRect(cx, cy - cardH, colW, cardH, bgRgb, borderRgb, 0.9);
          drawRect(cx + 12, cy - 16, 24, 3.5, accentRgb);
          const itemTitle = sec.items[ci] ? sec.items[ci]!.slice(0, 22) : `${sec.title} ${ci + 1}`;
          drawText(itemTitle, cx + 12, cy - 34, 10.5, true, textRgb);
          const descLines = wrapText("Preview card in your chosen look.", 20);
          descLines.forEach((dl, di) => {
            drawText(dl, cx + 12, cy - 50 - di * 13, 9, false, mutedRgb);
          });
        }
        y -= boxH + 18;
      } else if (kind === "cta") {
        const subLines = wrapText(sec.summary, 52);
        const boxH = Math.max(76, 36 + subLines.length * 15 + 22);
        ensureSpace(boxH + 16);
        drawRect(MARGIN, y - boxH, CONTENT_W, boxH, surfaceRgb, borderRgb, 1);
        drawText(sec.title.slice(0, 40), MARGIN + 20, y - 32, 14, true, textRgb);
        subLines.forEach((line, li) => {
          drawText(line, MARGIN + 20, y - 48 - li * 15, 10, false, mutedRgb);
        });
        drawButton("Get in touch", PAGE_W - MARGIN - 122, y - boxH / 2 - 14, true);
        y -= boxH + 18;
      } else if (kind === "footer") {
        ensureSpace(44);
        drawLine(MARGIN, y - 4, PAGE_W - MARGIN, borderRgb, 0.9);
        drawText(input.brand.slice(0, 40), MARGIN, y - 22, 10, true, mutedRgb);
        const footerLinks = links.slice(0, 3).map((l) => l.slice(0, 18)).join("   ");
        const footerLinksW = approxTextW(footerLinks, 9.5, false);
        drawText(footerLinks, Math.max(MARGIN + 160, PAGE_W - MARGIN - footerLinksW), y - 22, 9.5, false, mutedRgb);
        y -= 36;
      } else {
        const subLines = wrapText(sec.summary, 74);
        const itemLines = sec.items.flatMap((it) => wrapText(`- ${it}`, 72));
        const boxH = 26 + 20 + subLines.length * 15 + itemLines.length * 15 + 18;
        ensureSpace(boxH + 14);
        drawRect(MARGIN, y - boxH, CONTENT_W, boxH, surfaceRgb, borderRgb, 1);
        let cy = y - 22;
        drawText(sec.title.slice(0, 56), MARGIN + 18, cy - 10, 13.5, true, textRgb);
        cy -= 22;
        for (const line of subLines) {
          drawText(line, MARGIN + 18, cy - 9, 10, false, mutedRgb);
          cy -= 15;
        }
        for (const line of itemLines) {
          drawText(line, MARGIN + 22, cy - 9, 10, false, textRgb);
          cy -= 15;
        }
        y -= boxH + 14;
      }
    }
  } else {
    // Strategy document layout using the design's exact bg/surface/border/accent/text palette
    drawRect(0, PAGE_H - 8, PAGE_W, 8, accentRgb);
    y = PAGE_H - MARGIN - 8;

    drawText(input.brand.toUpperCase(), MARGIN, y - 12, 9.5, true, accentRgb);
    y -= 28;
    for (const line of wrapText(input.heading, 40)) {
      drawText(line, MARGIN, y - 16, 21, true, textRgb);
      y -= 27;
    }
    if (input.subhead) {
      y -= 2;
      for (const line of wrapText(input.subhead, 80)) {
        drawText(line, MARGIN, y - 10, 11, false, mutedRgb);
        y -= 16;
      }
    }
    y -= 10;
    drawLine(MARGIN, y, PAGE_W - MARGIN, borderRgb, 1);
    y -= 18;

    if (input.metrics.length > 0) {
      const cols = Math.min(4, input.metrics.length);
      const gap = 10;
      const cardW = (CONTENT_W - gap * (cols - 1)) / cols;
      const cardH = 52;
      for (let i = 0; i < input.metrics.length; i += cols) {
        ensureSpace(cardH + 16);
        const row = input.metrics.slice(i, i + cols);
        row.forEach((m, ci) => {
          const cx = MARGIN + ci * (cardW + gap);
          drawRect(cx, y - cardH, cardW, cardH, surfaceRgb, borderRgb, 0.9);
          drawRect(cx + 10, y - 11, 24, 3.5, accentRgb);
          drawText(m.value.slice(0, 20), cx + 10, y - 28, 13.5, true, textRgb);
          drawText(m.label.slice(0, 26), cx + 10, y - 42, 8.5, false, mutedRgb);
        });
        y -= cardH + 14;
      }
      y -= 4;
    }

    for (let si = 0; si < input.sections.length; si += 1) {
      const sec = input.sections[si]!;
      const subLines = wrapText(sec.summary, 80);
      const itemLines = sec.items.flatMap((it) => wrapText(it, 76).map((l, idx) => (idx === 0 ? `- ${l}` : `  ${l}`)));
      const boxH = 22 + 18 + subLines.length * 15 + (subLines.length > 0 ? 4 : 0) + itemLines.length * 15 + 14;
      ensureSpace(Math.min(boxH + 14, 160));
      drawLine(MARGIN, y, PAGE_W - MARGIN, borderRgb, 0.8);
      y -= 18;
      drawText(`${si + 1}. ${sec.title}`, MARGIN, y - 10, 13, true, textRgb);
      y -= 20;
      for (const line of subLines) {
        ensureSpace(16);
        drawText(line, MARGIN, y - 9, 10.5, false, mutedRgb);
        y -= 15;
      }
      if (subLines.length > 0) y -= 4;
      for (const line of itemLines) {
        ensureSpace(16);
        drawText(line, MARGIN + 8, y - 9, 10.5, false, textRgb);
        y -= 15;
      }
      y -= 12;
    }
  }

  // Footer with page numbers
  pages.forEach((p, idx) => {
    const footer = `Generated by VB Harness  |  Page ${idx + 1} of ${pages.length}`;
    p.push(`BT /F1 8.5 Tf ${mutedRgb[0]} ${mutedRgb[1]} ${mutedRgb[2]} rg 1 0 0 1 ${MARGIN} 18 Tm (${pdfSafeText(footer)}) Tj ET`);
  });

  // Assemble PDF 1.4 objects
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj("");
  const pagesId = addObj("");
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
