// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { type Json, isObject } from "../parse.ts";
import { asciiCapitalize } from "../text.ts";

const MAX_TEXT = 200;
/** Their children are drawing detail, not structure. */
const LEAVES = ["VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "STAR", "REGULAR_POLYGON"];

/**
 * A Figma node tree as short indented text: what a model needs to build it (structure, sizes, spacing, colours, type and
 * wording) without the raw JSON, which is many times longer and mostly drawing data.
 * @param node a node from the Figma API
 * @returns one line per visible node
 */
export function outlineLines(node: unknown, depth = 0): string[] {
  if (!isObject(node) || node["visible"] === false) return [];
  const own = `${"  ".repeat(depth)}${describe(node)}`;
  if (LEAVES.includes(String(node["type"])) || !Array.isArray(node["children"])) return [own];
  return [own, ...node["children"].flatMap((child) => outlineLines(child, depth + 1))];
}

function describe(node: Json): string {
  const kind = asciiCapitalize(String(node["type"] ?? "").replaceAll("_", " "));
  const box = isObject(node["absoluteBoundingBox"]) ? node["absoluteBoundingBox"] : {};
  const [w, h] = [num(box["width"]), num(box["height"])];
  const head = `${kind} ${quoted(node["name"])}${w === null || h === null ? "" : ` ${short(w)}x${short(h)}`}`.trim();
  const opacity = percent(num(node["opacity"]) ?? 1);
  const details = [...text(node), ...layout(node), paint("fill", node["fills"]), stroke(node), radius(node), opacity < 100 ? `opacity ${opacity}%` : null].filter((d) => d !== null);
  return details.length === 0 ? head : `${head}: ${details.join(", ")}`;
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** 24, not 24.0 */
const short = (value: number): string => String(Math.round(value * 100) / 100);
const percent = (share: number): number => Math.min(Math.max(Math.round(share * 100), 0), 100);
const lower = (value: string): string => value.toLowerCase().replaceAll("_", "-");

/** JSON quoting keeps a line break in a layer's text from starting a line of the outline. */
function quoted(value: unknown): string {
  const s = typeof value === "string" ? value : "";
  return JSON.stringify(s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}...` : s);
}

function text(node: Json): (string | null)[] {
  if (node["type"] !== "TEXT") return [];
  const style = isObject(node["style"]) ? node["style"] : {};
  const [size, height] = [num(style["fontSize"]), num(style["lineHeightPx"])];
  const align = style["textAlignHorizontal"];
  const font = [style["fontFamily"], style["fontWeight"], style["italic"] === true ? "italic" : null, size === null ? null : `${short(size)}px`].filter((p) => p != null).join(" ");
  return [quoted(node["characters"]), font || null, height === null ? null : `line height ${short(height)}`,
    typeof align === "string" && align !== "LEFT" ? `align ${align.toLowerCase()}` : null];
}

function layout(node: Json): (string | null)[] {
  const mode = node["layoutMode"];
  if (mode !== "HORIZONTAL" && mode !== "VERTICAL") return [];
  const pads = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"].map((key) => num(node[key]) ?? 0);
  const gap = num(node["itemSpacing"]) ?? 0;
  const alignment = (label: string, value: unknown): string | null => (typeof value === "string" && value !== "MIN" ? `${label} ${lower(value)}` : null);
  return [mode.toLowerCase(), node["layoutWrap"] === "WRAP" ? "wrap" : null, gap > 0 ? `gap ${short(gap)}` : null,
    pads.some((p) => p > 0) ? `padding ${pads.map(short).join(" ")}` : null, alignment("justify", node["primaryAxisAlignItems"]), alignment("align", node["counterAxisAlignItems"])];
}

/** @returns the top visible paint that is not transparent, the one that shows */
function paint(label: string, paints: unknown): string | null {
  const shown = (Array.isArray(paints) ? paints : []).filter(isObject).filter((p) => p["visible"] !== false && alpha(p) > 0).at(-1);
  if (shown === undefined) return null;
  if (shown["type"] !== "SOLID") return `${label} ${shown["type"] === "IMAGE" ? "image" : String(shown["type"] ?? "").toLowerCase().replaceAll("_", " ")}`;
  const color = isObject(shown["color"]) ? shown["color"] : {};
  const channels = ["r", "g", "b"].map((k) => num(color[k]));
  if (channels.includes(null)) return null;
  const hex = channels.map((c) => Math.min(Math.max(Math.round((c ?? 0) * 255), 0), 255).toString(16).padStart(2, "0")).join("").toUpperCase();
  const visible = percent(alpha(shown));
  return `${label} #${hex}${visible < 100 ? ` at ${visible}%` : ""}`;
}

function alpha(p: Json): number {
  return (num(p["opacity"]) ?? 1) * (num(isObject(p["color"]) ? p["color"]["a"] : null) ?? 1);
}

function stroke(node: Json): string | null {
  const line = paint("stroke", node["strokes"]);
  if (line === null) return null;
  const sides = node["individualStrokeWeights"];
  const weights = isObject(sides) ? ["top", "right", "bottom", "left"].map((k) => num(sides[k]) ?? 0) : [num(node["strokeWeight"])].filter((w) => w !== null);
  if (weights.length === 0) return line;
  return weights.some((w) => w > 0) ? `${line} ${weights.map((w) => `${short(w)}px`).join(" ")}` : null;
}

function radius(node: Json): string | null {
  const one = num(node["cornerRadius"]) ?? 0;
  if (one > 0) return `radius ${short(one)}`;
  const given = node["rectangleCornerRadii"];
  const corners = Array.isArray(given) ? given.map(num).filter((c) => c !== null) : [];
  return corners.length === 4 && corners.some((c) => c > 0) ? `radius ${corners.map(short).join(" ")}` : null;
}
