// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { app, get, go, post } from "./api.js";
import { announce, button, dropdown, el, icon, problem, working } from "./dom.js";

// Design Mode (08 — "Describe it"): one calm prompt box with mood words, colour dots, and Apply,
// over a live preview where clicking any section targets just that part. Pure DOM + CSSOM only (I15).

const MOODS = [
  {
    id: "cosy",
    label: "Cosy",
    palette: "warm",
    look: "editorial",
    font: "editorial",
    vars: { bg: "#fcf9f4", surface: "#f4ede2", text: "#251e18", muted: "#6c5f52", border: "#e5dacb", radius: "12px", btnRadius: "10px", font: "Georgia, 'Times New Roman', serif", weight: "650" },
  },
  {
    id: "crisp",
    label: "Crisp",
    palette: "light",
    look: "sharp",
    font: "sans",
    vars: { bg: "#ffffff", surface: "#f4f5f7", text: "#14161a", muted: "#5a6270", border: "#e2e5ec", radius: "4px", btnRadius: "4px", font: "Inter, system-ui, sans-serif", weight: "700" },
  },
  {
    id: "night",
    label: "Night",
    palette: "dark",
    look: "soft",
    font: "sans",
    vars: { bg: "#12141a", surface: "#1c1f28", text: "#f2f4f8", muted: "#9aa3b2", border: "#2a2f3d", radius: "10px", btnRadius: "8px", font: "Inter, system-ui, sans-serif", weight: "650" },
  },
  {
    id: "calm",
    label: "Calm",
    palette: "cool",
    look: "soft",
    font: "sans",
    vars: { bg: "#f6f9fc", surface: "#eaf1f8", text: "#132030", muted: "#53677d", border: "#d5e2ef", radius: "12px", btnRadius: "10px", font: "Inter, system-ui, sans-serif", weight: "600" },
  },
  {
    id: "lively",
    label: "Lively",
    palette: "sand",
    look: "pill",
    font: "sans",
    vars: { bg: "#faf6ef", surface: "#f2e9db", text: "#1f1a16", muted: "#6d6054", border: "#e3d6c2", radius: "18px", btnRadius: "999px", font: "Inter, system-ui, sans-serif", weight: "800" },
  },
];

const COLOURS = [
  { name: "Tomato", hex: "#d9483b", hex2: "#f08a4b", words: ["tomato", "red", "crimson", "coral"] },
  { name: "Honey", hex: "#d98a1c", hex2: "#f2c14e", words: ["honey", "amber", "gold", "yellow", "orange"] },
  { name: "Leaf", hex: "#1f8f5f", hex2: "#38b2ac", words: ["leaf", "green", "emerald", "forest", "sage", "mint"] },
  { name: "Sky", hex: "#2563eb", hex2: "#60a5fa", words: ["sky", "blue", "ocean", "navy", "indigo", "cyan", "teal"] },
  { name: "Grape", hex: "#7c3aed", hex2: "#c084fc", words: ["grape", "purple", "violet", "lavender", "plum"] },
  { name: "Berry", hex: "#db2777", hex2: "#f472b6", words: ["berry", "pink", "rose", "magenta"] },
];

const HEX_RE = /^#[0-9a-f]{6}$/i;
const RADIUS_RE = /^\d{1,3}(?:px|rem|em)$/;
const FONT_RE = /^[A-Za-z0-9 ,'"-]{1,120}$/;
const WEIGHT_RE = /^(?:[1-9]00|650)$/;
const cleanHex = (v) => (typeof v === "string" && HEX_RE.test(v.trim()) ? v.trim().toLowerCase() : null);
const cleanText = (v, max) => (typeof v === "string" ? v.replace(/[\r\n]+/g, " ").trim().slice(0, max) : "");
const cleanRadius = (v) => (typeof v === "string" && RADIUS_RE.test(v.trim()) ? v.trim() : null);
const cleanFont = (v) => (typeof v === "string" && FONT_RE.test(v.trim()) ? v.trim() : null);
const cleanWeight = (v) => (typeof v === "string" && WEIGHT_RE.test(v.trim()) ? v.trim() : null);
const schemeFill = (hex, hex2) => (hex2 ? `linear-gradient(135deg, ${hex}, ${hex2})` : hex);

let activeCanvasSink = null;

/** Push a live agent canvas patch into the currently mounted Design panel, if any. */
export function applyDesignCanvas(patch) {
  if (!patch || typeof patch !== "object") return false;
  if (activeCanvasSink) {
    activeCanvasSink(patch);
    return true;
  }
  return false;
}

const MOOD_WORDS = {
  cosy: ["cosy", "cozy", "warm", "bakery", "cream", "classic", "editorial", "serif"],
  crisp: ["crisp", "clean", "studio", "light", "white", "minimal", "sharp", "modern"],
  night: ["night", "dark", "black", "midnight", "moody", "noir"],
  calm: ["calm", "soft", "cool", "pastel", "quiet", "gentle"],
  lively: ["lively", "bold", "playful", "fun", "rounded", "pill", "bright"],
};

const FILLER = new Set(["a", "an", "the", "with", "and", "make", "it", "more", "look", "feel", "try", "use", "style", "mood", "colour", "color", "theme", "page", "site", "website", "please", "to", "be", "in"]);

function inkOn(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return "#ffffff";
  const lum = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  return lum > 0.36 ? "#14161a" : "#ffffff";
}

function moodById(id) {
  return MOODS.find((m) => m.id === id) ?? MOODS[1];
}

function moodFromState(state) {
  const pal = String(state.tokens?.palette ?? "").toLowerCase();
  if (pal === "dark" || pal === "ink" || pal === "forest" || pal === "slate") return "night";
  if (pal === "warm") return "cosy";
  if (pal === "cool") return "calm";
  if (pal === "sand") return "lively";
  const bg = state.roles?.bg ? state.tokens?.[state.roles.bg] : null;
  if (typeof bg === "string" && /^#[0-9a-f]{6}$/i.test(bg) && inkOn(bg) === "#ffffff") return "night";
  return "crisp";
}

function accentFromState(state) {
  const raw = state.kind === "scoot"
    ? state.tokens?.accent
    : (state.roles?.accent ? state.tokens?.[state.roles.accent] : null);
  return typeof raw === "string" && /^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : COLOURS[3].hex;
}

function applyMoodAndAccent(state, baseTokens, mood, accentHex, overrides = {}) {
  const next = { ...baseTokens };
  if (state.kind === "scoot") {
    next.palette = mood.palette;
    next.look = mood.look;
    next.accent = accentHex;
    return next;
  }
  const merged = { ...mood.vars, ...overrides };
  const roles = state.roles ?? {};
  const setRole = (role, val) => { if (roles[role] && val) next[roles[role]] = val; };
  setRole("bg", merged.bg);
  setRole("surface", merged.surface);
  setRole("text", merged.text);
  setRole("muted", merged.muted);
  setRole("border", merged.border);
  setRole("accent", accentHex);
  setRole("radius", merged.radius);
  setRole("font", merged.font);
  return next;
}

/** Check whether a short phrase can be previewed live right away (pure mood/colour words). */
function parseQuickPhrase(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length === 0) return null;
  let mood = null;
  let colour = null;
  let extra = 0;
  for (const w of words) {
    const mHit = Object.entries(MOOD_WORDS).find(([, list]) => list.includes(w));
    const cHit = COLOURS.find((c) => c.words.includes(w));
    if (mHit) mood = mHit[0];
    else if (cHit) colour = cHit;
    else if (!FILLER.has(w)) extra += 1;
  }
  if ((mood || colour) && extra === 0) return { mood, colour };
  return null;
}

function blankCanvasState() {
  return {
    project: null,
    siteName: "Untitled design",
    kind: "blank",
    tokens: {},
    roles: {},
    routes: ["/"],
    previewUrl: null,
    pages: [{
      route: "/",
      sections: [
        { id: "hero", kind: "hero", title: "Hero", summary: "Describe the look you want above, or click any section to shape it." },
        { id: "features", kind: "features", title: "Highlights", summary: "Key points, services, or products in your chosen look." },
        { id: "cta", kind: "cta", title: "Call to action", summary: "A clear next step for visitors." },
        { id: "footer", kind: "footer", title: "Footer", summary: "" },
      ],
    }],
  };
}

function designRequestText(state, mood, accentHex, partTitle = null, note = null, extra = {}) {
  const colour = COLOURS.find((c) => c.hex === accentHex);
  const baseName = extra.schemeName || (colour ? colour.name.toLowerCase() : accentHex);
  const colourLabel = extra.accent2 ? `${baseName} gradient (${accentHex} to ${extra.accent2})` : (colour ? `${colour.name.toLowerCase()} (${accentHex})` : accentHex);
  const merged = { ...mood.vars, ...(extra.overrides ?? {}) };
  const target = state.project ? state.project : "a new website";
  const copyBits = [extra.copy?.brand ? `brand "${extra.copy.brand}"` : "", extra.copy?.heading ? `headline "${extra.copy.heading}"` : ""].filter(Boolean);
  const tail = copyBits.length > 0 ? `, ${copyBits.join(", ")}` : "";
  if (note && partTitle) {
    return state.project
      ? `In ${state.project}, update the "${partTitle}" section: ${note}`
      : `Build a website with a "${mood.label}" look and ${colourLabel} accent. For the "${partTitle}" section: ${note}`;
  }
  if (note) {
    return state.project
      ? `Update the look of ${state.project}: ${note}`
      : `Build a website with this look: ${note} ("${mood.label}" feel, ${colourLabel} accent${tail}).`;
  }
  if (state.kind === "scoot") {
    return `Update ${target}'s look to "${mood.label}" (palette: ${mood.palette}, style: ${mood.look}, accent colour: ${colourLabel}${tail}).`;
  }
  if (!state.project) {
    return `Build a new website with a "${mood.label}" feel and ${colourLabel} accent (background ${merged.bg}, surface ${merged.surface}, text ${merged.text}, corner radius ${merged.radius}, font ${merged.font}${tail}).`;
  }
  return `Update ${target}'s look to "${mood.label}" with ${colourLabel} accent (background ${merged.bg}, surface ${merged.surface}, text ${merged.text}, corner radius ${merged.radius}, font ${merged.font}${tail}).`;
}

/**
 * Render Design Mode (08 — "Describe it") inside the right-hand panel body.
 * @param {object} opts { project, runId, chatId, card, onApplied }
 */
export async function renderPlayground(opts = {}) {
  const root = el("div", { class: "pg-root" }, working("Opening Design"));

  const loadDesignTarget = async (projectName) => {
    if (!projectName && !opts.runId) return blankCanvasState();
    const q = new URLSearchParams();
    if (projectName) q.set("project", projectName);
    if (opts.runId) q.set("run", opts.runId);
    return get(`/api/design/state?${q}`);
  };

  let state;
  try {
    state = await loadDesignTarget(opts.project || null);
  } catch (e) {
    root.replaceChildren(problem(e.message));
    return [root];
  }

  const initialMood = moodFromState(state);
  const initialAccent = accentFromState(state);

  const pg = {
    state,
    baseTokens: { ...state.tokens },
    mood: initialMood,
    accent: initialAccent,
    accent2: COLOURS.find((c) => c.hex === initialAccent)?.hex2 ?? null,
    savedMood: initialMood,
    savedAccent: initialAccent,
    variations: null, // null = default MOODS, or 2-5 agent-proposed variations
    schemes: null, // null = default COLOURS, or 2-5 agent-proposed colour/gradient schemes
    overrides: {}, // { bg, surface, text, muted, border, radius, btnRadius, font, weight }
    copy: {}, // { brand, heading, subhead }
    device: "computer",
    useLive: Boolean(state.previewUrl),
    selectedPart: null, // { id, title }
    applied: false,
  };

  const activeMoods = () => (Array.isArray(pg.variations) && pg.variations.length > 0 ? pg.variations : MOODS);
  const activeSchemes = () => (Array.isArray(pg.schemes) && pg.schemes.length > 0 ? pg.schemes : COLOURS);
  const currentMoodObj = () => activeMoods().find((m) => m.id === pg.mood) ?? activeMoods()[0] ?? moodById(pg.mood);

  const normalizeVariation = (v, idx) => {
    const base = moodById(v.mood || pg.mood);
    const brand = cleanText(v.brand, 80);
    const heading = cleanText(v.heading, 140);
    const subhead = cleanText(v.subhead, 260);
    const radius = cleanRadius(v.radius) ?? base.vars.radius;
    return {
      id: cleanText(v.id, 32) || `var-${idx + 1}`,
      label: cleanText(v.label ?? v.name, 28) || `Look ${idx + 1}`,
      palette: base.palette,
      look: base.look,
      font: base.font,
      accent: cleanHex(v.accent),
      accent2: cleanHex(v.accent2),
      copy: {
        ...(brand ? { brand } : {}),
        ...(heading ? { heading } : {}),
        ...(subhead ? { subhead } : {}),
      },
      vars: {
        bg: cleanHex(v.bg) ?? base.vars.bg,
        surface: cleanHex(v.surface) ?? base.vars.surface,
        text: cleanHex(v.text) ?? base.vars.text,
        muted: cleanHex(v.muted) ?? base.vars.muted,
        border: cleanHex(v.border) ?? base.vars.border,
        radius,
        btnRadius: cleanRadius(v.btnRadius) ?? radius,
        font: cleanFont(v.font) ?? base.vars.font,
        weight: cleanWeight(v.weight) ?? base.vars.weight,
      },
    };
  };

  const normalizeScheme = (s, idx) => {
    const hex = cleanHex(s.accent ?? s.hex ?? s.colors?.[0]);
    if (!hex) return null;
    const hex2 = cleanHex(s.accent2 ?? s.colors?.[1]);
    return {
      name: String(s.name || s.label || `Scheme ${idx + 1}`).slice(0, 28),
      hex,
      hex2,
      vars: {
        ...(cleanHex(s.bg) ? { bg: cleanHex(s.bg) } : {}),
        ...(cleanHex(s.surface) ? { surface: cleanHex(s.surface) } : {}),
        ...(cleanHex(s.text) ? { text: cleanHex(s.text) } : {}),
        ...(cleanHex(s.muted) ? { muted: cleanHex(s.muted) } : {}),
        ...(cleanHex(s.border) ? { border: cleanHex(s.border) } : {}),
      },
    };
  };

  let toastTimer = 0;

  const shell = el("div", { class: "pg-shell" });
  const sayWrap = el("div", { class: "pg-say" });
  const previewWrap = el("div", { class: "pg-preview" });
  const scrollWrap = el("div", { class: "pg-scroll" });
  const frameWrap = el("div", { class: "pg-frame" });
  const corner = el("div", { class: "pg-corner" });
  const toastHost = el("div", { class: "pg-toast-host" });
  scrollWrap.append(frameWrap);
  previewWrap.append(scrollWrap, corner, toastHost);
  shell.append(sayWrap, previewWrap);
  root.replaceChildren(shell);

  const isDirty = () => pg.mood !== pg.savedMood || pg.accent !== pg.savedAccent || Object.keys(pg.overrides).length > 0;

  const showToast = (text) => {
    clearTimeout(toastTimer);
    const t = el("div", { class: "pg-toast", role: "status", text });
    toastHost.replaceChildren(t);
    toastTimer = setTimeout(() => { if (t.isConnected) t.remove(); }, 4200);
  };

  const partLabel = el("span");
  const partChip = el("span", { class: "pg-about-part", hidden: true },
    partLabel,
    el("button", {
      type: "button",
      class: "icon-btn pg-part-x",
      "aria-label": "Change the whole page instead",
      title: "Change the whole page instead",
      onclick: () => {
        pg.selectedPart = null;
        syncPartChip();
        drawPreview();
      },
    }, icon("x")),
  );

  const promptInput = el("input", {
    type: "text",
    class: "pg-input",
    "aria-label": "Describe the look you want",
    placeholder: "Describe the look you want…",
    autocomplete: "off",
  });

  const syncPartChip = () => {
    if (pg.selectedPart) {
      partLabel.textContent = pg.selectedPart.title;
      partChip.hidden = false;
      promptInput.placeholder = `What should change in ${pg.selectedPart.title}?`;
    } else {
      partChip.hidden = true;
      promptInput.placeholder = "Describe the look you want…";
    }
  };

  const handlePromptSubmit = (ev) => {
    ev.preventDefault();
    const raw = promptInput.value.trim();
    if (!raw) return;
    if (!pg.selectedPart) {
      const quick = parseQuickPhrase(raw);
      if (quick) {
        if (quick.mood) pg.mood = quick.mood;
        if (quick.colour) pg.accent = quick.colour.hex;
        pg.useLive = false;
        pg.applied = false;
        promptInput.value = "";
        drawControls();
        drawCorner();
        drawPreview();
        showToast("Updated the preview — click Apply to save it");
        return;
      }
    }
    const text = designRequestText(pg.state, currentMoodObj(), pg.accent, pg.selectedPart?.title ?? null, raw, { accent2: pg.accent2, overrides: pg.overrides, copy: pg.copy });
    promptInput.value = "";
    go("askDesign", text, { targetMode: "build", projectName: pg.state.project });
    showToast("Sent to Build");
  };

  const form = el("form", { class: "pg-form", onsubmit: handlePromptSubmit },
    partChip,
    promptInput,
    el("button", { type: "submit", class: "send", "aria-label": "Send", title: "Try or send this look" }, icon("send")),
  );

  const chipsRow = el("div", { class: "pg-chips" });
  const targetRow = el("div", { class: "pg-target-row" });
  const sayBox = el("div", { class: "pg-say-box" }, form, chipsRow);
  sayWrap.append(targetRow, sayBox);

  let targetSeq = 0;

  const switchTarget = async (projectName) => {
    const seq = ++targetSeq;
    try {
      const next = await loadDesignTarget(projectName);
      if (seq !== targetSeq) return;
      pg.state = next;
      pg.baseTokens = { ...next.tokens };
      pg.mood = moodFromState(next);
      pg.accent = accentFromState(next);
      pg.accent2 = COLOURS.find((c) => c.hex === pg.accent)?.hex2 ?? null;
      pg.savedMood = pg.mood;
      pg.savedAccent = pg.accent;
      pg.variations = null;
      pg.schemes = null;
      pg.overrides = {};
      pg.copy = {};
      pg.useLive = Boolean(next.previewUrl);
      pg.selectedPart = null;
      pg.applied = false;
      promptInput.value = "";
      syncPartChip();
      drawTargetBar();
      drawControls();
      drawCorner();
      drawPreview();
    } catch (e) {
      if (seq === targetSeq) showToast(e.message);
    }
  };

  const drawTargetBar = () => {
    if (opts.runId) {
      targetRow.hidden = true;
      return;
    }
    targetRow.hidden = false;
    const choices = [[null, "Blank canvas"], ...app.projects.map((p) => [p.name, p.name])];
    const current = pg.state.project ?? null;
    targetRow.replaceChildren(
      el("span", { class: "note", text: "Designing" }),
      dropdown("Design", choices, current, (val) => void switchTarget(val)),
    );
  };

  const applyChanges = async () => {
    const mood = currentMoodObj();
    const tokens = applyMoodAndAccent(pg.state, pg.baseTokens, mood, pg.accent, pg.overrides);
    if (opts.runId && pg.state.project) {
      try {
        await post("/api/design/tokens", {
          project: pg.state.project,
          run: opts.runId,
          ...(pg.state.stylesheet ? { stylesheet: pg.state.stylesheet } : {}),
          tokens,
          apply: "run",
          confirm: true,
        });
        pg.baseTokens = { ...tokens };
        pg.savedMood = pg.mood;
        pg.savedAccent = pg.accent;
        pg.applied = true;
        drawControls();
        announce("Design applied.");
        showToast("Applied to your build");
        await opts.onApplied?.();
      } catch (e) {
        showToast(e.message);
      }
      return;
    }
    const scheme = activeSchemes().find((s) => s.hex === pg.accent && (s.hex2 ?? null) === (pg.accent2 ?? null));
    const text = designRequestText(pg.state, mood, pg.accent, null, null, { accent2: pg.accent2, overrides: pg.overrides, copy: pg.copy, schemeName: scheme?.name });
    go("askDesign", text, { targetMode: "build", projectName: pg.state.project });
    showToast("Ready to build in the box below");
  };

  const drawControls = () => {
    const moods = activeMoods();
    const moodGroup = el("div", { class: "pg-moods", role: "radiogroup", "aria-label": pg.variations ? "Variations" : "Mood" }, moods.map((m) =>
      el("button", {
        type: "button",
        role: "radio",
        class: "pg-mood",
        "aria-checked": String(pg.mood === m.id),
        onclick: () => {
          pg.mood = m.id;
          pg.overrides = {};
          if (m.accent) {
            pg.accent = m.accent;
            pg.accent2 = m.accent2 ?? null;
          }
          if (m.copy && Object.keys(m.copy).length > 0) pg.copy = { ...pg.copy, ...m.copy };
          pg.useLive = false;
          pg.applied = false;
          drawControls();
          drawCorner();
          drawPreview();
        },
      }, m.label),
    ));

    const schemes = activeSchemes();
    const dots = el("div", { class: "pg-dots", role: "radiogroup", "aria-label": "Colour scheme" }, schemes.map((c) => {
      const active = pg.accent === c.hex && (pg.accent2 ?? null) === (c.hex2 ?? null);
      const dot = el("button", {
        type: "button",
        role: "radio",
        class: "pg-dot",
        "aria-checked": String(active),
        "aria-label": c.name,
        title: c.name,
        onclick: () => {
          pg.accent = c.hex;
          pg.accent2 = c.hex2 ?? null;
          if (c.vars && Object.keys(c.vars).length > 0) pg.overrides = { ...pg.overrides, ...c.vars };
          pg.useLive = false;
          pg.applied = false;
          drawControls();
          drawCorner();
          drawPreview();
        },
      });
      dot.style.background = schemeFill(c.hex, c.hex2);
      return dot;
    }));

    const resetBtn = (pg.variations || pg.schemes) ? button("Defaults", () => {
      pg.variations = null;
      pg.schemes = null;
      pg.overrides = {};
      pg.copy = {};
      pg.mood = moodFromState(pg.state);
      pg.accent = accentFromState(pg.state);
      pg.accent2 = COLOURS.find((c) => c.hex === pg.accent)?.hex2 ?? null;
      drawControls();
      drawPreview();
    }, { quiet: true, title: "Restore default moods and colours" }) : null;

    const dirty = isDirty();
    const applyBtn = button(pg.applied && !dirty ? "Applied" : "Apply", () => void applyChanges(), {
      primary: dirty || !pg.applied,
      icon: pg.applied && !dirty ? "check" : undefined,
      title: opts.runId ? "Save this look on the build branch" : "Send this look to Build",
    });

    chipsRow.replaceChildren(...[moodGroup, dots, resetBtn, el("span", { class: "grow" }), applyBtn].filter(Boolean));
  };

  const drawCorner = () => {
    const nextDev = pg.device === "phone" ? "computer" : "phone";
    const devBtn = button(nextDev === "phone" ? "Phone" : "Computer", () => {
      pg.device = nextDev;
      drawPreview();
      drawCorner();
    }, { icon: nextDev, quiet: true, title: `See it on a ${nextDev}` });

    const hasPreviewCmd = Boolean(pg.state.project && app.projects.find((p) => p.name === pg.state.project)?.preview);
    const liveBtn = pg.state.previewUrl
      ? button(pg.useLive ? "Sketch" : "Live site", () => {
        pg.useLive = !pg.useLive;
        drawPreview();
        drawCorner();
      }, { icon: "eye", quiet: true })
      : (hasPreviewCmd && button("Live site", async () => {
        const seq = targetSeq;
        const targetProject = pg.state.project;
        const stale = () => seq !== targetSeq || pg.state.project !== targetProject;
        showToast("Starting live site…");
        const view = await post("/api/previews/start", opts.runId ? { run: opts.runId } : { project: targetProject }).catch((e) => {
          if (!stale()) showToast(e.message);
          return null;
        });
        if (!view || stale()) return;
        for (let i = 0; i < 15 && view.alive && !view.ready; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          if (stale()) return;
          const list = await get("/api/previews").catch(() => []);
          if (stale()) return;
          const cur = list.find((p) => p.key === view.key);
          if (cur?.ready) {
            pg.state.previewUrl = cur.url;
            pg.useLive = true;
            drawPreview();
            drawCorner();
            return;
          }
        }
        if (stale()) return;
        if (view.ready) {
          pg.state.previewUrl = view.url;
          pg.useLive = true;
          drawPreview();
          drawCorner();
          return;
        }
        showToast("Live site did not answer yet — try again in a moment");
      }, { icon: "play", quiet: true }));

    corner.replaceChildren(...[liveBtn, devBtn].filter(Boolean));
  };

  const renderSection = (sec, isPhone) => {
    const selected = pg.selectedPart?.id === sec.id;
    const selectPart = () => {
      pg.selectedPart = selected ? null : { id: sec.id, title: sec.title };
      syncPartChip();
      drawPreview();
      if (!selected) promptInput.focus({ preventScroll: true });
    };
    const card = el("section", {
      class: `pg-section${selected ? " selected" : ""}${isPhone ? " mobile" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-pressed": String(selected),
      title: `Click to ask for changes to ${sec.title}`,
      onclick: selectPart,
      onkeydown: (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          selectPart();
        }
      },
    });

    if (sec.kind === "hero") {
      const brand = pg.copy.brand || pg.state.siteName;
      const heading = pg.copy.heading || brand;
      const lead = pg.copy.subhead || sec.summary || "Click any part of this page to describe what you want to change.";
      const copy = el("div", { class: "pg-hero-copy" },
        el("span", { class: "pg-eyebrow", text: brand }),
        el("h3", { class: "pg-h1", text: heading }),
        el("p", { class: "pg-lead", text: lead }),
        el("div", { class: "pg-actions" },
          el("span", { class: "pg-cta-primary", text: "Get started" }),
          el("span", { class: "pg-cta-ghost", text: "Learn more" }),
        ),
      );
      card.append(el("div", { class: "pg-hero-grid" }, copy));
    } else if (sec.kind === "cta") {
      card.append(el("div", { class: "pg-cta-box" },
        el("div", {}, el("h4", { class: "pg-h2", text: sec.title }), el("p", { class: "pg-lead", text: sec.summary })),
        el("span", { class: "pg-cta-primary", text: "Get in touch" }),
      ));
    } else if (sec.kind === "footer") {
      card.append(el("div", { class: "pg-footer-box" },
        el("strong", { text: pg.state.siteName }),
        el("span", { class: "pg-muted", text: `© 2026 ${pg.state.siteName}` }),
      ));
    } else {
      card.append(
        el("h4", { class: "pg-h2", text: sec.title }),
        el("p", { class: "pg-muted", text: sec.summary }),
        el("div", { class: "pg-card-grid" }, [1, 2, 3].map((n) =>
          el("div", { class: "pg-card" },
            el("div", { class: "pg-card-swatch" }),
            el("strong", { text: `${sec.title} ${n}` }),
            el("p", { class: "pg-muted", text: "Preview card in your chosen look." }),
          ),
        )),
      );
    }
    return card;
  };

  const drawPreview = () => {
    const isPhone = pg.device === "phone";
    frameWrap.dataset.device = pg.device;
    if (pg.useLive && pg.state.previewUrl) {
      const iframe = el("iframe", {
        class: "pg-iframe",
        src: pg.state.previewUrl,
        title: `${pg.state.project} preview`,
        sandbox: "allow-scripts allow-same-origin allow-forms",
      });
      frameWrap.replaceChildren(iframe);
      return;
    }

    const mood = currentMoodObj();
    const merged = { ...mood.vars, ...pg.overrides };
    const specimen = el("div", { class: `pg-specimen${isPhone ? " mobile" : ""}` });
    const vars = {
      "--pg-bg": merged.bg,
      "--pg-surface": merged.surface,
      "--pg-text": merged.text,
      "--pg-muted": merged.muted,
      "--pg-border": merged.border,
      "--pg-accent": pg.accent,
      "--pg-accent-fill": schemeFill(pg.accent, pg.accent2),
      "--pg-on-accent": inkOn(pg.accent),
      "--pg-radius": merged.radius,
      "--pg-btn-radius": merged.btnRadius,
      "--pg-font": merged.font,
      "--pg-heading-weight": merged.weight,
    };
    for (const [k, v] of Object.entries(vars)) specimen.style.setProperty(k, v);

    const nav = el("header", { class: "pg-nav" },
      el("strong", { class: "pg-brand", text: pg.copy.brand || pg.state.siteName }),
      !isPhone && el("nav", { class: "pg-nav-links" },
        (pg.state.routes.length > 1 ? pg.state.routes.slice(0, 4) : ["/", "/about", "/contact"]).map((r) =>
          el("span", { text: r === "/" ? "Home" : r.slice(1) }),
        ),
      ),
      el("span", { class: "pg-nav-cta", text: isPhone ? "Menu" : "Start" }),
    );

    const page = pg.state.pages?.[0] ?? { sections: [] };
    const sections = el("div", { class: "pg-sections" },
      page.sections.map((sec) => renderSection(sec, isPhone)),
    );
    specimen.append(nav, sections);
    frameWrap.replaceChildren(specimen);
  };

  const applyPatch = (patch) => {
    if (!patch || typeof patch !== "object") return;
    if (Array.isArray(patch.variations) && patch.variations.length > 0) {
      pg.variations = patch.variations.slice(0, 5).map(normalizeVariation);
      const first = pg.variations[0];
      pg.mood = first.id;
      pg.overrides = {};
      if (first.accent) {
        pg.accent = first.accent;
        pg.accent2 = first.accent2 ?? null;
      }
      if (first.copy && Object.keys(first.copy).length > 0) pg.copy = { ...pg.copy, ...first.copy };
    } else if (patch.mood && MOODS.some((m) => m.id === patch.mood)) {
      pg.variations = null;
      pg.mood = patch.mood;
    }
    if (Array.isArray(patch.schemes) && patch.schemes.length > 0) {
      const nextSchemes = patch.schemes.slice(0, 5).map(normalizeScheme).filter(Boolean);
      if (nextSchemes.length > 0) {
        pg.schemes = nextSchemes;
        pg.accent = nextSchemes[0].hex;
        pg.accent2 = nextSchemes[0].hex2 ?? null;
        if (Object.keys(nextSchemes[0].vars).length > 0) pg.overrides = { ...pg.overrides, ...nextSchemes[0].vars };
      }
    }
    const accent = cleanHex(patch.accent);
    if (accent) {
      pg.accent = accent;
      pg.accent2 = cleanHex(patch.accent2);
    } else if (cleanHex(patch.accent2)) {
      pg.accent2 = cleanHex(patch.accent2);
    }
    for (const k of ["bg", "surface", "text", "muted", "border"]) {
      const hex = cleanHex(patch[k]);
      if (hex) pg.overrides[k] = hex;
    }
    const r = cleanRadius(patch.radius);
    if (r) pg.overrides.radius = r;
    const br = cleanRadius(patch.btnRadius);
    if (br) pg.overrides.btnRadius = br;
    const f = cleanFont(patch.font);
    if (f) pg.overrides.font = f;
    const w = cleanWeight(patch.weight);
    if (w) pg.overrides.weight = w;
    for (const [k, max] of [["brand", 80], ["heading", 140], ["subhead", 260]]) {
      const s = cleanText(patch[k], max);
      if (s) pg.copy[k] = s;
    }
    pg.useLive = false;
    pg.applied = false;
    drawControls();
    drawCorner();
    drawPreview();
    showToast(cleanText(patch.note, 120) || "Updated from chat");
  };

  activeCanvasSink = (patch) => {
    if (!root.isConnected) {
      activeCanvasSink = null;
      return;
    }
    applyPatch(patch);
  };

  drawTargetBar();
  if (opts.canvas) applyPatch(opts.canvas);
  else {
    drawControls();
    drawCorner();
    drawPreview();
  }
  return [root];
}
