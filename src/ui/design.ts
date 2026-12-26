// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, PathError } from "../errors.ts";
import { isDir, isFile, join, readJson, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { isProtected, normalizePath, resolveInWorktree } from "../repo/paths.ts";
import { inkOn } from "./appearance.ts";
import { SECRETS } from "./chat-tools.ts";
import {
  CSS_VAR_NAME,
  type CssToken,
  HEX_COLOR,
  HERO_VARIANTS,
  LOOK_STYLES,
  PALETTE_SURFACES,
  SCOOT_CHOICES,
  SCOOT_VALUE,
  type ScootKey,
  UNSAFE_CSS_VALUE,
  classifyCssToken,
  cssTokensToPreviewVars,
  extractCssTokens,
  safeSlug,
  scootTokensToCssVars,
} from "./design-css.ts";

export {
  type CssToken,
  CSS_VAR_NAME,
  HEX_COLOR,
  HERO_VARIANTS,
  LOOK_STYLES,
  PALETTE_SURFACES,
  SCOOT_CHOICES,
  SCOOT_DESIGN_NAME,
  SCOOT_KEYS,
  type ScootKey,
  SCOOT_VALUE,
  cssTokensToPreviewVars,
  extractCssTokens,
  formatCssRoot,
  patchCssRootTokens,
  patchScootJsonText,
  scootTokensToCssVars,
  validateDesignTokens,
} from "./design-css.ts";

// Live Design Playground state inspection, path safety (I12), and saved design directions.
// Pure CSS token parsing/validation lives in design-css.ts.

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

function firstString(...values: unknown[]): string {
  for (const v of values) if (typeof v === "string" && v.trim() !== "") return v.trim();
  return "";
}

function titleCase(raw: string): string {
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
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
