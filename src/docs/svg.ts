// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";

// An SVG from anywhere can hold scripts, load things from outside and swallow the page around it. Only what draws is kept: elements and
// attributes on these lists. Everything else is left out, with what is inside it.

const ELEMENTS = new Set(["svg", "g", "defs", "symbol", "use", "title", "desc", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath", "linearGradient", "radialGradient", "stop",
  "clipPath", "mask", "pattern", "marker", "filter", "feGaussianBlur", "feOffset", "feBlend", "feColorMatrix", "feComposite", "feFlood", "feMerge", "feMergeNode", "feDropShadow", "feMorphology", "feTurbulence", "feDisplacementMap",
  "feComponentTransfer", "feFuncA", "feFuncR", "feFuncG", "feFuncB", "switch", "style"]);
const ATTRIBUTES = /^(?:xmlns|xmlns:xlink|xml:space|version|id|class|style|viewBox|preserveAspectRatio|width|height|[xyrzk]|[xy][12]|[cdfr][xy]|r[xy]|fr|d|points|transform|transform-origin|opacity|color|fill(?:-[a-z]+)?|stroke(?:-[a-z]+)?|clip-path|clip-rule|clipPathUnits|clip|mask|mask-type|maskUnits|maskContentUnits|marker(?:-start|-mid|-end)?|marker(?:Width|Height|Units)|ref[XY]|orient|filter|filterUnits|primitiveUnits|flood-[a-z]+|gradient(?:Units|Transform)|spreadMethod|offset|stop-[a-z]+|pattern(?:Units|ContentUnits|Transform)|font(?:-[a-z]+)?|text-[a-z]+|textLength|lengthAdjust|letter-spacing|word-spacing|dominant-baseline|alignment-baseline|baseline-shift|writing-mode|direction|startOffset|method|spacing|side|rotate|visibility|display|overflow|vector-effect|paint-order|shape-rendering|image-rendering|mix-blend-mode|isolation|pathLength|in2?|result|std?Deviation|stdDeviation|mode|type|values|operator|k[1-4]|dx|dy|radius|baseFrequency|numOctaves|seed|stitchTiles|scale|[xy]ChannelSelector|tableValues|slope|intercept|amplitude|exponent|color-interpolation(?:-filters)?|role|aria-[a-z]+|href|xlink:href)$/;
const OUTSIDE = /url\(\s*(?!['"]?#)|@import|expression\(|javascript:|-moz-binding|\\/i;
const TOKEN = /<!--[^]*?-->|<!\[CDATA\[([^]*?)\]\]>|<\?[^]*?\?>|<!DOCTYPE[^[>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/gy;
const MAX = 3_000_000;

const plain = (s: string): string => s.replace(/&#x([0-9a-f]{1,6});|&#(\d{1,7});/gi, (_, h: string | undefined, d: string | undefined) => {
  const code = h === undefined ? Number(d) : parseInt(h, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const safe = (s: string): string => s.replace(/&(?!(?:amp|lt|gt|quot|apos);)/g, "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** @returns an SVG that only draws. @throws ParseError when it is none, or cannot be read for sure */
export function cleanSvg(source: string): string {
  const text = source.replace(/^\uFEFF/, "").trim();
  if (text.length > MAX) throw new ParseError("the SVG is larger than 3 MB");
  if (/<!ENTITY/i.test(text)) throw new ParseError("the SVG defines words of its own, which can hide what it does");
  const out: string[] = [];
  const open: { name: string; isKept: boolean }[] = [];
  let hidden = 0;
  let count = 0;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const m = TOKEN.exec(text);
    if (m === null) throw new ParseError("the SVG is damaged");
    const [, data, close, name, attributes = "", self, words] = m;
    const inStyle = open.at(-1)?.name === "style";
    if (words !== undefined || data !== undefined) {
      const said = plain(words ?? data ?? "");
      if (hidden === 0 && open.length > 0 && !(inStyle && OUTSIDE.test(said))) out.push(data === undefined ? safe(said) : safe(said.replaceAll("&", "&amp;")));
    } else if (close !== undefined) {
      const last = open.pop();
      if (last?.name !== close) throw new ParseError("the SVG is damaged");
      if (!last.isKept) hidden -= 1;
      else if (hidden === 0) out.push(`</${close}>`);
    } else if (name !== undefined) {
      count += 1;
      if (open.length === 0 && (name !== "svg" || out.length > 0)) throw new ParseError("this is not an SVG picture");
      const isKept = ELEMENTS.has(name);
      if (isKept && hidden === 0) out.push(`<${name}${kept(attributes)}${self === "/" ? "/" : ""}>`);
      if (self !== "/") {
        open.push({ name, isKept });
        if (!isKept) hidden += 1;
      }
    }
  }
  if (open.length > 0 || count === 0) throw new ParseError("this is not a whole SVG picture");
  const svg = out.join("");
  return /^<svg[^>]*\sxmlns=/.test(svg) ? svg : svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
}

function kept(attributes: string): string {
  let out = "";
  for (const [, name = "", raw = ""] of attributes.matchAll(/([\w:.-]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
    const value = plain(raw.slice(1, -1));
    if (!ATTRIBUTES.test(name) || OUTSIDE.test(value) || (name.startsWith("xmlns") && !/^http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)$/.test(value))) continue;
    if (/href$/.test(name) && !value.startsWith("#")) continue;
    out += ` ${name}="${safe(value)}"`;
  }
  return out;
}
