// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { inkOn } from "./appearance.ts";

// Pure CSS token parsing, validation, and preview-variable mapping for the Design Playground.
// This module performs zero filesystem I/O so path/secret safety (I12) stays concentrated in design.ts.

export const SCOOT_KEYS = ["palette", "accent", "look", "header", "footer", "background", "motion"] as const;
export type ScootKey = (typeof SCOOT_KEYS)[number];

/** Matches ScootTools's DESIGN and VALUE allowlists so every validated token is safe for `vbs set`. */
export const SCOOT_DESIGN_NAME = /^(?:palette|look|header|footer|background|motion|accent|hero:[a-z][a-z0-9-]{0,39})$/;
export const SCOOT_VALUE = /^(?:#[0-9a-f]{6}|[a-z][a-z0-9-]{0,39})$/i;
export const HEX_COLOR = /^#[0-9a-f]{6}$/i;
export const CSS_VAR_NAME = /^--[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const UNSAFE_CSS_VALUE = /[{}<>;\\\n\r\0]|\/\*|url\s*\(|@import|expression\s*\(|javascript:/i;

const MAX_CSS_TOKENS = 120;

export const SCOOT_CHOICES: Record<Exclude<ScootKey, "accent">, readonly string[]> = {
  palette: ["light", "dark", "warm", "cool", "ink", "sand", "forest", "slate", "mono"],
  look: ["sharp", "soft", "rounded", "pill", "editorial", "minimal", "bold"],
  header: ["clean", "centered", "sticky", "split", "minimal"],
  footer: ["simple", "columns", "minimal", "centered"],
  background: ["plain", "subtle", "grid", "dots", "gradient", "mesh"],
  motion: ["calm", "crisp", "lively", "none"],
};

export const HERO_VARIANTS = ["split", "centered", "editorial", "minimal", "bold", "cards"] as const;

export const PALETTE_SURFACES: Record<string, { bg: string; surface: string; text: string; muted: string; border: string }> = {
  light: { bg: "#ffffff", surface: "#f4f5f7", text: "#14161a", muted: "#5a6270", border: "#e2e5ec" },
  dark: { bg: "#12141a", surface: "#1c1f28", text: "#f2f4f8", muted: "#9aa3b2", border: "#2a2f3d" },
  warm: { bg: "#fcf9f4", surface: "#f4ede2", text: "#251e18", muted: "#6c5f52", border: "#e5dacb" },
  cool: { bg: "#f6f9fc", surface: "#eaf1f8", text: "#132030", muted: "#53677d", border: "#d5e2ef" },
  ink: { bg: "#0d1117", surface: "#161b22", text: "#e6edf3", muted: "#8b949e", border: "#2c333d" },
  sand: { bg: "#f8f3eb", surface: "#efe6d8", text: "#2b231b", muted: "#756556", border: "#dfd2be" },
  forest: { bg: "#0f1914", surface: "#17261f", text: "#eaf4ee", muted: "#93aea0", border: "#273d32" },
  slate: { bg: "#171c26", surface: "#222938", text: "#eef2f8", muted: "#96a2b8", border: "#323c50" },
  mono: { bg: "#fafafa", surface: "#eeeeee", text: "#111111", muted: "#555555", border: "#d9d9d9" },
};

export const LOOK_STYLES: Record<string, { radius: string; buttonRadius: string; font: string; headingWeight: string }> = {
  sharp: { radius: "2px", buttonRadius: "2px", font: "Inter, system-ui, sans-serif", headingWeight: "700" },
  soft: { radius: "10px", buttonRadius: "8px", font: "Inter, system-ui, sans-serif", headingWeight: "650" },
  rounded: { radius: "16px", buttonRadius: "12px", font: "Inter, system-ui, sans-serif", headingWeight: "700" },
  pill: { radius: "20px", buttonRadius: "999px", font: "Inter, system-ui, sans-serif", headingWeight: "650" },
  editorial: { radius: "4px", buttonRadius: "4px", font: "Georgia, 'Times New Roman', serif", headingWeight: "600" },
  minimal: { radius: "6px", buttonRadius: "6px", font: "Inter, system-ui, sans-serif", headingWeight: "550" },
  bold: { radius: "8px", buttonRadius: "6px", font: "Inter, system-ui, sans-serif", headingWeight: "850" },
};

export interface CssToken {
  name: string;
  value: string;
  category: "color" | "font" | "radius" | "spacing" | "other";
  selector: string;
  role?: string;
}

const COLOR_VALUE = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix|color)\s*\()/i;
const COLOR_NAME = /(?:^|-)(?:bg|background|surface|card|panel|text|ink|fg|foreground|accent|primary|secondary|brand|border|line|edge|muted|subtle|color|danger|success|warn|error)(?:-|$)/i;
const FONT_NAME = /(?:^|-)(?:font|family|sans|serif|mono|display|heading|body|typeface)(?:-|$)/i;
const RADIUS_NAME = /(?:^|-)(?:radius|radii|round|rounded|corner)(?:-|$)/i;
const SPACING_NAME = /(?:^|-)(?:space|spacing|gap|pad|padding|margin|container|width|max-w|size|gutter)(?:-|$)/i;

const ROLE_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["bg", /^--(?:page-)?(?:color-)?(?:bg|background)(?:-primary|-base|-main)?$/i],
  ["surface", /^--(?:color-)?(?:surface|card|panel|raised|bg-secondary|bg-subtle|bg-muted)$/i],
  ["text", /^--(?:color-)?(?:text|fg|foreground|ink)(?:-primary|-base|-main)?$/i],
  ["muted", /^--(?:color-)?(?:muted|faint|dim|text-muted|text-secondary|fg-muted)$/i],
  ["border", /^--(?:color-)?(?:border|line|edge|divider)(?:-default|-subtle)?$/i],
  ["accent", /^--(?:color-)?(?:accent|primary|brand)(?:-color|-base|-main)?$/i],
  ["radius", /^--(?:border-)?(?:radius|radii)(?:-md|-base|-default)?$/i],
  ["font", /^--(?:font|font-family|font-sans|font-body|typography-body)$/i],
];

// --- CSS token extraction & patching ---

export function classifyCssToken(name: string, value: string): CssToken["category"] {
  if (COLOR_VALUE.test(value) || COLOR_NAME.test(name)) return "color";
  if (FONT_NAME.test(name)) return "font";
  if (RADIUS_NAME.test(name)) return "radius";
  if (SPACING_NAME.test(name)) return "spacing";
  return "other";
}

function normalizeShortHex(value: string): string {
  const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`.toLowerCase() : value;
}

function inferRoles(cssTokens: CssToken[]): Record<string, string> {
  const roles: Record<string, string> = {};
  for (const [role, pattern] of ROLE_PATTERNS) {
    const match = cssTokens.find((t) => pattern.test(t.name));
    if (match) {
      roles[role] = match.name;
      match.role = role;
    }
  }
  // Fallback role inference when custom names are used (e.g. --brand-blue).
  if (!roles["accent"]) {
    const fallbackAccent = cssTokens.find((t) => t.category === "color" && !Object.values(roles).includes(t.name) && /accent|primary|brand|cta|link/i.test(t.name));
    if (fallbackAccent) {
      roles["accent"] = fallbackAccent.name;
      fallbackAccent.role = "accent";
    }
  }
  if (!roles["radius"]) {
    const fallbackRadius = cssTokens.find((t) => t.category === "radius");
    if (fallbackRadius) {
      roles["radius"] = fallbackRadius.name;
      fallbackRadius.role = "radius";
    }
  }
  if (!roles["font"]) {
    const fallbackFont = cssTokens.find((t) => t.category === "font");
    if (fallbackFont) {
      roles["font"] = fallbackFont.name;
      fallbackFont.role = "font";
    }
  }
  return roles;
}

/** Extract CSS custom properties from :root / html / theme blocks using a linear brace scanner. */
export function extractCssTokens(cssText: string): { cssTokens: CssToken[]; tokens: Record<string, string>; roles: Record<string, string> } {
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const cssTokens: CssToken[] = [];
  const seen = new Map<string, CssToken>();

  const parseBlock = (source: string, inheritedTheme = false): void => {
    let pos = 0;
    while (pos < source.length && cssTokens.length < MAX_CSS_TOKENS) {
      const open = source.indexOf("{", pos);
      if (open === -1) break;
      const header = source.slice(pos, open).trim();
      let depth = 1;
      let i = open + 1;
      while (i < source.length && depth > 0) {
        if (source[i] === "{") depth += 1;
        else if (source[i] === "}") depth -= 1;
        i += 1;
      }
      const body = source.slice(open + 1, Math.max(open + 1, i - 1));
      pos = i;

      if (/^@(?:media|supports|layer)\b/i.test(header)) {
        // Keep base :root tokens first; only collect nested media blocks if not dark-only override.
        if (!/prefers-color-scheme\s*:\s*dark/i.test(header)) parseBlock(body, inheritedTheme);
        continue;
      }
      if (header.startsWith("@")) continue;

      const isRootLike = inheritedTheme || /(?:^|[\s,+>])(?::root|html|\[data-theme|\[data-mode)/i.test(header);
      if (!isRootLike) continue;

      const selector = header.replace(/\s+/g, " ").slice(0, 60);
      for (const decl of body.split(";")) {
        const colon = decl.indexOf(":");
        if (colon === -1) continue;
        const name = decl.slice(0, colon).trim();
        const rawValue = decl.slice(colon + 1).trim();
        if (!CSS_VAR_NAME.test(name) || rawValue === "" || rawValue.length > 160 || UNSAFE_CSS_VALUE.test(rawValue)) continue;
        if (seen.has(name)) continue;
        const value = normalizeShortHex(rawValue);
        const tok: CssToken = { name, value, category: classifyCssToken(name, value), selector };
        seen.set(name, tok);
        cssTokens.push(tok);
        if (cssTokens.length >= MAX_CSS_TOKENS) break;
      }
    }
  };

  parseBlock(cleaned);
  const roles = inferRoles(cssTokens);
  const tokens: Record<string, string> = {};
  for (const tok of cssTokens) tokens[tok.name] = tok.value;
  return { cssTokens, tokens, roles };
}

/** Patch :root CSS custom properties cleanly in-place, adding missing ones inside the first :root block. */
export function patchCssRootTokens(existingCss: string, updates: Record<string, string>): string {
  const remaining = new Map(Object.entries(updates));
  let patched = existingCss.replace(/(:root\b[^{]*\{)([^}]*)(\})/g, (_whole, open: string, body: string, close: string) => {
    let nextBody = body;
    for (const [name, value] of [...remaining.entries()]) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(^|[;{\\s])(${escaped}\\s*:\\s*)([^;{}]+)(;|(?=\s*$))`);
      if (re.test(nextBody)) {
        nextBody = nextBody.replace(re, (_match, prefix: string, before: string, _old: string, after: string) => `${prefix}${before}${value}${after}`);
        remaining.delete(name);
      }
    }
    return `${open}${nextBody}${close}`;
  });

  if (remaining.size > 0) {
    const extraLines = [...remaining.entries()].map(([k, v]) => `  ${k}: ${v};`).join("\n");
    const rootMatch = /:root\s*\{/.exec(patched);
    if (rootMatch !== null) {
      const insertAt = rootMatch.index + rootMatch[0].length;
      patched = `${patched.slice(0, insertAt)}\n${extraLines}${patched.slice(insertAt)}`;
    } else {
      patched = `${patched.trimEnd()}\n\n:root {\n${extraLines}\n}\n`;
    }
  }
  return patched;
}

// --- Preview CSS variables & token validation ---

/** Convert Scoot design tokens to live CSS custom properties for the artboard preview. */
export function scootTokensToCssVars(tokens: Record<string, string>): Record<string, string> {
  const palette = PALETTE_SURFACES[tokens["palette"] ?? "light"] ?? PALETTE_SURFACES["light"]!;
  const look = LOOK_STYLES[tokens["look"] ?? "soft"] ?? LOOK_STYLES["soft"]!;
  const accent = HEX_COLOR.test(tokens["accent"] ?? "") ? tokens["accent"]! : "#2563eb";
  const fontOverride = tokens["font"];
  const font = fontOverride === "editorial" || fontOverride === "serif"
    ? "Georgia, 'Times New Roman', serif"
    : fontOverride === "mono"
      ? '"Cascadia Code", ui-monospace, Menlo, Consolas, monospace'
      : fontOverride === "sans" || fontOverride === "geometric"
        ? "Inter, system-ui, sans-serif"
        : look.font;
  return {
    "--pg-bg": palette.bg,
    "--pg-surface": palette.surface,
    "--pg-text": palette.text,
    "--pg-muted": palette.muted,
    "--pg-border": palette.border,
    "--pg-accent": accent,
    "--pg-on-accent": inkOn(accent),
    "--pg-radius": look.radius,
    "--pg-btn-radius": look.buttonRadius,
    "--pg-font": font,
    "--pg-heading-weight": look.headingWeight,
  };
}

/** Map generic CSS custom properties to the playground's preview CSS variables. */
export function cssTokensToPreviewVars(tokens: Record<string, string>, roles: Record<string, string>): Record<string, string> {
  const val = (role: string, fallback: string): string => {
    const prop = roles[role];
    const direct = prop ? tokens[prop] : undefined;
    return direct && direct.trim() !== "" ? direct.trim() : fallback;
  };
  const accent = val("accent", "#2563eb");
  const radius = val("radius", "10px");
  return {
    ...tokens,
    "--pg-bg": val("bg", "#ffffff"),
    "--pg-surface": val("surface", "#f4f5f7"),
    "--pg-text": val("text", "#14161a"),
    "--pg-muted": val("muted", "#5a6270"),
    "--pg-border": val("border", "#d8dde6"),
    "--pg-accent": accent,
    "--pg-on-accent": HEX_COLOR.test(accent) ? inkOn(accent) : "#ffffff",
    "--pg-radius": radius,
    "--pg-btn-radius": radius,
    "--pg-font": val("font", "Inter, system-ui, sans-serif"),
    "--pg-heading-weight": "700",
  };
}

/** Validate incoming token map and produce live CSS override payloads, Scoot commands, and a clean build prompt. */
export function validateDesignTokens(kind: "scoot" | "css", rawTokens: unknown, roles: Record<string, string> = {}): {
  tokens: Record<string, string>;
  cssVars: Record<string, string>;
  cssText: string;
  commands: string[];
  prompt: string;
} {
  if (!isObject(rawTokens)) throw new ParseError("tokens: expected an object");
  const entries = Object.entries(rawTokens);
  if (entries.length === 0) throw new ParseError("tokens: provide at least one token");
  if (entries.length > 80) throw new ParseError("tokens: at most 80 tokens at once");

  const tokens: Record<string, string> = {};
  const commands: string[] = [];

  if (kind === "scoot") {
    for (const [key, rawVal] of entries) {
      if (typeof rawVal !== "string") throw new ParseError(`tokens.${key}: expected a string`);
      const value = rawVal.trim();
      if (!SCOOT_DESIGN_NAME.test(key)) {
        throw new ParseError(`tokens.${key.slice(0, 40)}: must be one of palette, look, header, footer, background, motion, accent, or hero:<page>`);
      }
      if (key === "accent" && !HEX_COLOR.test(value)) {
        throw new ParseError("tokens.accent: expected a 6-digit hex colour such as #2563eb");
      }
      if (!SCOOT_VALUE.test(value)) {
        throw new ParseError(`tokens.${key}: invalid value ${JSON.stringify(value.slice(0, 40))}`);
      }
      tokens[key] = key === "accent" ? value.toLowerCase() : value;
      commands.push(`vbs set ${key} ${tokens[key]}`);
    }
    const cssVars = scootTokensToCssVars(tokens);
    const cssText = formatCssRoot(cssVars);
    const summary = Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join(", ");
    const prompt = `Update the VB Scoot site design tokens (${summary}) using scoot_design and verify with doctor and build.`;
    return { tokens, cssVars, cssText, commands, prompt };
  }

  for (const [key, rawVal] of entries) {
    if (!CSS_VAR_NAME.test(key)) throw new ParseError(`tokens.${key.slice(0, 40)}: expected a CSS custom property like --accent`);
    if (typeof rawVal !== "string") throw new ParseError(`tokens.${key}: expected a string`);
    const value = rawVal.trim();
    if (value === "" || value.length > 160 || UNSAFE_CSS_VALUE.test(value)) {
      throw new ParseError(`tokens.${key}: invalid or unsafe CSS value`);
    }
    tokens[key] = value;
  }
  const cssVars = cssTokensToPreviewVars(tokens, roles);
  const cssText = formatCssRoot(tokens);
  const summary = Object.entries(tokens).map(([k, v]) => `${k}: ${v}`).join("; ");
  const prompt = `Update the project's theme CSS custom properties in :root (${summary}) and ensure contrast and layout look clean.`;
  return { tokens, cssVars, cssText, commands, prompt };
}

export function safeSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "home";
}

/** Update a vbs.json file's design section cleanly (used when applying tokens to a settled run branch without vb-scoot binary). */
export function patchScootJsonText(existingText: string, tokens: Record<string, string>): string {
  let parsed: Json = {};
  try {
    const raw = JSON.parse(existingText) as unknown;
    if (isObject(raw)) parsed = raw;
  } catch {
    throw new ParseError("vbs.json is not valid JSON");
  }
  const design: Json = isObject(parsed["design"]) ? { ...parsed["design"] } : {};
  for (const [key, value] of Object.entries(tokens)) {
    if (key.startsWith("hero:")) {
      const slug = key.slice(5);
      const pages = parsed["pages"];
      if (Array.isArray(pages)) {
        parsed["pages"] = pages.map((p) => (isObject(p) && safeSlug(String(p["slug"] ?? p["id"] ?? "home")) === slug ? { ...p, hero: value } : p));
      } else if (isObject(pages) && isObject(pages[slug])) {
        parsed["pages"] = { ...pages, [slug]: { ...pages[slug], hero: value } };
      } else {
        design[key] = value;
      }
    } else {
      design[key] = value;
    }
  }
  parsed["design"] = design;
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

export function formatCssRoot(vars: Record<string, string>): string {
  const lines = Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`);
  return lines.length === 0 ? "" : `:root {\n${lines.join("\n")}\n}\n`;
}
