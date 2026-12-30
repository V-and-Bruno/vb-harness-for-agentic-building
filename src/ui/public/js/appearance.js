// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { get, post } from "./api.js";
import { setting, toggle } from "./connections.js";
import { $, choices, el, icon } from "./dom.js";

// Settings, Look: light or dark, and the colours. A change shows at once through the CSSOM, and is then saved; the server
// turns what was saved into /theme.css.

const COLORS = [["bg", "Background"], ["surface", "Sides and boxes"], ["text", "Text"], ["accent", "Accent"], ["success", "Done"], ["warn", "Needs you"], ["danger", "Problem"]];
/** The first of each is what app.css has. */
export const PRESETS = {
  dark: [
    ["Original", ["#14161a", "#1d2026", "#f1f2f4", "#a58bff", "#46c07f", "#e2b04a", "#f0776c"]], ["Black", ["#000000", "#111111", "#ededed", "#ededed", "#46c07f", "#e2b04a", "#f0776c"]],
    ["Midnight", ["#10151d", "#18202b", "#e6ebf3", "#7db4ff", "#5cc596", "#e4b765", "#f08a86"]], ["Ember", ["#1a1715", "#24201d", "#efe9e3", "#eb9a63", "#7fc48d", "#e6bd63", "#ee857a"]],
  ],
  light: [
    ["Original", ["#ffffff", "#f4f4f7", "#14161a", "#a58bff", "#17794a", "#8d5b00", "#c0362c"]], ["Paper", ["#fdfbf7", "#f5f0e7", "#2a2520", "#2a2520", "#33693a", "#80530c", "#a8423a"]],
    ["Sky", ["#ffffff", "#f1f5fa", "#18222e", "#1b62b5", "#1d7049", "#85590b", "#b5352f"]], ["Clay", ["#fffdfb", "#f8f1ec", "#2c221d", "#a34a1f", "#2f6d45", "#83560a", "#b03a30"]],
  ],
};
const asColors = (list) => Object.fromEntries(COLORS.map(([key], i) => [key, list[i]]));

function contrast(a, b) {
  const [x, y] = [a, b].map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0));
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const SVG = "http://www.w3.org/2000/svg";

/** A small picture of the app in these colours. */
function picture(c) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 150 92");
  svg.setAttribute("aria-hidden", "true");
  const box = (x, y, width, height, fill, rx = 2, opacity = 1) => {
    const r = document.createElementNS(SVG, "rect");
    for (const [key, value] of Object.entries({ x, y, width, height, fill, rx, opacity })) r.setAttribute(key, value);
    svg.append(r);
  };
  box(0, 0, 150, 92, c.bg, 0);
  box(0, 0, 40, 92, c.surface, 0);
  for (const [y, w] of [[12, 22], [22, 27], [32, 18], [42, 25]]) box(7, y, w, 3.5, c.text, 1.5, 0.35);
  box(92, 12, 48, 11, c.surface, 3);
  for (const [y, w] of [[31, 74], [39, 86], [47, 52]]) box(52, y, w, 3.5, c.text, 1.5, 0.7);
  box(52, 56, 5, 5, c.success, 2.5);
  box(60, 56.75, 30, 3.5, c.text, 1.5, 0.35);
  box(50, 70, 90, 14, c.surface, 4);
  box(128, 73, 8, 8, c.accent, 2.5);
  return svg;
}

const INK = "#171717"; // as in the server's appearance.ts
const root = document.documentElement;
const preview = (colors) => {
  for (const [key] of COLORS) colors ? root.style.setProperty(`--${key}`, colors[key]) : root.style.removeProperty(`--${key}`);
  colors ? root.style.setProperty("--on-accent", contrast(colors.accent, INK) >= contrast(colors.accent, "#ffffff") ? INK : "#ffffff") : root.style.removeProperty("--on-accent");
};

async function save(look) {
  const saved = await post("/api/appearance", look);
  root.dataset.mode = saved.mode;
  root.dataset.mascot = saved.mascot ? "on" : "off";
  await new Promise((done) => {
    const next = el("link", { rel: "stylesheet", href: `/theme.css?${Date.now()}`, id: "theme", onload: done, onerror: done });
    $("theme").replaceWith(next);
  });
  preview(null);
}

let colorsOpen = false;

export async function appearanceTab(again) {
  const look = await get("/api/appearance");
  const shown = look.mode === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : look.mode;
  const usual = asColors(PRESETS[shown][0][1]);
  const now = { ...usual, ...look[shown] };
  const set = async (colors) => {
    const isUsual = COLORS.every(([key]) => colors[key] === usual[key]);
    await save({ ...look, [shown]: isUsual ? {} : colors });
    await again();
  };
  const readable = el("p", { class: "note" });
  const rate = () => {
    const low = Math.min(contrast(now.text, now.bg), contrast(now.text, now.surface));
    readable.textContent = low >= 4.5 ? "The text is easy to read." : "The text is hard to read with these colours.";
    readable.classList.toggle("problem", low < 4.5);
  };
  rate();
  return [
    choices("Light or dark", [["system", "Automatic", "Like your computer", "computer"], ["light", "Light", "Always light", "sun"], ["dark", "Dark", "Always dark", "moon"]], look.mode, async (mode) => {
      await save({ ...look, mode });
      await again();
    }),
    el("h3", { text: "Colours" }),
    el("div", { class: "looks" }, PRESETS[shown].map(([name, list]) => {
      const colors = asColors(list);
      return el("button", { type: "button", class: "look", "aria-pressed": String(COLORS.every(([key]) => colors[key] === now[key])), onclick: () => set(colors) }, picture(colors), el("span", { text: name }));
    })),
    el("details", { class: "item", open: colorsOpen ? true : null, ontoggle: (ev) => { colorsOpen = ev.target.open; } }, el("summary", {}, icon("right"), "Choose each colour"), COLORS.map(([key, name]) => el("label", { class: "row" }, el("input", { type: "color", value: now[key], oninput: (ev) => {
      now[key] = ev.target.value;
      preview(now);
      rate();
    }, onchange: () => set(now) }), name)), readable),
    el("h3", { text: "Mascot" }),
    setting("Show the mascot", "The small builder that does what the model is doing. Without it you see a plain spinner.", toggle("Show the mascot", look.mascot, async (mascot) => {
      await save({ ...look, mascot });
      await again();
    })),
  ];
}
