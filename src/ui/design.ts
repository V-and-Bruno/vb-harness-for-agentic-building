// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError } from "../errors.ts";
import { basename, isDir, isFile, join, readJson, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { isProtected, normalizePath, resolveInWorktree } from "../repo/paths.ts";
import { inkOn } from "./appearance.ts";
import { SECRETS } from "./chat-tools.ts";

// Live Design Playground state, token validation, and CSS override builder.
// Every file read is bounded to the project root and refuses secret or protected paths (I12).
// Token tweaks stay live in memory until explicitly applied to a run branch or detached preview copy (I11).

export const SCOOT_KEYS = ["palette", "accent", "look", "header", "footer", "background", "motion"] as const;
export type ScootKey = (typeof SCOOT_KEYS)[number];

/** Matches ScootTools's DESIGN and VALUE allowlists so every validated token is safe for `vbs set`. */
export const SCOOT_DESIGN_NAME = /^(?:palette|look|header|footer|background|motion|accent|hero:[a-z][a-z0-9-]{0,39})$/;
export const SCOOT_VALUE = /^(?:#[0-9a-f]{6}|[a-z][a-z0-9-]{0,39})$/i;
export const HEX_COLOR = /^#[0-9a-f]{6}$/i;
export const CSS_VAR_NAME = /^--[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const UNSAFE_CSS_VALUE = /[{}<>;\\\n\r\0]|\/\*|url\s*\(|@import|expression\s*\(|javascript:/i;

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

export interface DesignSection {
  id: string;
  kind: string;
  title: string;
  variant: string;
  summary: string;
  designKey?: string;
}

export interface DesignPage {
  slug: string;
  title: string;
  route: string;
  hero?: string;
  placeholder?: boolean;
  sections: DesignSection[];
}

export interface CssToken {
  name: string;
  value: string;
  category: "color" | "font" | "radius" | "spacing" | "other";
  selector: string;
  role?: string;
}

export interface DesignState {
  kind: "scoot" | "css";
  project: string;
  run: string | null;
  stack: string | null;
  siteName: string;
  previewUrl: string | null;
  routes: string[];
  tokens: Record<string, string>;
  choices: Record<string, string[]>;
  pages: DesignPage[];
  stylesheet: string | null;
  stylesheets: string[];
  cssTokens: CssToken[];
  roles: Record<string, string>;
  cssVars: Record<string, string>;
}

export interface TokenPreviewResult {
  ok: true;
  applied: "live" | "run" | "preview";
  kind: "scoot" | "css";
  tokens: Record<string, string>;
  cssVars: Record<string, string>;
  cssText: string;
  commands: string[];
  prompt: string;
  commit?: string;
}

/** Check a relative path against both stack protectedPaths and SECRETS (I12). */
export function resolveSafeDesignPath(root: string, rel: string, protectedPaths: readonly string[] = []): string {
  const normalized = normalizePath(rel);
  const allProtected = [...protectedPaths, ...SECRETS];
  if (isProtected(normalized, allProtected)) {
    throw new PathError(`${JSON.stringify(rel)} is a protected path`, "edit.protected_path");
  }
  return resolveInWorktree(root, normalized, allProtected);
}

/** Inspect a project root (or run worktree) and return its DesignState for the Live Design Playground. */
export function inspectDesignState(options: {
  root: string;
  project: string;
  stackName: string | null;
  runId?: string | null;
  previewUrl?: string | null;
  protectedPaths?: readonly string[];
  stylesheet?: string | null;
}): DesignState {
  const { root, project, stackName, runId = null, previewUrl = null, protectedPaths = [], stylesheet = null } = options;
  if (!isDir(root)) throw new ParseError("project folder does not exist");
  if (stylesheet !== null && stylesheet.trim() !== "") {
    // Always validate explicit stylesheet parameter even on Scoot projects to enforce I12.
    resolveSafeDesignPath(root, stylesheet, protectedPaths);
  }
  const hasScoot = isFile(join(root, "vbs.json"));
  if (hasScoot && (stylesheet === null || stylesheet.trim() === "")) {
    return readScootDesign({ root, project, stackName: stackName ?? "scoot", runId, previewUrl, protectedPaths });
  }
  return readCssProjectDesign({ root, project, stackName, runId, previewUrl, protectedPaths, stylesheet });
}

function readScootDesign(options: {
  root: string;
  project: string;
  stackName: string;
  runId: string | null;
  previewUrl: string | null;
  protectedPaths: readonly string[];
}): DesignState {
  const { root, project, stackName, runId, previewUrl, protectedPaths } = options;
  const full = resolveSafeDesignPath(root, "vbs.json", protectedPaths);
  let raw: Json = {};
  try {
    const parsed = readJson(full);
    if (isObject(parsed)) raw = parsed;
  } catch {
    raw = {};
  }

  const designBag = isObject(raw["design"]) ? raw["design"] : isObject(raw["theme"]) ? raw["theme"] : isObject(raw["tokens"]) ? raw["tokens"] : {};
  const siteBag = isObject(raw["site"]) ? raw["site"] : {};

  const pick = (key: ScootKey, fallback: string): string => {
    const candidate = designBag[key] ?? raw[key];
    if (typeof candidate === "string" && SCOOT_VALUE.test(candidate.trim())) return candidate.trim();
    return fallback;
  };

  const tokens: Record<string, string> = {
    palette: pick("palette", "light"),
    accent: pick("accent", "#2563eb"),
    look: pick("look", "soft"),
    header: pick("header", "clean"),
    footer: pick("footer", "simple"),
    background: pick("background", "plain"),
    motion: pick("motion", "calm"),
  };

  const siteName = firstString(siteBag["name"], siteBag["title"], raw["name"], raw["title"], project);
  const pages = extractScootPages(raw, siteName, tokens);
  for (const page of pages) {
    if (page.hero && SCOOT_VALUE.test(page.hero)) {
      tokens[`hero:${page.slug}`] = page.hero;
    }
  }

  const choices: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(SCOOT_CHOICES)) {
    const current = tokens[key];
    choices[key] = current && !list.includes(current) ? [current, ...list] : [...list];
  }
  choices["hero"] = [...HERO_VARIANTS];

  const routes = [...new Set(["/", ...pages.map((p) => p.route)])];
  return {
    kind: "scoot",
    project,
    run: runId,
    stack: stackName,
    siteName,
    previewUrl,
    routes,
    tokens,
    choices,
    pages,
    stylesheet: null,
    stylesheets: [],
    cssTokens: [],
    roles: {},
    cssVars: scootTokensToCssVars(tokens),
  };
}

function extractScootPages(raw: Json, siteName: string, tokens: Record<string, string>): DesignPage[] {
  const out: DesignPage[] = [];
  const rawPages = raw["pages"];
  if (Array.isArray(rawPages)) {
    for (const entry of rawPages) {
      if (!isObject(entry)) continue;
      const slug = safeSlug(firstString(entry["slug"], entry["id"], entry["name"], "home"));
      const title = firstString(entry["title"], entry["name"], titleCase(slug));
      const route = slug === "home" || slug === "index" ? "/" : `/${slug}`;
      const hero = typeof entry["hero"] === "string" && SCOOT_VALUE.test(entry["hero"]) ? entry["hero"] : undefined;
      const sections = parseScootSections(entry["sections"], slug, hero);
      out.push({ slug, title, route, ...(hero ? { hero } : {}), sections });
    }
  } else if (isObject(rawPages)) {
    for (const [key, value] of Object.entries(rawPages)) {
      if (!isObject(value)) continue;
      const slug = safeSlug(key);
      const title = firstString(value["title"], value["name"], titleCase(slug));
      const route = slug === "home" || slug === "index" ? "/" : `/${slug}`;
      const hero = typeof value["hero"] === "string" && SCOOT_VALUE.test(value["hero"]) ? value["hero"] : undefined;
      const sections = parseScootSections(value["sections"], slug, hero);
      out.push({ slug, title, route, ...(hero ? { hero } : {}), sections });
    }
  }

  if (out.length === 0) {
    const heroVariant = tokens["hero:home"] ?? "split";
    out.push({
      slug: "home",
      title: siteName,
      route: "/",
      hero: heroVariant,
      placeholder: true,
      sections: [
        { id: "home/hero", kind: "hero", title: "Hero Banner", variant: heroVariant, summary: "Headline, value proposition, and primary call to action", designKey: "hero:home" },
        { id: "home/features", kind: "features", title: "Highlights Grid", variant: tokens["look"] ?? "soft", summary: "Three structured cards showcasing core offerings" },
        { id: "home/cta", kind: "cta", title: "Call to Action", variant: tokens["palette"] ?? "light", summary: "Focused conversion strip with accent action button" },
        { id: "home/footer", kind: "footer", title: "Footer", variant: tokens["footer"] ?? "simple", summary: "Navigation links and brand details", designKey: "footer" },
      ],
    });
  }
  return out;
}

function parseScootSections(rawSections: unknown, slug: string, heroVariant?: string): DesignSection[] {
  const out: DesignSection[] = [];
  if (Array.isArray(rawSections)) {
    rawSections.forEach((sec, index) => {
      if (typeof sec === "string") {
        const kind = safeSlug(sec);
        out.push({
          id: `${slug}/${kind}-${index}`,
          kind,
          title: titleCase(kind),
          variant: kind === "hero" ? (heroVariant ?? "split") : "default",
          summary: `${titleCase(kind)} section`,
          ...(kind === "hero" ? { designKey: `hero:${slug}` } : {}),
        });
      } else if (isObject(sec)) {
        const kind = safeSlug(firstString(sec["kind"], sec["type"], sec["id"], `section-${index + 1}`));
        const title = firstString(sec["title"], sec["heading"], titleCase(kind));
        const variant = firstString(sec["variant"], sec["design"], sec["layout"], kind === "hero" ? (heroVariant ?? "split") : "default");
        const summary = firstString(sec["summary"], sec["subtitle"], sec["description"], `${title} (${variant})`);
        out.push({
          id: `${slug}/${firstString(sec["id"], `${kind}-${index}`)}`,
          kind,
          title,
          variant,
          summary,
          ...(kind === "hero" ? { designKey: `hero:${slug}` } : {}),
        });
      }
    });
  }
  if (out.length === 0) {
    out.push(
      { id: `${slug}/hero`, kind: "hero", title: "Hero", variant: heroVariant ?? "split", summary: "Top fold section", designKey: `hero:${slug}` },
      { id: `${slug}/content`, kind: "features", title: "Content", variant: "cards", summary: "Primary page content" },
    );
  }
  return out;
}

// --- v3: Universal CSS Token Studio (Astro / Next.js / Vite / plain CSS) ---

const MAX_CSS_BYTES = 256 * 1024;
const MAX_CSS_TOKENS = 120;
const CANDIDATE_STYLESHEETS = [
  "src/styles/tokens.css",
  "src/styles/theme.css",
  "src/styles/global.css",
  "src/styles/globals.css",
  "src/styles/main.css",
  "src/styles/app.css",
  "src/app/globals.css",
  "app/globals.css",
  "styles/globals.css",
  "src/index.css",
  "src/App.css",
  "src/main.css",
  "src/app.css",
  "index.css",
  "style.css",
  "styles.css",
  "app.css",
  "main.css",
  "public/style.css",
  "public/styles.css",
] as const;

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

/** Safely discover candidate CSS stylesheets inside the project root, never touching secrets or ignored dirs (I12). */
export function discoverStylesheets(root: string, protectedPaths: readonly string[] = []): string[] {
  const found: string[] = [];
  const tryAdd = (rel: string): void => {
    if (found.includes(rel)) return;
    try {
      const full = resolveSafeDesignPath(root, rel, protectedPaths);
      if (isFile(full)) found.push(rel);
    } catch { /* ignore protected or invalid paths */ }
  };

  for (const rel of CANDIDATE_STYLESHEETS) tryAdd(rel);
  for (const dir of ["src/styles", "styles", "src/app", "app"]) {
    const absDir = join(root, dir);
    if (!isDir(absDir)) continue;
    try {
      const entries = fs.readdirSync(absDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.css$/i.test(e.name))
        .map((e) => `${dir}/${e.name}`)
        .sort();
      for (const rel of entries) {
        tryAdd(rel);
        if (found.length >= 12) return found;
      }
    } catch { /* ignore unreadable folder */ }
  }
  return found;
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
        const category = classifyCssToken(name, value);
        const tok: CssToken = { name, value, category, selector };
        seen.set(name, tok);
        cssTokens.push(tok);
        if (cssTokens.length >= MAX_CSS_TOKENS) break;
      }
    }
  };

  parseBlock(cleaned);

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
      const re = new RegExp(`(${escaped}\\s*:\\s*)([^;{}]+)(;)`);
      if (re.test(nextBody)) {
        nextBody = nextBody.replace(re, (_match, before: string, _old: string, after: string) => `${before}${value}${after}`);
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

function discoverWebRoutes(root: string): string[] {
  const routes = new Set<string>(["/"]);
  const addRoute = (r: string): void => {
    if (routes.size >= 12) return;
    if (!r.includes("[") && !r.includes("_")) routes.add(r);
  };

  // Astro / Pages router
  for (const dir of ["src/pages", "pages"]) {
    const abs = join(root, dir);
    if (!isDir(abs)) continue;
    try {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const m = /^([a-z0-9-]+)\.(?:astro|tsx|ts|jsx|js|html|md|mdx)$/i.exec(entry.name);
        if (!m) continue;
        const slug = m[1]!.toLowerCase();
        if (slug === "index" || slug === "404" || slug === "500") continue;
        addRoute(`/${slug}`);
      }
    } catch { /* ignore */ }
  }

  // Next.js App Router
  for (const dir of ["src/app", "app"]) {
    const abs = join(root, dir);
    if (!isDir(abs)) continue;
    try {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith("(") || entry.name.startsWith("_") || entry.name === "api") continue;
        const sub = join(abs, entry.name);
        const hasPage = ["page.tsx", "page.ts", "page.jsx", "page.js"].some((f) => isFile(join(sub, f)));
        if (hasPage) addRoute(`/${entry.name}`);
      }
    } catch { /* ignore */ }
  }

  // Plain HTML pages
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const m = /^([a-z0-9-]+)\.html$/i.exec(entry.name);
      if (m && m[1]!.toLowerCase() !== "index") addRoute(`/${m[1]!.toLowerCase()}.html`);
    }
  } catch { /* ignore */ }

  return [...routes];
}

function discoverWebSections(root: string): DesignSection[] {
  const sections: DesignSection[] = [
    { id: "home/hero", kind: "hero", title: "Hero", variant: "split", summary: "Headline, subtitle, and primary action" },
  ];
  const compDir = join(root, "src/components");
  if (isDir(compDir)) {
    try {
      const comps = fs.readdirSync(compDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:astro|tsx|jsx|vue|svelte)$/i.test(e.name))
        .map((e) => e.name.replace(/\.[^.]+$/, ""))
        .sort()
        .slice(0, 4);
      for (const name of comps) {
        const slug = safeSlug(name);
        sections.push({
          id: `home/${slug}`,
          kind: /footer/i.test(name) ? "footer" : /cta|banner/i.test(name) ? "cta" : "features",
          title: titleCase(name),
          variant: "component",
          summary: `Detected component src/components/${name}`,
        });
      }
    } catch { /* ignore */ }
  }
  if (sections.length === 1) {
    sections.push(
      { id: "home/features", kind: "features", title: "Components & Surfaces", variant: "cards", summary: "Surface cards, borders, and typography hierarchy" },
      { id: "home/cta", kind: "cta", title: "Action Strip", variant: "accent", summary: "Accent color contrast and button styling" },
    );
  }
  return sections;
}

function readCssProjectDesign(options: {
  root: string;
  project: string;
  stackName: string | null;
  runId: string | null;
  previewUrl: string | null;
  protectedPaths: readonly string[];
  stylesheet: string | null;
}): DesignState {
  const { root, project, stackName, runId, previewUrl, protectedPaths, stylesheet } = options;
  const stylesheets = discoverStylesheets(root, protectedPaths);

  let activeSheet: string | null = null;
  if (stylesheet !== null && stylesheet.trim() !== "") {
    const normalized = normalizePath(stylesheet);
    if (!/\.css$/i.test(normalized)) throw new ParseError("stylesheet must be a .css file");
    const full = resolveSafeDesignPath(root, normalized, protectedPaths);
    if (!isFile(full)) throw new ParseError(`stylesheet ${normalized} does not exist`);
    activeSheet = normalized;
    if (!stylesheets.includes(normalized)) stylesheets.unshift(normalized);
  } else {
    activeSheet = stylesheets[0] ?? null;
  }

  let cssTokens: CssToken[] = [];
  let tokens: Record<string, string> = {};
  let roles: Record<string, string> = {};

  if (activeSheet !== null) {
    const full = resolveSafeDesignPath(root, activeSheet, protectedPaths);
    const stat = fs.statSync(full);
    if (stat.size <= MAX_CSS_BYTES) {
      const extracted = extractCssTokens(fs.readFileSync(full, "utf8"));
      cssTokens = extracted.cssTokens;
      tokens = extracted.tokens;
      roles = extracted.roles;
    }
  }

  if (Object.keys(tokens).length === 0) {
    tokens = {
      "--bg": "#ffffff",
      "--surface": "#f4f5f7",
      "--text": "#14161a",
      "--accent": "#2563eb",
      "--radius": "10px",
    };
    roles = { bg: "--bg", surface: "--surface", text: "--text", accent: "--accent", radius: "--radius" };
    cssTokens = Object.entries(tokens).map(([name, value]) => ({
      name,
      value,
      category: classifyCssToken(name, value),
      selector: ":root",
      role: Object.entries(roles).find(([, v]) => v === name)?.[0],
    }));
  }

  const routes = discoverWebRoutes(root);
  const sections = discoverWebSections(root);
  return {
    kind: "css",
    project,
    run: runId,
    stack: stackName,
    siteName: project,
    previewUrl,
    routes,
    tokens,
    choices: {
      palette: [...SCOOT_CHOICES.palette],
      look: [...SCOOT_CHOICES.look],
      motion: [...SCOOT_CHOICES.motion],
    },
    pages: routes.map((route, i) => ({
      slug: route === "/" ? "home" : safeSlug(route.replace(/\.html$/, "")),
      title: route === "/" ? project : titleCase(route.replace(/^\/|\.html$/g, "")),
      route,
      placeholder: i > 0,
      sections: i === 0 ? sections : [
        { id: `${safeSlug(route)}/hero`, kind: "hero", title: titleCase(route.replace(/^\/|\.html$/g, "")), variant: "minimal", summary: `Page route ${route}` },
        { id: `${safeSlug(route)}/content`, kind: "features", title: "Page Sections", variant: "cards", summary: "Styled with the project's live :root tokens" },
      ],
    })),
    stylesheet: activeSheet,
    stylesheets,
    cssTokens,
    roles,
    cssVars: cssTokensToPreviewVars(tokens, roles),
  };
}

function classifyCssToken(name: string, value: string): CssToken["category"] {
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
  const bg = val("bg", "#ffffff");
  const surface = val("surface", "#f4f5f7");
  const text = val("text", "#14161a");
  const muted = val("muted", "#5a6270");
  const border = val("border", "#d8dde6");
  const radius = val("radius", "10px");
  const font = val("font", "Inter, system-ui, sans-serif");
  return {
    ...tokens,
    "--pg-bg": bg,
    "--pg-surface": surface,
    "--pg-text": text,
    "--pg-muted": muted,
    "--pg-border": border,
    "--pg-accent": accent,
    "--pg-on-accent": HEX_COLOR.test(accent) ? inkOn(accent) : "#ffffff",
    "--pg-radius": radius,
    "--pg-btn-radius": radius,
    "--pg-font": font,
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

function firstString(...values: unknown[]): string {
  for (const v of values) if (typeof v === "string" && v.trim() !== "") return v.trim();
  return "";
}

function safeSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "home";
}

function titleCase(raw: string): string {
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Export basename helper for v3 stylesheet display. */
export function stylesheetLabel(rel: string | null): string {
  return rel ? basename(rel) : "";
}

// --- v2: Compare 3 Directions store & validation ---

export const MAX_DIRECTIONS = 3;
const DIRECTIONS_FILE = "design-directions.json";
const DIRECTION_KEY = /^(?:chat:[\w-]{1,64}|project:[A-Za-z0-9._-]{1,64})$/;
const SPACING_CHOICES = ["compact", "balanced", "airy"] as const;
const FONT_PRESETS = ["sans", "editorial", "serif", "geometric", "mono"] as const;
const SAFE_RADIUS = /^(?:0|\d{1,2}(?:\.\d+)?(?:px|rem|em)|999px)$/;

export interface DesignDirection {
  id: string;
  label: string;
  notes: string;
  palette: string;
  accent: string;
  bg?: string;
  surface?: string;
  text?: string;
  look: string;
  font: string;
  radius: string;
  spacing: string;
  motion?: string;
  header?: string;
  footer?: string;
  background?: string;
  cssVars: Record<string, string>;
}

export function directionKey(project?: string, chat?: string): string {
  const c = (chat ?? "").trim();
  if (c !== "") {
    const key = `chat:${c}`;
    if (!DIRECTION_KEY.test(key)) throw new ParseError("invalid chat id for design directions");
    return key;
  }
  const p = (project ?? "").trim();
  if (p !== "") {
    const key = `project:${p}`;
    if (!DIRECTION_KEY.test(key)) throw new ParseError("invalid project name for design directions");
    return key;
  }
  throw new ParseError("provide project or chat for design directions");
}

export function directionToCssVars(d: Omit<DesignDirection, "cssVars"> & { cssVars?: Record<string, string> }): Record<string, string> {
  const pal = PALETTE_SURFACES[d.palette] ?? PALETTE_SURFACES["light"]!;
  const look = LOOK_STYLES[d.look] ?? LOOK_STYLES["soft"]!;
  const bg = d.bg && HEX_COLOR.test(d.bg) ? d.bg : pal.bg;
  const surface = d.surface && HEX_COLOR.test(d.surface) ? d.surface : pal.surface;
  const text = d.text && HEX_COLOR.test(d.text) ? d.text : pal.text;
  const accent = HEX_COLOR.test(d.accent) ? d.accent : "#2563eb";
  const font = d.font === "editorial" || d.font === "serif"
    ? "Georgia, 'Times New Roman', serif"
    : d.font === "mono"
      ? '"Cascadia Code", ui-monospace, Menlo, Consolas, monospace'
      : "Inter, system-ui, sans-serif";
  const radius = SAFE_RADIUS.test(d.radius) ? d.radius : look.radius;
  const btnRadius = d.look === "pill" ? "999px" : radius;
  const space = d.spacing === "compact" ? "12px" : d.spacing === "airy" ? "26px" : "18px";
  return {
    ...(d.cssVars ?? {}),
    "--pg-bg": bg,
    "--pg-surface": surface,
    "--pg-text": text,
    "--pg-muted": pal.muted,
    "--pg-border": pal.border,
    "--pg-accent": accent,
    "--pg-on-accent": inkOn(accent),
    "--pg-radius": radius,
    "--pg-btn-radius": btnRadius,
    "--pg-font": font,
    "--pg-heading-weight": look.headingWeight,
    "--pg-space": space,
  };
}

export function parseDirection(raw: unknown, index: number): DesignDirection {
  if (!isObject(raw)) throw new ParseError(`directions[${index}]: expected an object`);
  const label = cleanShortText(raw["label"] ?? raw["name"] ?? raw["title"], `Direction ${index + 1}`, 60);
  const notes = cleanShortText(raw["notes"] ?? raw["description"] ?? raw["summary"], "Visual theme direction", 300);

  const rawPalette = typeof raw["palette"] === "string" && SCOOT_VALUE.test(raw["palette"].trim()) ? raw["palette"].trim().toLowerCase() : "light";
  const palette = rawPalette in PALETTE_SURFACES ? rawPalette : "light";

  const rawAccent = typeof raw["accent"] === "string" ? raw["accent"].trim() : "#2563eb";
  if (!HEX_COLOR.test(rawAccent)) throw new ParseError(`directions[${index}].accent: expected a 6-digit hex colour such as #2563eb`);
  const accent = rawAccent.toLowerCase();

  const optHex = (field: string): string | undefined => {
    if (raw[field] === undefined || raw[field] === null || raw[field] === "") return undefined;
    if (typeof raw[field] !== "string" || !HEX_COLOR.test(raw[field].trim())) {
      throw new ParseError(`directions[${index}].${field}: expected a 6-digit hex colour`);
    }
    return raw[field].trim().toLowerCase();
  };

  const bg = optHex("bg");
  const surface = optHex("surface");
  const text = optHex("text");

  const rawLook = typeof raw["look"] === "string" && SCOOT_VALUE.test(raw["look"].trim()) ? raw["look"].trim().toLowerCase() : "soft";
  const look = rawLook in LOOK_STYLES ? rawLook : "soft";

  const rawFont = typeof raw["font"] === "string" ? raw["font"].trim().toLowerCase() : (look === "editorial" ? "editorial" : "sans");
  const font = (FONT_PRESETS as readonly string[]).includes(rawFont) ? rawFont : "sans";

  const rawRadius = typeof raw["radius"] === "string" ? raw["radius"].trim() : (LOOK_STYLES[look]?.radius ?? "10px");
  const radius = SAFE_RADIUS.test(rawRadius) ? rawRadius : (LOOK_STYLES[look]?.radius ?? "10px");

  const rawSpacing = typeof raw["spacing"] === "string" ? raw["spacing"].trim().toLowerCase() : "balanced";
  const spacing = (SPACING_CHOICES as readonly string[]).includes(rawSpacing) ? rawSpacing : "balanced";

  const optScoot = (field: keyof typeof SCOOT_CHOICES): string | undefined => {
    if (typeof raw[field] !== "string" || raw[field].trim() === "") return undefined;
    const v = raw[field].trim().toLowerCase();
    if (!SCOOT_VALUE.test(v)) throw new ParseError(`directions[${index}].${field}: invalid value`);
    return v;
  };

  const extraVars: Record<string, string> = {};
  if (isObject(raw["cssVars"])) {
    for (const [k, v] of Object.entries(raw["cssVars"]).slice(0, 20)) {
      if (!CSS_VAR_NAME.test(k) || typeof v !== "string" || v.trim() === "" || v.length > 160 || UNSAFE_CSS_VALUE.test(v)) {
        throw new ParseError(`directions[${index}].cssVars.${k.slice(0, 40)}: invalid CSS custom property`);
      }
      extraVars[k] = v.trim();
    }
  }

  const id = typeof raw["id"] === "string" && /^[a-z0-9-]{1,32}$/i.test(raw["id"].trim()) ? raw["id"].trim() : `dir-${index + 1}`;
  const motion = optScoot("motion");
  const header = optScoot("header");
  const footer = optScoot("footer");
  const background = optScoot("background");

  const base: Omit<DesignDirection, "cssVars"> = {
    id,
    label,
    notes,
    palette,
    accent,
    ...(bg ? { bg } : {}),
    ...(surface ? { surface } : {}),
    ...(text ? { text } : {}),
    look,
    font,
    radius,
    spacing,
    ...(motion ? { motion } : {}),
    ...(header ? { header } : {}),
    ...(footer ? { footer } : {}),
    ...(background ? { background } : {}),
  };
  return { ...base, cssVars: directionToCssVars({ ...base, cssVars: extraVars }) };
}

export function defaultDirections(): DesignDirection[] {
  const presets = [
    {
      id: "dir-studio",
      label: "Crisp Studio",
      notes: "Clean daylight canvas with focused cobalt accent and balanced geometry.",
      palette: "light",
      accent: "#2563eb",
      look: "soft",
      font: "sans",
      radius: "10px",
      spacing: "balanced",
      header: "clean",
      background: "subtle",
      motion: "calm",
    },
    {
      id: "dir-editorial",
      label: "Warm Editorial",
      notes: "Tactile warm paper surface, classic serif headlines, and burnt terracotta accents.",
      palette: "warm",
      accent: "#c2410c",
      look: "editorial",
      font: "editorial",
      radius: "4px",
      spacing: "airy",
      header: "centered",
      background: "plain",
      motion: "calm",
    },
    {
      id: "dir-midnight",
      label: "Midnight Contrast",
      notes: "High-contrast obsidian surfaces with luminous emerald accents and crisp edges.",
      palette: "ink",
      accent: "#10b981",
      look: "bold",
      font: "geometric",
      radius: "8px",
      spacing: "compact",
      header: "split",
      background: "grid",
      motion: "crisp",
    },
  ];
  return presets.map((p, i) => parseDirection(p, i));
}

/** Persistent store for up to 3 design directions per chat or project. */
export class DesignDirections {
  readonly #file: string;

  constructor(home: string) {
    this.#file = join(home, DIRECTIONS_FILE);
  }

  get(key: string): { key: string; directions: DesignDirection[]; custom: boolean } {
    const all = this.#readAll();
    const saved = all[key];
    if (Array.isArray(saved) && saved.length > 0) {
      return { key, directions: saved.slice(0, MAX_DIRECTIONS), custom: true };
    }
    return { key, directions: defaultDirections(), custom: false };
  }

  save(key: string, rawDirections: unknown): { key: string; directions: DesignDirection[]; custom: boolean } {
    if (!Array.isArray(rawDirections) || rawDirections.length === 0 || rawDirections.length > MAX_DIRECTIONS) {
      throw new ParseError(`directions: provide between 1 and ${MAX_DIRECTIONS} design directions`);
    }
    const directions = rawDirections.map((item, i) => parseDirection(item, i));
    const all = this.#readAll();
    all[key] = directions;
    writeJson(this.#file, all);
    return { key, directions, custom: true };
  }

  reset(key: string): { key: string; directions: DesignDirection[]; custom: boolean } {
    const all = this.#readAll();
    if (key in all) {
      delete all[key];
      writeJson(this.#file, all);
    }
    return { key, directions: defaultDirections(), custom: false };
  }

  #readAll(): Record<string, DesignDirection[]> {
    if (!isFile(this.#file)) return {};
    try {
      const parsed = readJson(this.#file);
      if (!isObject(parsed)) return {};
      const out: Record<string, DesignDirection[]> = {};
      for (const [k, list] of Object.entries(parsed)) {
        if (!DIRECTION_KEY.test(k) || !Array.isArray(list)) continue;
        const valid: DesignDirection[] = [];
        for (const [idx, item] of list.slice(0, MAX_DIRECTIONS).entries()) {
          try {
            valid.push(parseDirection(item, idx));
          } catch { /* skip malformed stored entry */ }
        }
        if (valid.length > 0) out[k] = valid;
      }
      return out;
    } catch {
      return {};
    }
  }
}

function cleanShortText(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, maxLen);
  return cleaned === "" ? fallback : cleaned;
}
