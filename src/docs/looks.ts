// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The looks of a documentation, made only with the colours and fonts that Starlight documents for this: no other package runs, and a
// new version of one cannot break a site.

export interface Look {
  id: string;
  name: string;
  /** what a model and a user read when they choose */
  about: string;
  /** the hue of the greys, and how much of it they have */
  hue: number;
  tint: number;
  accent: { light: string; dark: string };
  font: string;
  headings: string;
  /** corners, in px */
  corner: number;
}

const SANS = "ui-sans-serif, system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif";
const SERIF = "'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif";
const ROUND = "ui-rounded, 'SF Pro Rounded', 'Hiragino Maru Gothic ProN', Quicksand, Nunito, 'Segoe UI', sans-serif";
const MONO = "ui-monospace, 'Cascadia Code', 'SF Mono', Menlo, Consolas, monospace";

export const LOOKS: readonly Look[] = [
  { id: "clear", name: "Clear", about: "Neutral and quiet. Fits everything, above all tools and libraries.", hue: 220, tint: 6, accent: { light: "#1d4ed8", dark: "#93b4ff" }, font: SANS, headings: SANS, corner: 8 },
  { id: "paper", name: "Paper", about: "Warm, with book letters. For guides that are read from start to end.", hue: 36, tint: 16, accent: { light: "#9a3412", dark: "#fdba74" }, font: SERIF, headings: SERIF, corner: 3 },
  { id: "terminal", name: "Terminal", about: "Typewriter headings and green. For command-line tools.", hue: 150, tint: 8, accent: { light: "#166534", dark: "#86efac" }, font: SANS, headings: MONO, corner: 0 },
  { id: "ocean", name: "Ocean", about: "Deep blue and calm. For services, data and APIs.", hue: 205, tint: 26, accent: { light: "#0e6074", dark: "#7dd3fc" }, font: SANS, headings: SANS, corner: 10 },
  { id: "forest", name: "Forest", about: "Green and natural. For friendly projects and communities.", hue: 110, tint: 12, accent: { light: "#3f6212", dark: "#bef264" }, font: SANS, headings: SERIF, corner: 12 },
  { id: "candy", name: "Candy", about: "Round and playful. For games, apps and anything for children.", hue: 320, tint: 14, accent: { light: "#a21caf", dark: "#f5a8ff" }, font: ROUND, headings: ROUND, corner: 18 },
  { id: "midnight", name: "Midnight", about: "Violet on near-black. For apps that are bold.", hue: 255, tint: 20, accent: { light: "#5b21b6", dark: "#c4b5fd" }, font: SANS, headings: SANS, corner: 10 },
  { id: "press", name: "Press", about: "Black on white, large headings, sharp corners. For a strong brand.", hue: 0, tint: 0, accent: { light: "#b91c1c", dark: "#fca5a5" }, font: SANS, headings: SERIF, corner: 0 },
];

export const lookOf = (id: unknown): Look => LOOKS.find((l) => l.id === id) ?? LOOKS[0]!;
const HEX = /^#[0-9a-f]{6}$/i;

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hexOf = (c: Rgb): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const mix = (a: string, b: string, part: number): string => {
  const [x, y] = [rgb(a), rgb(b)];
  return hexOf(x.map((v, i) => v + (y[i]! - v) * part) as Rgb);
};
const light = (hex: string): number => {
  const [r, g, b] = rgb(hex).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** @returns the contrast of two colours, 1 to 21 */
export const contrast = (a: string, b: string): number => {
  const [x, y] = [light(a), light(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

function hsl(h: number, s: number, l: number): string {
  const [sat, lit] = [s / 100, l / 100];
  const part = (n: number): number => {
    const k = (n + h / 30) % 12;
    return 255 * (lit - sat * Math.min(lit, 1 - lit) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return hexOf([part(0), part(8), part(4)]);
}

/** The colours of a look on its two grounds. */
export function coloursOf(look: Look, accent?: string): Record<"light" | "dark", { ground: string; side: string; text: string; soft: string; accent: string }> {
  const own = accent !== undefined && HEX.test(accent) ? accent : null;
  const side = (isDark: boolean): { ground: string; side: string; text: string; soft: string; accent: string } => {
    const ground = isDark ? hsl(look.hue, look.tint, 9) : hsl(look.hue, look.tint * 2, 99);
    let colour = own ?? (isDark ? look.accent.dark : look.accent.light);
    // A colour of the user's or the model's own is made lighter or darker until it can be read.
    for (let n = 0; n < 20 && contrast(colour, ground) < 5; n += 1) colour = mix(colour, isDark ? "#ffffff" : "#000000", 0.12);
    return { ground, side: isDark ? hsl(look.hue, look.tint, 12) : hsl(look.hue, look.tint * 1.6, 96), text: isDark ? hsl(look.hue, look.tint, 90) : hsl(look.hue, look.tint, 14), soft: isDark ? hsl(look.hue, look.tint, 68) : hsl(look.hue, look.tint, 40), accent: colour };
  };
  return { light: side(false), dark: side(true) };
}

/** @returns the style sheet of a site in this look */
export function lookCss(look: Look, accent?: string): string {
  const { light: day, dark: night } = coloursOf(look, accent);
  const grey = (levels: number[]): string => levels.map((l, i) => `--sl-color-gray-${i + 1}: ${hsl(look.hue, look.tint, l)};`).join(" ");
  return `:root {
  --sl-font: ${look.font}; --vb-headings: ${look.headings}; --vb-corner: ${look.corner}px;
  --sl-color-accent-low: ${mix(night.accent, night.ground, 0.82)}; --sl-color-accent: ${mix(night.accent, night.ground, 0.35)}; --sl-color-accent-high: ${night.accent};
  --sl-color-white: ${hsl(look.hue, look.tint, 98)}; ${grey([92, 78, 60, 34, 21, 14])} --sl-color-black: ${night.ground};
}
:root[data-theme="light"] {
  --sl-color-accent-low: ${mix(day.accent, day.ground, 0.86)}; --sl-color-accent: ${day.accent}; --sl-color-accent-high: ${mix(day.accent, "#000000", 0.35)};
  --sl-color-white: ${hsl(look.hue, look.tint, 8)}; ${grey([14, 24, 38, 56, 78, 92, 96])} --sl-color-black: ${day.ground};
}
`;
}
