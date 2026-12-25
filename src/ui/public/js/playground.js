// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { app, get, go, post } from "./api.js";
import { $, announce, button, copyButton, el, icon, problem, working } from "./dom.js";

// Live Design Playground (v1): Figma-like pan & zoom artboard canvas (Desktop 1280px + Mobile 390px),
// Live Theme Bar (accent, palette, look, font, motion, header/footer/background), live preview iframe support,
// and clickable section cards that swap designs or send context straight to Chat.
// Pure DOM + CSSOM only (I15).

const ACCENT_SWATCHES = ["#2563eb", "#7c3aed", "#059669", "#d97706", "#e11d48", "#0891b2", "#ea580c", "#111827"];
const FONT_CHOICES = [
  ["sans", "Sans"],
  ["editorial", "Editorial"],
  ["geometric", "Geometric"],
  ["mono", "Mono"],
];
const PALETTE_MAP = {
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
const LOOK_MAP = {
  sharp: { radius: "2px", btnRadius: "2px", font: "Inter, system-ui, sans-serif", weight: "700" },
  soft: { radius: "10px", btnRadius: "8px", font: "Inter, system-ui, sans-serif", weight: "650" },
  rounded: { radius: "16px", btnRadius: "12px", font: "Inter, system-ui, sans-serif", weight: "700" },
  pill: { radius: "20px", btnRadius: "999px", font: "Inter, system-ui, sans-serif", weight: "650" },
  editorial: { radius: "4px", btnRadius: "4px", font: "Georgia, 'Times New Roman', serif", weight: "600" },
  minimal: { radius: "6px", btnRadius: "6px", font: "Inter, system-ui, sans-serif", weight: "550" },
  bold: { radius: "8px", btnRadius: "6px", font: "Inter, system-ui, sans-serif", weight: "850" },
};
const HERO_VARIANTS = ["split", "centered", "editorial", "minimal", "bold", "cards"];
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1.5;

function inkOn(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return "#ffffff";
  const lum = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  return lum > 0.36 ? "#14161a" : "#ffffff";
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function computeCssVars(state, tokens, fontStyle) {
  if (state.kind === "scoot") {
    const pal = PALETTE_MAP[tokens.palette] ?? PALETTE_MAP.light;
    const look = LOOK_MAP[tokens.look] ?? LOOK_MAP.soft;
    const accent = /^#[0-9a-f]{6}$/i.test(tokens.accent ?? "") ? tokens.accent : "#2563eb";
    const font = fontStyle === "editorial"
      ? "Georgia, 'Times New Roman', serif"
      : fontStyle === "mono"
        ? '"Cascadia Code", ui-monospace, Menlo, Consolas, monospace'
        : fontStyle === "sans" || fontStyle === "geometric"
          ? "Inter, system-ui, sans-serif"
          : look.font;
    return {
      "--pg-bg": pal.bg,
      "--pg-surface": pal.surface,
      "--pg-text": pal.text,
      "--pg-muted": pal.muted,
      "--pg-border": pal.border,
      "--pg-accent": accent,
      "--pg-on-accent": inkOn(accent),
      "--pg-radius": look.radius,
      "--pg-btn-radius": look.btnRadius,
      "--pg-font": font,
      "--pg-heading-weight": look.weight,
    };
  }
  const roles = state.roles ?? {};
  const readRole = (r, fallback) => (roles[r] && tokens[roles[r]] ? tokens[roles[r]] : fallback);
  const accent = readRole("accent", "#2563eb");
  const font = fontStyle === "editorial"
    ? "Georgia, 'Times New Roman', serif"
    : fontStyle === "mono"
      ? '"Cascadia Code", ui-monospace, Menlo, Consolas, monospace'
      : readRole("font", "Inter, system-ui, sans-serif");
  return {
    "--pg-bg": readRole("bg", "#ffffff"),
    "--pg-surface": readRole("surface", "#f4f5f7"),
    "--pg-text": readRole("text", "#14161a"),
    "--pg-muted": readRole("muted", "#5a6270"),
    "--pg-border": readRole("border", "#d8dde6"),
    "--pg-accent": accent,
    "--pg-on-accent": inkOn(accent),
    "--pg-radius": readRole("radius", "10px"),
    "--pg-btn-radius": readRole("radius", "10px"),
    "--pg-font": font,
    "--pg-heading-weight": "700",
  };
}

function applyVars(node, vars) {
  for (const [k, v] of Object.entries(vars)) node.style.setProperty(k, v);
}

function formatSnippet(state, tokens) {
  if (state.kind === "scoot") {
    return Object.entries(tokens).map(([k, v]) => `vbs set ${k} ${v}`).join("\n");
  }
  return `:root {\n${Object.entries(tokens).map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}\n`;
}

function buildDesignPrompt(state, tokens, fontStyle) {
  const summary = Object.entries(tokens).map(([k, v]) => `${k}: ${v}`).join(", ");
  if (state.kind === "scoot") {
    return `Apply these design tokens to ${state.project}: ${summary}${fontStyle ? ` (font feel: ${fontStyle})` : ""}. Use scoot_design and verify the build.`;
  }
  return `Update the theme tokens in ${state.stylesheet ?? "the main stylesheet"} for ${state.project}:\n\n\`\`\`css\n${formatSnippet(state, tokens)}\`\`\``;
}

function buildDirectionPrompt(state, dir) {
  const specs = [
    dir.palette && `palette=${dir.palette}`,
    dir.accent && `accent=${dir.accent}`,
    dir.look && `look=${dir.look}`,
    dir.font && `font=${dir.font}`,
    dir.radius && `radius=${dir.radius}`,
    dir.spacing && `spacing=${dir.spacing}`,
    dir.header && `header=${dir.header}`,
    dir.background && `background=${dir.background}`,
    dir.motion && `motion=${dir.motion}`,
  ].filter(Boolean).join(", ");
  if (state.kind === "scoot") {
    return `Apply the "${dir.label}" design direction to ${state.project}: ${specs}. Notes: ${dir.notes}. Use scoot_design and verify with doctor and build.`;
  }
  const vars = dir.cssVars ?? {};
  const css = `:root {\n${Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`;
  return `Apply the "${dir.label}" design direction to ${state.project} (${dir.notes}).\nTokens: ${specs}.\n\n\`\`\`css\n${css}\n\`\`\``;
}

function directionToTokens(state, dir) {
  if (state.kind === "scoot") {
    const out = { ...state.tokens };
    for (const k of ["palette", "accent", "look", "header", "footer", "background", "motion"]) {
      if (typeof dir[k] === "string" && dir[k]) out[k] = dir[k];
    }
    return out;
  }
  const roles = state.roles ?? {};
  const out = { ...state.tokens };
  const mapRole = (role, val) => {
    const prop = roles[role];
    if (prop && val) out[prop] = val;
  };
  const vars = dir.cssVars ?? {};
  mapRole("bg", dir.bg ?? vars["--pg-bg"]);
  mapRole("surface", dir.surface ?? vars["--pg-surface"]);
  mapRole("text", dir.text ?? vars["--pg-text"]);
  mapRole("accent", dir.accent ?? vars["--pg-accent"]);
  mapRole("radius", dir.radius ?? vars["--pg-radius"]);
  mapRole("font", vars["--pg-font"]);
  return out;
}

/**
 * Render the Live Design Playground inside the panel body.
 * @param {object} opts { project, runId, chatId, card, view, directions, onApplied }
 */
export async function renderPlayground(opts = {}) {
  const root = el("div", { class: "pg-root" }, working("Loading Design Playground"));
  const activeProject = opts.project || app.projects[0]?.name || "";
  if (!activeProject && !opts.runId) {
    root.replaceChildren(el("div", { class: "empty" }, icon("palette"), el("p", { text: "Add or choose a project first to open the Design Playground." })));
    return [root];
  }

  let state;
  const loadStateData = async (projectName, stylesheet = null) => {
    const q = new URLSearchParams();
    if (projectName) q.set("project", projectName);
    if (opts.runId) q.set("run", opts.runId);
    if (stylesheet) q.set("stylesheet", stylesheet);
    return get(`/api/design/state?${q}`);
  };

  try {
    state = await loadStateData(activeProject);
  } catch (e) {
    root.replaceChildren(problem(e.message));
    return [root];
  }

  const dirQuery = new URLSearchParams();
  if (state.project) dirQuery.set("project", state.project);
  if (opts.chatId || app.chat?.id) dirQuery.set("chat", opts.chatId || app.chat.id);
  const initialDirections = await get(`/api/design/directions?${dirQuery}`).catch(() => ({ directions: [], custom: false }));

  // Mutable live playground session state (never touches disk until user confirms).
  const pg = {
    state,
    baseTokens: { ...state.tokens },
    tokens: { ...state.tokens },
    fontStyle: state.tokens.look === "editorial" ? "editorial" : "sans",
    viewMode: opts.view === "compare" ? "compare" : "canvas",
    directions: Array.isArray(opts.directions) && opts.directions.length > 0 ? opts.directions : (initialDirections.directions ?? []),
    customDirections: Boolean(initialDirections.custom || (opts.directions && opts.directions.length > 0)),
    keptDirectionId: null,
    zoom: 0.72,
    panX: 0,
    panY: 0,
    showDesktop: true,
    showMobile: true,
    useIframe: Boolean(state.previewUrl),
    route: state.routes[0] ?? "/",
    pageIndex: 0,
    selectedSectionId: null,
    moreTokensOpen: false,
    tokenDrawerOpen: false,
    statusText: "",
  };

  const container = el("div", { class: "pg-shell" });
  const themeBar = el("div", { class: "pg-theme-bar" });
  const inspectorBar = el("div", { class: "pg-inspector", hidden: true });
  const zoomBar = el("div", { class: "pg-zoom-bar" });
  const viewport = el("div", { class: "pg-viewport" });
  const stage = el("div", { class: "pg-stage" });
  viewport.append(stage);
  container.append(themeBar, inspectorBar, zoomBar, viewport);
  root.replaceChildren(container);

  const changedEntries = () => Object.fromEntries(
    Object.entries(pg.tokens).filter(([k, v]) => pg.baseTokens[k] !== v),
  );
  const hasChanges = () => Object.keys(changedEntries()).length > 0;

  const updateTransform = () => {
    if (pg.viewMode !== "canvas") {
      stage.style.transform = "none";
      return;
    }
    stage.style.transform = `translate(${Math.round(pg.panX)}px, ${Math.round(pg.panY)}px) scale(${pg.zoom.toFixed(3)})`;
    const readout = zoomBar.querySelector(".pg-zoom-readout");
    if (readout) readout.textContent = `${Math.round(pg.zoom * 100)}%`;
  };

  const fitCanvas = () => {
    if (pg.viewMode !== "canvas") return;
    const avail = Math.max(320, viewport.clientWidth - 48);
    const needed = (pg.showDesktop ? 1280 : 0) + (pg.showMobile ? 390 : 0) + (pg.showDesktop && pg.showMobile ? 48 : 0);
    pg.zoom = clamp(Number((avail / Math.max(390, needed)).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
    pg.panX = 0;
    pg.panY = 0;
    updateTransform();
  };

  const setZoom = (next) => {
    pg.zoom = clamp(Number(next.toFixed(2)), MIN_ZOOM, MAX_ZOOM);
    updateTransform();
  };

  // Drag-to-pan on canvas background + Ctrl/Meta wheel zoom.
  let dragging = null;
  viewport.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 && ev.button !== 1) return;
    if (ev.button === 0 && ev.target.closest(".pg-section, button, input, select, iframe")) return;
    dragging = { id: ev.pointerId, x: ev.clientX - pg.panX, y: ev.clientY - pg.panY };
    viewport.setPointerCapture(ev.pointerId);
    viewport.classList.add("panning");
  });
  viewport.addEventListener("pointermove", (ev) => {
    if (!dragging || ev.pointerId !== dragging.id) return;
    pg.panX = ev.clientX - dragging.x;
    pg.panY = ev.clientY - dragging.y;
    updateTransform();
  });
  for (const end of ["pointerup", "pointercancel"]) {
    viewport.addEventListener(end, (ev) => {
      if (!dragging || ev.pointerId !== dragging.id) return;
      dragging = null;
      viewport.classList.remove("panning");
    });
  }
  viewport.addEventListener("wheel", (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    setZoom(pg.zoom + (ev.deltaY < 0 ? 0.1 : -0.1));
  }, { passive: false });

  const currentPage = () => pg.state.pages[pg.pageIndex] ?? pg.state.pages[0] ?? { slug: "home", title: pg.state.siteName, route: "/", sections: [] };

  let previewTimer = null;
  const schedulePreviewSync = () => {
    if (!pg.useIframe || !pg.state.previewUrl) return;
    if (opts.runId) {
      pg.statusText = "Live iframe shows the build branch — switch to Specimen for instant previews or Apply to build";
      drawZoomBar();
      return;
    }
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      try {
        await post("/api/design/tokens", {
          project: pg.state.project,
          ...(pg.state.stylesheet ? { stylesheet: pg.state.stylesheet } : {}),
          tokens: pg.tokens,
          apply: "preview",
        });
        const stamp = String(Date.now());
        for (const frame of stage.querySelectorAll("iframe.pg-iframe")) {
          const u = new URL(frame.src);
          u.searchParams.set("_pg", stamp);
          frame.src = u.href;
        }
        pg.statusText = "Live preview updated (isolated copy)";
        drawZoomBar();
      } catch {
        pg.statusText = "Switch to Specimen for instant token previews";
        drawZoomBar();
      }
    }, 320);
  };

  const syncLiveVars = () => {
    const vars = computeCssVars(pg.state, pg.tokens, pg.fontStyle);
    for (const board of stage.querySelectorAll(".pg-specimen")) applyVars(board, vars);
    if (hasChanges()) schedulePreviewSync();
  };

  const drawInspector = () => {
    const page = currentPage();
    const sec = page.sections.find((s) => s.id === pg.selectedSectionId) ?? null;
    inspectorBar.hidden = sec === null;
    if (sec === null) return inspectorBar.replaceChildren();

    const swapAction = () => {
      const variants = pg.state.choices?.hero ?? HERO_VARIANTS;
      const curIdx = variants.indexOf(sec.variant);
      const nextVariant = variants[(curIdx + 1) % variants.length];
      sec.variant = nextVariant;
      if (sec.designKey) {
        pg.tokens[sec.designKey] = nextVariant;
      } else if (pg.state.kind === "scoot" && sec.kind === "hero") {
        pg.tokens[`hero:${page.slug}`] = nextVariant;
      }
      drawAll();
      announce(`Swapped ${sec.title} to ${nextVariant}.`);
    };

    const askSection = () => {
      const activeSummary = Object.entries(pg.tokens).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(", ");
      const prompt = `In ${pg.state.project} (${page.route}), let's refine the "${sec.title}" section (${sec.kind}, variant: ${sec.variant}). Current theme: ${activeSummary}. Suggest concrete improvements for layout, hierarchy, and copy.`;
      go("askDesign", prompt, { targetMode: "chat", projectName: pg.state.project });
    };

    inspectorBar.replaceChildren(
      el("span", { class: "pg-badge", text: sec.kind }),
      el("strong", { text: sec.title }),
      el("span", { class: "note", text: `variant: ${sec.variant}` }),
      el("span", { class: "grow" }),
      button("Swap design", swapAction, { icon: "sparkles", quiet: true, title: "Cycle visual layout variant for this section" }),
      button("Ask Chat about this section", askSection, { icon: "chat", primary: true }),
      el("button", { type: "button", class: "icon-btn", title: "Clear selection", "aria-label": "Clear selection", onclick: () => {
        pg.selectedSectionId = null;
        drawAll();
      } }, icon("x")),
    );
  };

  const renderSpecimenSection = (sec, isMobile) => {
    const selected = sec.id === pg.selectedSectionId;
    const cls = `pg-section pg-sec-${sec.kind} pg-var-${sec.variant}${selected ? " selected" : ""}${isMobile ? " mobile" : ""}`;
    const card = el("div", {
      class: cls,
      role: "button",
      tabindex: "0",
      "aria-pressed": String(selected),
      "data-section": sec.id,
      onclick: (ev) => {
        ev.stopPropagation();
        pg.selectedSectionId = pg.selectedSectionId === sec.id ? null : sec.id;
        drawCanvas();
        drawInspector();
      },
      onkeydown: (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          pg.selectedSectionId = pg.selectedSectionId === sec.id ? null : sec.id;
          drawCanvas();
          drawInspector();
        }
      },
    });

    const label = el("span", { class: "pg-sec-tag", text: `${sec.title} · ${sec.variant}` });

    if (sec.kind === "hero") {
      const copy = el("div", { class: "pg-hero-copy" },
        el("span", { class: "pg-eyebrow", text: pg.state.siteName }),
        el("h3", { class: "pg-h1", text: `Design ${pg.state.siteName} with live tokens` }),
        el("p", { class: "pg-lead", text: sec.summary || "Preview palette, typography, spacing, and corner radii before writing a line of code." }),
        el("div", { class: "pg-actions" },
          el("span", { class: "pg-cta-primary", text: "Get started" }),
          el("span", { class: "pg-cta-ghost", text: "Explore details" }),
        ),
      );
      const visual = el("div", { class: "pg-hero-visual" },
        el("div", { class: "pg-mock-card" },
          el("div", { class: "pg-mock-dot-row" }, el("i"), el("i"), el("i")),
          el("div", { class: "pg-mock-bar strong" }),
          el("div", { class: "pg-mock-bar" }),
          el("div", { class: "pg-mock-pill" }),
        ),
      );
      card.append(label, el("div", { class: "pg-hero-grid" }, copy, sec.variant !== "minimal" && visual));
    } else if (sec.kind === "cta") {
      card.append(label,
        el("div", { class: "pg-cta-box" },
          el("div", {},
            el("h4", { class: "pg-h2", text: sec.title }),
            el("p", { class: "pg-lead", text: sec.summary }),
          ),
          el("span", { class: "pg-cta-primary", text: "Take action" }),
        ),
      );
    } else if (sec.kind === "footer") {
      card.append(label,
        el("div", { class: `pg-footer-box pg-footer-${pg.tokens.footer ?? "simple"}` },
          el("strong", { text: pg.state.siteName }),
          el("span", { class: "pg-muted", text: "Home · Features · About · Contact" }),
          el("span", { class: "pg-muted", text: `© 2026 ${pg.state.siteName}` }),
        ),
      );
    } else {
      const items = [
        ["Palette & Contrast", "Live surface and foreground harmony"],
        ["Typography Scale", "Headings, body copy, and rhythm"],
        ["Interactive States", "Buttons, borders, and focus clarity"],
      ];
      card.append(label,
        el("h4", { class: "pg-h2", text: sec.title }),
        el("p", { class: "pg-muted", text: sec.summary }),
        el("div", { class: "pg-card-grid" }, items.map(([head, body]) =>
          el("div", { class: "pg-card" },
            el("div", { class: "pg-card-swatch" }),
            el("strong", { text: head }),
            el("p", { class: "pg-muted", text: body }),
          ),
        )),
      );
    }
    return card;
  };

  const renderArtboard = (kind, width, height) => {
    const isMobile = kind === "mobile";
    const page = currentPage();
    const frame = el("div", { class: `pg-artboard pg-${kind}` });
    frame.style.width = `${width}px`;

    const head = el("div", { class: "pg-artboard-head" },
      icon(isMobile ? "phone" : "computer"),
      el("strong", { text: isMobile ? "Mobile" : "Desktop" }),
      el("span", { class: "note", text: `${width} × ${height}` }),
      el("span", { class: "grow" }),
      el("span", { class: "tag", text: pg.useIframe && pg.state.previewUrl ? "Live preview" : page.route }),
    );

    const screen = el("div", { class: "pg-screen" });
    screen.style.height = `${height}px`;

    if (pg.useIframe && pg.state.previewUrl) {
      const targetUrl = new URL(pg.route.startsWith("/") ? pg.route : `/${pg.route}`, pg.state.previewUrl).href;
      const iframe = el("iframe", {
        class: "pg-iframe",
        src: targetUrl,
        title: `${pg.state.project} ${kind} preview`,
        sandbox: "allow-scripts allow-same-origin allow-forms",
      });
      screen.append(iframe);
    } else {
      const bgStyle = pg.tokens.background ?? "plain";
      const headerStyle = pg.tokens.header ?? "clean";
      const motionStyle = pg.tokens.motion ?? "calm";
      const specimen = el("div", {
        class: `pg-specimen pg-bg-${bgStyle} pg-motion-${motionStyle}${isMobile ? " mobile" : ""}`,
      });
      applyVars(specimen, computeCssVars(pg.state, pg.tokens, pg.fontStyle));

      const nav = el("header", { class: `pg-nav pg-header-${headerStyle}` },
        el("strong", { class: "pg-brand", text: pg.state.siteName }),
        !isMobile && el("nav", { class: "pg-nav-links" },
          (pg.state.routes.length > 1 ? pg.state.routes.slice(0, 4) : ["/", "/features", "/about"]).map((r) =>
            el("span", { text: r === "/" ? "Home" : r.slice(1) }),
          ),
        ),
        el("span", { class: "pg-nav-cta", text: isMobile ? "Menu" : "Start" }),
      );

      const sections = el("div", { class: "pg-sections" },
        page.sections.map((sec) => renderSpecimenSection(sec, isMobile)),
      );
      specimen.append(nav, sections);
      screen.append(specimen);
    }

    frame.append(head, screen);
    return frame;
  };

  const drawCanvas = () => {
    if (pg.viewMode === "compare") {
      stage.replaceChildren(renderCompareGrid());
      stage.style.transform = "none";
      viewport.classList.add("compare-mode");
      return;
    }
    viewport.classList.remove("compare-mode");
    const boards = [];
    if (pg.showDesktop) boards.push(renderArtboard("desktop", 1280, 760));
    if (pg.showMobile) boards.push(renderArtboard("mobile", 390, 760));
    if (boards.length === 0) {
      boards.push(el("div", { class: "empty" }, icon("computer"), el("p", { text: "Turn on Desktop or Mobile above to view artboards." })));
    }
    stage.replaceChildren(el("div", { class: "pg-boards" }, boards));
    updateTransform();
  };

  const renderCompareGrid = () => {
    const dirs = pg.directions.slice(0, 3);
    if (dirs.length === 0) {
      return el("div", { class: "empty" }, icon("columns"), el("p", { text: "No design directions loaded yet." }));
    }
    const cards = dirs.map((dir, index) => {
      const vars = dir.cssVars ?? computeCssVars(pg.state, directionToTokens(pg.state, dir), dir.font ?? "sans");
      const kept = pg.keptDirectionId === dir.id;
      const mini = el("div", { class: `pg-mini-board pg-bg-${dir.background ?? "plain"}` });
      applyVars(mini, vars);
      mini.append(
        el("div", { class: "pg-mini-nav" },
          el("strong", { text: pg.state.siteName }),
          el("span", { class: "pg-mini-pill", text: "Start" }),
        ),
        el("div", { class: "pg-mini-hero" },
          el("span", { class: "pg-mini-eyebrow", text: dir.palette ?? "theme" }),
          el("h4", { class: "pg-mini-title", text: dir.label }),
          el("p", { class: "pg-mini-sub", text: dir.notes }),
          el("div", { class: "pg-mini-actions" },
            el("span", { class: "pg-mini-cta", text: "Primary" }),
            el("span", { class: "pg-mini-ghost", text: "Secondary" }),
          ),
        ),
        el("div", { class: "pg-mini-cards" },
          el("div", { class: "pg-mini-card" }, el("i"), el("span", { text: "Surface" })),
          el("div", { class: "pg-mini-card" }, el("i"), el("span", { text: "Contrast" })),
        ),
      );

      const swatchStrip = el("div", { class: "pg-dir-swatches" },
        [vars["--pg-bg"], vars["--pg-surface"], vars["--pg-text"], vars["--pg-accent"]].filter(Boolean).map((hex) => {
          const s = el("span", { class: "pg-dir-swatch", title: hex });
          s.style.backgroundColor = hex;
          return s;
        }),
      );

      const previewInCanvas = () => {
        pg.tokens = directionToTokens(pg.state, dir);
        pg.fontStyle = dir.font ?? "sans";
        pg.viewMode = "canvas";
        pg.statusText = `Previewing "${dir.label}" (not saved)`;
        drawAll();
        requestAnimationFrame(fitCanvas);
      };

      const keepDirection = async () => {
        const nextTokens = directionToTokens(pg.state, dir);
        pg.tokens = nextTokens;
        pg.fontStyle = dir.font ?? "sans";
        pg.keptDirectionId = dir.id;
        if (opts.runId) {
          const res = await post("/api/design/tokens", {
            project: pg.state.project,
            run: opts.runId,
            tokens: nextTokens,
            apply: "run",
            confirm: true,
          });
          pg.baseTokens = { ...nextTokens };
          pg.statusText = res.commit ? `Kept "${dir.label}" on build branch (${res.commit.slice(0, 7)})` : `Kept "${dir.label}" on build branch`;
          announce(`Applied ${dir.label} to build branch.`);
          await opts.onApplied?.();
          drawAll();
          return;
        }
        const prompt = buildDirectionPrompt(pg.state, dir);
        pg.statusText = `Selected "${dir.label}" — ready to build`;
        drawAll();
        go("askDesign", prompt, { targetMode: "build", projectName: pg.state.project });
      };

      return el("article", { class: `pg-dir-card${kept ? " kept" : ""}` },
        el("div", { class: "row pg-dir-head" },
          el("span", { class: "pg-dir-num", text: `0${index + 1}` }),
          el("strong", { class: "grow", text: dir.label }),
          swatchStrip,
        ),
        mini,
        el("p", { class: "note pg-dir-notes", text: dir.notes }),
        el("div", { class: "row pg-dir-tags" },
          [dir.palette, dir.look, dir.font, dir.radius, dir.spacing].filter(Boolean).map((t) => el("span", { class: "tag", text: t })),
        ),
        el("div", { class: "row pg-dir-foot" },
          button("Preview in canvas", previewInCanvas, { quiet: true }),
          el("span", { class: "grow" }),
          button(kept ? "Kept" : "Keep this direction", keepDirection, { primary: true, icon: kept ? "check" : "sparkles" }),
        ),
      );
    });
    return el("div", { class: "pg-compare-grid" }, cards);
  };

  const drawZoomBar = () => {
    const toggleBtn = (label, sign, on, toggle) => el("button", {
      type: "button",
      class: "btn quiet pg-chip-btn",
      "aria-pressed": String(on),
      onclick: toggle,
    }, icon(sign), label);

    const viewSwitch = el("div", { class: "pg-mode-switch", role: "tablist", "aria-label": "Playground mode" },
      el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(pg.viewMode === "canvas"),
        onclick: () => {
          pg.viewMode = "canvas";
          drawAll();
          requestAnimationFrame(fitCanvas);
        },
      }, icon("layers"), "Canvas"),
      el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(pg.viewMode === "compare"),
        onclick: () => {
          pg.viewMode = "compare";
          pg.selectedSectionId = null;
          drawAll();
        },
      }, icon("columns"), "Compare 3 directions"),
    );

    if (pg.viewMode === "compare") {
      const saveCurrentSlot = async () => {
        const cur = {
          id: `dir-custom-${Date.now().toString(36).slice(-4)}`,
          label: `Custom (${pg.tokens.palette ?? pg.state.project})`,
          notes: "Captured from your live Theme Bar tweaks.",
          palette: pg.tokens.palette ?? "light",
          accent: /^#[0-9a-f]{6}$/i.test(pg.tokens.accent ?? pg.tokens[pg.state.roles?.accent] ?? "") ? (pg.tokens.accent ?? pg.tokens[pg.state.roles?.accent]) : "#2563eb",
          look: pg.tokens.look ?? "soft",
          font: pg.fontStyle ?? "sans",
          radius: pg.tokens[pg.state.roles?.radius] ?? (LOOK_MAP[pg.tokens.look]?.radius ?? "10px"),
          spacing: "balanced",
          header: pg.tokens.header,
          footer: pg.tokens.footer,
          background: pg.tokens.background,
          motion: pg.tokens.motion,
        };
        const nextList = [...pg.directions.slice(0, 2), cur];
        const saved = await post("/api/design/directions", {
          project: pg.state.project,
          ...(opts.chatId || app.chat?.id ? { chat: opts.chatId || app.chat.id } : {}),
          directions: nextList,
        });
        pg.directions = saved.directions;
        pg.customDirections = true;
        pg.statusText = "Saved current theme as direction 3";
        drawAll();
      };

      const askForDirections = () => {
        const prompt = `Propose 3 distinct visual design directions for ${pg.state.project}. Reply with a fenced \`\`\`design-directions JSON array of 3 objects, each with label, notes, palette (light/dark/warm/cool/ink/sand/forest/slate/mono), accent (#rrggbb), look (sharp/soft/rounded/pill/editorial/minimal/bold), font (sans/editorial/geometric/mono), radius, and spacing (compact/balanced/airy).`;
        go("askDesign", prompt, { targetMode: "chat", projectName: pg.state.project });
      };

      const resetDirections = async () => {
        const res = await post("/api/design/directions", {
          project: pg.state.project,
          ...(opts.chatId || app.chat?.id ? { chat: opts.chatId || app.chat.id } : {}),
          reset: true,
        });
        pg.directions = res.directions;
        pg.customDirections = false;
        pg.keptDirectionId = null;
        pg.statusText = "Restored starter directions";
        drawAll();
      };

      zoomBar.replaceChildren(...[
        viewSwitch,
        el("span", { class: "grow" }),
        pg.statusText && el("span", { class: "note pg-status", text: pg.statusText }),
        button("Save current", saveCurrentSlot, { quiet: true, title: "Capture your active Theme Bar settings into slot 3" }),
        button("Ask Chat for 3", askForDirections, { icon: "sparkles", quiet: true }),
        pg.customDirections && button("Reset presets", resetDirections, { quiet: true }),
      ].filter(Boolean));
      return;
    }

    zoomBar.replaceChildren(...[
      viewSwitch,
      toggleBtn("Desktop", "computer", pg.showDesktop, () => {
        pg.showDesktop = !pg.showDesktop;
        drawZoomBar();
        drawCanvas();
      }),
      toggleBtn("Mobile", "phone", pg.showMobile, () => {
        pg.showMobile = !pg.showMobile;
        drawZoomBar();
        drawCanvas();
      }),
      pg.state.previewUrl && toggleBtn(pg.useIframe ? "Specimen" : "Live iframe", "eye", pg.useIframe, () => {
        pg.useIframe = !pg.useIframe;
        drawZoomBar();
        drawCanvas();
      }),
      !pg.state.previewUrl && app.projects.find((p) => p.name === pg.state.project)?.preview && button("Start preview", async () => {
        const view = await post("/api/previews/start", opts.runId ? { run: opts.runId } : { project: pg.state.project });
        for (let i = 0; i < 15 && view.alive && !view.ready; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          const list = await get("/api/previews");
          const cur = list.find((p) => p.key === view.key);
          if (cur?.ready) {
            pg.state.previewUrl = cur.url;
            pg.useIframe = true;
            drawAll();
            return;
          }
        }
        if (view.ready) {
          pg.state.previewUrl = view.url;
          pg.useIframe = true;
          drawAll();
        }
      }, { icon: "play", quiet: true }),
      el("span", { class: "grow" }),
      pg.statusText && el("span", { class: "note pg-status", text: pg.statusText }),
      el("div", { class: "pg-zoom-controls" },
        el("button", { type: "button", class: "icon-btn", title: "Zoom out", "aria-label": "Zoom out", onclick: () => setZoom(pg.zoom - 0.1) }, icon("minus")),
        el("span", { class: "pg-zoom-readout", text: `${Math.round(pg.zoom * 100)}%` }),
        el("button", { type: "button", class: "icon-btn", title: "Zoom in", "aria-label": "Zoom in", onclick: () => setZoom(pg.zoom + 0.1) }, icon("plus")),
        button("Fit", fitCanvas, { quiet: true }),
      ),
    ].filter(Boolean));
  };

  const selectControl = (label, value, options, onChange) => {
    const sel = el("select", { class: "input pg-select", "aria-label": label, onchange: (ev) => onChange(ev.target.value) },
      options.map((opt) => {
        const [v, text] = Array.isArray(opt) ? opt : [opt, opt];
        return el("option", { value: v, selected: v === value, text });
      }),
    );
    return el("label", { class: "pg-control" }, el("span", { text: label }), sel);
  };

  const drawThemeBar = () => {
    const isScoot = pg.state.kind === "scoot";
    const accentKey = isScoot ? "accent" : (pg.state.roles?.accent ?? "--accent");
    const accentVal = /^#[0-9a-f]{6}$/i.test(pg.tokens[accentKey] ?? "") ? pg.tokens[accentKey] : "#2563eb";

    const accentInput = el("input", {
      type: "color",
      value: accentVal,
      "aria-label": "Accent color",
      oninput: (ev) => {
        pg.tokens[accentKey] = ev.target.value.toLowerCase();
        syncLiveVars();
      },
      onchange: () => drawThemeBar(),
    });

    const swatches = el("div", { class: "pg-swatches" }, ACCENT_SWATCHES.map((hex) => {
      const dot = el("button", {
        type: "button",
        class: `pg-swatch${accentVal.toLowerCase() === hex ? " active" : ""}`,
        title: hex,
        "aria-label": `Accent ${hex}`,
        onclick: () => {
          pg.tokens[accentKey] = hex;
          drawAll();
        },
      });
      dot.style.backgroundColor = hex;
      return dot;
    }));

    const projectSelect = !opts.runId && app.projects.length > 1 && el("select", {
      class: "input pg-select",
      "aria-label": "Project",
      onchange: async (ev) => {
        pg.state = await loadStateData(ev.target.value);
        pg.baseTokens = { ...pg.state.tokens };
        pg.tokens = { ...pg.state.tokens };
        pg.route = pg.state.routes[0] ?? "/";
        pg.pageIndex = 0;
        pg.selectedSectionId = null;
        pg.useIframe = Boolean(pg.state.previewUrl);
        drawAll();
      },
    }, app.projects.map((p) => el("option", { value: p.name, selected: p.name === pg.state.project, text: p.name })));

    const sheetSelect = !isScoot && pg.state.stylesheets?.length > 0 && el("select", {
      class: "input pg-select",
      "aria-label": "Stylesheet",
      onchange: async (ev) => {
        pg.state = await loadStateData(pg.state.project, ev.target.value);
        pg.baseTokens = { ...pg.state.tokens };
        pg.tokens = { ...pg.state.tokens };
        pg.statusText = `Loaded ${ev.target.value}`;
        drawAll();
      },
    }, pg.state.stylesheets.map((s) => el("option", { value: s, selected: s === pg.state.stylesheet, text: s })));

    const topRow = el("div", { class: "row pg-bar-row" },
      projectSelect,
      el("span", { class: "tag", text: isScoot ? "VB Scoot" : (pg.state.stack || "CSS Tokens") }),
      sheetSelect,
      pg.state.routes.length > 1 && selectControl("Route", pg.route, pg.state.routes, (r) => {
        pg.route = r;
        pg.pageIndex = Math.max(0, pg.state.pages.findIndex((p) => p.route === r));
        pg.selectedSectionId = null;
        drawAll();
      }),
      el("span", { class: "grow" }),
      copyButton(formatSnippet(pg.state, pg.tokens), isScoot ? "Copy commands" : "Copy CSS"),
      opts.runId && button("Apply to build", async () => {
        const res = await post("/api/design/tokens", {
          project: pg.state.project,
          run: opts.runId,
          ...(pg.state.stylesheet ? { stylesheet: pg.state.stylesheet } : {}),
          tokens: pg.tokens,
          apply: "run",
          confirm: true,
        });
        pg.baseTokens = { ...pg.tokens };
        pg.statusText = res.commit ? `Saved on build branch (${res.commit.slice(0, 7)})` : "Saved on build branch";
        announce("Design tokens applied to build branch.");
        await opts.onApplied?.();
        drawAll();
      }, { primary: hasChanges(), quiet: !hasChanges(), title: "Commits token updates to this build's isolated branch (never mutates main)" }),
      button("Send to Chat", () => {
        const prompt = buildDesignPrompt(pg.state, pg.tokens, pg.fontStyle);
        go("askDesign", prompt, { targetMode: "build", projectName: pg.state.project });
      }, { icon: "chat", quiet: Boolean(opts.runId), primary: !opts.runId && hasChanges() }),
      hasChanges() && button("Reset", () => {
        pg.tokens = { ...pg.baseTokens };
        pg.statusText = "";
        drawAll();
      }, { quiet: true }),
    );

    const detectedCss = pg.state.cssTokens ?? [];
    const primaryCssColors = !isScoot
      ? detectedCss.filter((t) => t.category === "color" && /^#[0-9a-f]{6}$/i.test(pg.tokens[t.name] ?? t.value)).slice(0, 5)
      : [];
    const radiusKey = !isScoot ? (pg.state.roles?.radius ?? detectedCss.find((t) => t.category === "radius")?.name ?? null) : null;

    const cssColorControl = (tok) => {
      const val = pg.tokens[tok.name] ?? tok.value;
      const picker = el("input", {
        type: "color",
        value: /^#[0-9a-f]{6}$/i.test(val) ? val : "#2563eb",
        "aria-label": tok.name,
        oninput: (ev) => {
          pg.tokens[tok.name] = ev.target.value.toLowerCase();
          syncLiveVars();
        },
        onchange: () => drawThemeBar(),
      });
      return el("label", { class: "pg-control pg-css-chip", title: `${tok.name}: ${val}` },
        picker,
        el("code", { text: tok.name }),
      );
    };

    const controlsRow = isScoot
      ? el("div", { class: "row pg-controls-row" },
        el("div", { class: "pg-control" }, el("span", { text: "Accent" }), el("div", { class: "row pg-accent-pick" }, accentInput, swatches)),
        selectControl("Palette", pg.tokens.palette ?? "light", pg.state.choices.palette ?? [], (v) => {
          pg.tokens.palette = v;
          drawAll();
        }),
        selectControl("Look", pg.tokens.look ?? "soft", pg.state.choices.look ?? [], (v) => {
          pg.tokens.look = v;
          if (v === "editorial") pg.fontStyle = "editorial";
          drawAll();
        }),
        selectControl("Font", pg.fontStyle, FONT_CHOICES, (v) => {
          pg.fontStyle = v;
          syncLiveVars();
        }),
        selectControl("Motion", pg.tokens.motion ?? "calm", pg.state.choices.motion ?? [], (v) => {
          pg.tokens.motion = v;
          drawAll();
        }),
        button(pg.moreTokensOpen ? "Less" : "Layout", () => {
          pg.moreTokensOpen = !pg.moreTokensOpen;
          drawThemeBar();
        }, { icon: "sliders", quiet: true }),
      )
      : el("div", { class: "row pg-controls-row" },
        primaryCssColors.length > 0
          ? primaryCssColors.map(cssColorControl)
          : el("div", { class: "pg-control" }, el("span", { text: "Accent" }), el("div", { class: "row pg-accent-pick" }, accentInput, swatches)),
        radiusKey && selectControl("Radius", pg.tokens[radiusKey] ?? "10px", ["0px", "4px", "8px", "10px", "16px", "24px", ...(pg.tokens[radiusKey] && !["0px", "4px", "8px", "10px", "16px", "24px"].includes(pg.tokens[radiusKey]) ? [pg.tokens[radiusKey]] : [])], (v) => {
          pg.tokens[radiusKey] = v;
          drawAll();
        }),
        selectControl("Font", pg.fontStyle, FONT_CHOICES, (v) => {
          pg.fontStyle = v;
          syncLiveVars();
        }),
        detectedCss.length > 0 && button(`${pg.tokenDrawerOpen ? "Hide" : "Tokens"} (${detectedCss.length})`, () => {
          pg.tokenDrawerOpen = !pg.tokenDrawerOpen;
          drawThemeBar();
        }, { icon: "sliders", quiet: true }),
      );

    const extraRow = isScoot && pg.moreTokensOpen && el("div", { class: "row pg-controls-row pg-extra-row" },
      selectControl("Header", pg.tokens.header ?? "clean", pg.state.choices.header ?? [], (v) => {
        pg.tokens.header = v;
        drawAll();
      }),
      selectControl("Footer", pg.tokens.footer ?? "simple", pg.state.choices.footer ?? [], (v) => {
        pg.tokens.footer = v;
        drawAll();
      }),
      selectControl("Background", pg.tokens.background ?? "plain", pg.state.choices.background ?? [], (v) => {
        pg.tokens.background = v;
        drawAll();
      }),
    );

    const tokenStudioRow = !isScoot && pg.tokenDrawerOpen && detectedCss.length > 0 && el("div", { class: "pg-token-drawer" },
      detectedCss.slice(0, 40).map((tok) => {
        const cur = pg.tokens[tok.name] ?? tok.value;
        const isHex = /^#[0-9a-f]{6}$/i.test(cur);
        const textInput = el("input", {
          class: "input pg-token-input",
          value: cur,
          "aria-label": tok.name,
          oninput: (ev) => {
            pg.tokens[tok.name] = ev.target.value;
            syncLiveVars();
          },
          onchange: () => drawThemeBar(),
        });
        const colorInput = isHex && el("input", {
          type: "color",
          value: cur,
          "aria-label": `${tok.name} swatch`,
          oninput: (ev) => {
            pg.tokens[tok.name] = ev.target.value.toLowerCase();
            textInput.value = pg.tokens[tok.name];
            syncLiveVars();
          },
          onchange: () => drawThemeBar(),
        });
        return el("div", { class: "pg-token-item" },
          el("div", { class: "row pg-token-head" },
            el("code", { class: "path grow", text: tok.name, title: `${tok.name} (${tok.selector})` }),
            el("span", { class: "tag", text: tok.category }),
          ),
          el("div", { class: "row pg-token-edit" }, colorInput, textInput),
        );
      }),
    );

    themeBar.replaceChildren(...[topRow, controlsRow, extraRow, tokenStudioRow].filter(Boolean));
  };

  const drawAll = () => {
    drawThemeBar();
    drawInspector();
    drawZoomBar();
    drawCanvas();
    if (hasChanges()) schedulePreviewSync();
  };

  drawAll();
  if (pg.viewMode === "canvas") requestAnimationFrame(fitCanvas);
  return [root];
}
