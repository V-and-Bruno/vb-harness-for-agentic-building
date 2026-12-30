// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { join, readJson, writeJson } from "../fsx.ts";
import { isObject } from "../parse.ts";

// The app's look, chosen in Settings: the system's dark or light setting, or always one of them, and the colours of
// each. The choice reaches the page as /theme.css, built here from checked hex values only, so the strict CSP
// (style-src 'self') holds and nothing the user types becomes CSS syntax.

const MODES = ["system", "dark", "light"] as const;
/** The core colours of a look; app.css derives every other shade from these. */
const COLORS = ["bg", "surface", "text", "accent", "success", "warn", "danger"] as const;
const HEX = /^#[0-9a-f]{6}$/i;
const FILE = "appearance.json";
/** Text on an accent-coloured button: whichever reads better on it. */
const DARK_INK = "#171717";
const LIGHT_INK = "#ffffff";

type Colors = Partial<Record<(typeof COLORS)[number], string>>;
/** dark and light hold only the colours that replace app.css's defaults. */
export interface Look { mode: (typeof MODES)[number]; dark: Colors; light: Colors; /** the figure that shows what the model does */ mascot: boolean }
export const DEFAULT_LOOK: Look = { mode: "system", dark: {}, light: {}, mascot: true };

/** @throws ParseError naming the first field that is wrong */
export function parseLook(data: unknown): Look {
  if (!isObject(data)) throw new ParseError("appearance: expected an object");
  const unknown = Object.keys(data).find((k) => !["mode", "dark", "light", "mascot"].includes(k));
  if (unknown !== undefined) throw new ParseError(`appearance.${unknown.slice(0, 40)}: unknown field`);
  const given = data["mode"] ?? "system";
  const mode = MODES.find((m) => m === given);
  if (mode === undefined) throw new ParseError(`appearance.mode: expected one of ${MODES.join(", ")}, got ${JSON.stringify(given).slice(0, 40)}`);
  const mascot = data["mascot"] ?? true;
  if (typeof mascot !== "boolean") throw new ParseError("appearance.mascot: expected true or false");
  return { mode, mascot, dark: colors(data["dark"], "dark"), light: colors(data["light"], "light") };
}

function colors(value: unknown, look: string): Colors {
  if (value == null) return {};
  if (!isObject(value)) throw new ParseError(`appearance.${look}: expected an object of colours`);
  return Object.fromEntries(Object.entries(value).map(([key, hex]) => {
    if (!COLORS.some((c) => c === key)) throw new ParseError(`appearance.${look}.${key.slice(0, 40)}: unknown colour (${COLORS.join(", ")})`);
    if (typeof hex !== "string" || !HEX.test(hex)) throw new ParseError(`appearance.${look}.${key}: expected a colour like #2563eb`);
    return [key, hex.toLowerCase()];
  }));
}

/** @param home the folder of config.json. @returns the saved look, or the default when there is none or it is broken */
export function loadLook(home: string): Look {
  try {
    return parseLook(readJson(join(home, FILE)));
  } catch {
    return DEFAULT_LOOK;
  }
}

/** @throws ParseError when data is not a valid look; nothing is written then */
export function saveLook(home: string, data: unknown): Look {
  const look = parseLook(data);
  writeJson(join(home, FILE), look);
  return look;
}

/** @returns /theme.css: the user's colours, with the selectors app.css uses, so a dark colour never leaks into the light look */
export function lookCss({ dark, light }: Look): string {
  return `/* vb-harness: colours from Settings, Appearance (${FILE}) */\n${block(":root", dark)}` +
    (Object.keys(light).length === 0 ? "" : `@media (prefers-color-scheme: light) {\n${block(':root:not([data-mode="dark"])', light)}}\n${block(':root[data-mode="light"]', light)}`);
}

function block(selector: string, values: Colors): string {
  const lines = Object.entries(values).map(([key, hex]) => `  --${key}: ${hex};`);
  if (values.accent !== undefined) lines.push(`  --on-accent: ${inkOn(values.accent)};`);
  return lines.length === 0 ? "" : `${selector} {\n${lines.join("\n")}\n}\n`;
}

/** @returns the dark or light ink, whichever contrasts more with a "#rrggbb" colour */
export function inkOn(hex: string): string {
  const l = luminance(hex);
  return (l + 0.05) / (luminance(DARK_INK) + 0.05) >= (luminance(LIGHT_INK) + 0.05) / (l + 0.05) ? DARK_INK : LIGHT_INK;
}

// WCAG relative luminance.
function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
