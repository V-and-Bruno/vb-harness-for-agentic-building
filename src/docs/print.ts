// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// All pages of a finished site as one long page for paper: a cover, the contents, then the pages in order. Links between pages lead to their
// place in the same document, so they can still be clicked in the PDF.

export interface PrintBook { title: string; promise: string; closing: string; logo: string | null; styles: readonly string[]; pages: readonly { name: string; title: string; html: string }[]; date: string }

const text = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** @returns what is inside the element that begins at the first match of a tag, by counting its own kind */
export function insideOf(html: string, open: RegExp): string {
  const start = open.exec(html);
  if (start === null) return "";
  const name = /^<(\w+)/.exec(start[0])![1]!;
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "g");
  const from = tags.lastIndex = start.index + start[0].length;
  let depth = 1;
  for (let m = tags.exec(html); m !== null; m = tags.exec(html)) if ((depth += m[1] === "/" ? -1 : 1) === 0) return html.slice(from, m.index);
  return "";
}

/** @returns a page's own text, with ids and links that are right in the long page */
export function forPaper(html: string, name: string, names: ReadonlySet<string>): string {
  const body = insideOf(html, /<div[^>]*class="[^"]*\bsl-markdown-content\b[^"]*"[^>]*>/).replace(/<script\b[^]*?<\/script>|<starlight-[a-z-]+[^>]*>|<\/starlight-[a-z-]+>|<a[^>]*class="[^"]*sl-anchor-link[^"]*"[^>]*>[^]*?<\/a>|<button\b[^]*?<\/button>/g, "").replaceAll(' loading="lazy"', "");
  return body.replace(/\s(id|href|aria-labelledby|aria-describedby)="([^"]*)"/g, (all: string, attribute: string, value: string) => {
    if (attribute !== "href") return ` ${attribute}="${value.split(/\s+/).map((v) => `${name}--${v}`).join(" ")}"`;
    if (value.startsWith("#")) return ` href="#${name}--${value.slice(1)}"`;
    const m = /^\/(?:([a-z0-9-]+)\/)?(?:#(.*))?$/.exec(value);
    if (m === null) return all;
    if (m[1] === undefined) return ' href="#contents"';
    return names.has(m[1]) ? ` href="#${m[1]}${m[2] === undefined ? "" : `--${m[2]}`}"` : "";
  });
}

export function printPage(b: PrintBook): string {
  const names = new Set(b.pages.map((p) => p.name));
  return `<!doctype html>
<html lang="en" data-theme="light"><head><meta charset="utf-8"><title>${text(b.title)}</title>
${b.styles.join("\n")}
<style>
@page { size: A4; margin: 18mm 17mm 20mm; @bottom-center { content: counter(page); font: 9pt sans-serif; color: #777; } }
@page :first { margin: 0; @bottom-center { content: none; } }
html { color-scheme: light; }
body { background: #fff; margin: 0; font-size: 10.5pt; }
.cover { height: 297mm; box-sizing: border-box; padding: 62mm 24mm 24mm; display: flex; flex-direction: column; background: linear-gradient(160deg, var(--sl-color-accent-low), #fff 62%); print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.cover img { width: 34mm; max-height: 34mm; object-fit: contain; object-position: left; margin-bottom: 12mm; }
.cover h1 { margin: 0 0 6mm; font: 800 38pt/1.08 var(--vb-headings); letter-spacing: -0.02em; color: var(--sl-color-white); }
.cover p { margin: 0; max-width: 125mm; font-size: 15pt; line-height: 1.45; color: var(--sl-color-gray-2); }
.cover small { margin-top: auto; font-size: 10pt; color: var(--sl-color-gray-3); }
.contents { break-before: page; break-after: page; }
.contents h2, article > h1 { font: 800 24pt/1.15 var(--vb-headings); letter-spacing: -0.015em; color: var(--sl-color-white); margin: 0 0 7mm; }
.contents ol { list-style: none; margin: 0; padding: 0; }
.contents li { border-bottom: 0.3mm solid var(--sl-color-gray-6); }
.contents a { display: block; padding: 3.2mm 0; font-size: 13pt; text-decoration: none; color: var(--sl-color-accent); }
article + article { break-before: page; }
h2, h3, h4 { break-after: avoid; }
pre, figure, .vb-picture, .vb-cards li, .vb-steps li, .starlight-aside, tr { break-inside: avoid; }
.sl-markdown-content pre, .expressive-code pre { white-space: pre-wrap !important; overflow-wrap: anywhere; }
.vb-cards > ul { grid-template-columns: 1fr 1fr; }
.vb-night { display: none; }
.vb-picture img { max-height: 110mm; }
.vb-steps > ol > li::before, .vb-cards li, .vb-big, .starlight-aside, pre { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.last { margin-top: 14mm; font: 600 13pt/1.45 var(--vb-headings); color: var(--sl-color-accent); }
</style></head><body>
<section class="cover">${b.logo === null ? "" : `<img src="${text(b.logo)}" alt="">`}<h1>${text(b.title)}</h1><p>${text(b.promise)}</p><small>${text(b.date)}</small></section>
<nav class="contents" id="contents"><h2>${text(b.title)}</h2><ol>${b.pages.map((p) => `<li><a href="#${p.name}">${text(p.title)}</a></li>`).join("")}</ol></nav>
${b.pages.map((p) => `<article id="${p.name}"><h1>${text(p.title)}</h1><div class="sl-markdown-content">${forPaper(p.html, p.name, names)}</div></article>`).join("\n")}
${b.closing === "" ? "" : `<p class="last">${text(b.closing)}</p>`}
</body></html>`;
}

/**
 * Browsers write a bookmark twice into its own title when its heading is the first thing on a sheet ("StartStart"). Mended in place, with
 * blanks for what is left over, so that every address in the file stays right.
 */
export function mendBookmarks(pdf: Uint8Array, titles: readonly string[]): Uint8Array {
  const wanted = new Set(titles.map((t) => `${t}${t}`));
  const utf16 = (hex: string): string => Buffer.from(hex.slice(4), "hex").swap16().toString("utf16le");
  const source = Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength).toString("latin1");
  const out = source.replace(/\/Title (?:\(((?:\\[^]|[^\\)])*)\)|<(feff(?:[0-9a-f]{4})*)>)/gi, (all: string, plain: string | undefined, hex: string | undefined) => {
    if (plain !== undefined) return wanted.has(plain.replace(/\\([()\\])/g, "$1")) ? `/Title (${plain.slice(0, plain.length / 2)})`.padEnd(all.length) : all;
    return hex !== undefined && wanted.has(utf16(hex)) ? `/Title <${hex.slice(0, 4)}${hex.slice(4, 4 + (hex.length - 4) / 2)}>`.padEnd(all.length) : all;
  });
  return Buffer.from(out, "latin1");
}
