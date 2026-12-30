// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { app } from "./api.js";
import { announce, button, confirmed, copy, dropdown, el, icon, menu, problem } from "./dom.js";
import { renderMermaidSvg } from "./mermaid-render.js";

// Diagram Mode: pannable, zoomable Mermaid SVG canvas with per-chat saved diagrams, blank canvas creation,
// "Templates >" submenu, theme picker, live code editor, copy, and SVG export. Pure DOM + SVG only (I15).

const TEMPLATES = [
  { id: "web-app", label: "Web App Architecture", code: `flowchart LR\n  User(["User Browser"]) --> CDN["Edge CDN"]\n  CDN --> Web["Web App"]\n  Web --> API["API Server"]\n  API --> DB[("Primary Database")]\n  API --> Cache[("Redis Cache")]` },
  { id: "api-auth", label: "API Auth Sequence", code: `sequenceDiagram\n  participant Client\n  participant API\n  participant Auth\n  Client->>API: POST /login\n  API->>Auth: Verify credentials\n  Auth-->>API: Signed token\n  API-->>Client: 200 OK + session cookie` },
  { id: "ci-pipeline", label: "CI/CD Pipeline", code: `flowchart LR\n  Push(["Git Push"]) --> Lint["Typecheck & Lint"]\n  Lint --> Tests["Unit & E2E Tests"]\n  Tests --> Gate{"All green?"}\n  Gate -->|Yes| Build["Build Artifact"]\n  Gate -->|No| Fix["Notify Author"]\n  Build --> Deploy(["Deploy to Production"])` },
  { id: "data-model", label: "Data Model (ER)", code: `erDiagram\n  USER ||--o{ ORDER : places\n  ORDER ||--|{ LINE_ITEM : contains\n  PRODUCT ||--o{ LINE_ITEM : referenced_by` },
  { id: "state-machine", label: "Order State Machine", code: `stateDiagram-v2\n  [*] --> Draft\n  Draft --> Pending : submit\n  Pending --> Paid : payment_ok\n  Pending --> Cancelled : timeout\n  Paid --> Shipped : dispatch\n  Shipped --> [*]` },
  { id: "user-journey", label: "Onboarding Flow", code: `flowchart TD\n  Start(["Landing Page"]) --> Signup["Create Account"]\n  Signup --> Setup["Pick Starter Template"]\n  Setup --> Preview["Live Preview"]\n  Preview --> Happy{"Ready to publish?"}\n  Happy -->|Yes| Live(["Site Live"])\n  Happy -->|Tweak| Setup` },
  { id: "microservices", label: "Event-Driven Services", code: `flowchart LR\n  subgraph Edge ["Public Edge"]\n    GW["API Gateway"]\n  end\n  subgraph Core ["Core Services"]\n    Orders["Orders Service"]\n    Billing["Billing Service"]\n    Notify["Notifications"]\n  end\n  GW --> Orders\n  Orders -.->|order.created| Billing\n  Billing -.->|payment.ok| Notify` },
  { id: "decision-tree", label: "Decision Tree", code: `flowchart TD\n  Q1{"Need real-time sync?"}\n  Q1 -->|Yes| WS["Use WebSockets / SSE"]\n  Q1 -->|No| Q2{"Heavy compute?"}\n  Q2 -->|Yes| Queue["Background Job Queue"]\n  Q2 -->|No| REST["Simple HTTP Endpoint"]` },
];

const THEME_CHOICES = [
  ["auto", "Auto"],
  ["ocean", "Ocean"],
  ["warm", "Warm"],
  ["forest", "Forest"],
  ["mono", "Mono"],
];

let activeDiagramSink = null;

/** Push a live agent diagram update into the currently mounted Diagram panel, if any. */
export function applyDiagramCanvas(patch) {
  if (!patch || typeof patch !== "object") return false;
  return activeDiagramSink ? activeDiagramSink(patch) : false;
}

function isDarkUi() {
  const mode = document.documentElement.dataset.mode;
  if (mode === "light") return false;
  if (mode === "dark") return true;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
}

const storageKey = (chatId) => `vbh.diagrams.${chatId || "scratch"}`;
const SAVED_LIBRARY_KEY = "vbh.diagrams.saved";

/** Whether this chat already has saved diagrams in localStorage. */
export function hasSavedDiagrams(chatId) {
  return chatId ? loadSaved(chatId).length > 0 : false;
}

function loadListFrom(key) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((d) => d && typeof d.id === "string" && typeof d.title === "string" && typeof d.code === "string")
      .map((d) => ({
        id: d.id,
        title: d.title,
        code: d.code,
        theme: THEME_CHOICES.some(([id]) => id === d.theme) ? d.theme : "auto",
        ...(d.hidden === true ? { hidden: true } : {}),
      }))
      .slice(0, 40);
  } catch {
    return [];
  }
}

function saveListTo(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, 40)));
  } catch { /* ignore quota errors */ }
}

function loadSaved(chatId) {
  return loadListFrom(storageKey(chatId));
}

function saveList(chatId, list) {
  saveListTo(storageKey(chatId), list);
}

function loadLibrary() {
  return loadListFrom(SAVED_LIBRARY_KEY);
}

function saveLibrary(list) {
  saveListTo(SAVED_LIBRARY_KEY, list);
}

const newId = () => `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

/** Render Diagram Mode inside the right-hand panel body. */
export function renderDiagram(opts = {}) {
  const chatId = opts.chatId ?? app.chat?.id ?? null;
  const saved = loadSaved(chatId);
  const initial = opts.diagram ?? null;

  const upsertDiagram = (entry) => {
    const title = (typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : "Untitled diagram").slice(0, 80);
    const code = typeof entry.code === "string" ? entry.code : "";
    const theme = THEME_CHOICES.some(([id]) => id === entry.theme) ? entry.theme : "auto";
    // If an existing diagram has the same title and code, reuse it; otherwise create a new saved entry so nothing is lost.
    const existing = saved.find((d) => d.title === title && d.code.trim() === code.trim());
    if (existing) {
      existing.theme = theme;
      delete existing.hidden;
      saveList(chatId, saved);
      return existing;
    }
    const item = { id: newId(), title, code, theme };
    saved.unshift(item);
    saveList(chatId, saved);
    return item;
  };

  let active = initial && typeof initial.code === "string"
    ? upsertDiagram(initial)
    : (saved.find((d) => !d.hidden) ?? null);

  const state = {
    id: active?.id ?? null,
    title: active?.title ?? "Blank diagram",
    code: active?.code ?? "",
    theme: active?.theme ?? "auto",
    zoom: 1,
    panX: 32,
    panY: 32,
    svgW: 600,
    svgH: 320,
    showCode: active === null,
    svg: null,
  };

  let toastTimer = 0;
  const root = el("div", { class: "dg-root" });
  const bar = el("div", { class: "dg-bar" });
  const editorWrap = el("div", { class: "dg-editor", hidden: !state.showCode });
  const stage = el("div", { class: "dg-stage" });
  const viewport = el("div", { class: "dg-viewport" });
  const toastHost = el("div", { class: "pg-toast-host" });
  const hint = el("div", { class: "dg-hint", text: "Drag to pan · Scroll to zoom" });
  stage.append(viewport, hint, toastHost);

  const codeIn = el("textarea", { class: "input dg-code", rows: "8", spellcheck: "false", placeholder: "flowchart LR\n  A[Start] --> B[Next]", "aria-label": "Mermaid diagram source" });
  codeIn.value = state.code;
  editorWrap.append(
    codeIn,
    el("p", { class: "note", text: "Mermaid syntax: flowchart LR/TD, sequenceDiagram, stateDiagram-v2, erDiagram, mindmap, timeline. Wrap labels with () or : in quotes." }),
  );
  root.append(bar, editorWrap, stage);

  const showToast = (text) => {
    clearTimeout(toastTimer);
    const t = el("div", { class: "pg-toast", role: "status", text });
    toastHost.replaceChildren(t);
    toastTimer = setTimeout(() => { if (t.isConnected) t.remove(); }, 3600);
  };

  const persistCurrent = () => {
    if (!state.code.trim() && state.id === null) return;
    if (state.id === null) {
      const created = { id: newId(), title: state.title, code: state.code, theme: state.theme };
      saved.unshift(created);
      state.id = created.id;
    } else {
      const hit = saved.find((d) => d.id === state.id);
      if (hit) {
        hit.title = state.title;
        hit.code = state.code;
        hit.theme = state.theme;
      } else {
        saved.unshift({ id: state.id, title: state.title, code: state.code, theme: state.theme });
      }
    }
    saveList(chatId, saved);
  };

  const clampZoom = (z) => Math.max(0.25, Math.min(3, +z.toFixed(2)));

  const applyTransform = () => {
    viewport.style.transform = `translate(${Math.round(state.panX)}px, ${Math.round(state.panY)}px) scale(${state.zoom})`;
    stage.style.backgroundPosition = `${Math.round(state.panX)}px ${Math.round(state.panY)}px`;
  };

  const fitView = () => {
    const sw = stage.clientWidth || 640;
    const sh = stage.clientHeight || 420;
    const pad = 48;
    const scale = Math.min(1.25, Math.max(0.45, Math.min((sw - pad * 2) / Math.max(1, state.svgW), (sh - pad * 2) / Math.max(1, state.svgH))));
    state.zoom = clampZoom(scale);
    state.panX = (sw - state.svgW * state.zoom) / 2;
    state.panY = Math.max(24, (sh - state.svgH * state.zoom) / 2);
    applyTransform();
    drawBar();
  };

  const zoomAt = (nextZoom, cx = null, cy = null) => {
    const clamped = clampZoom(nextZoom);
    const rect = stage.getBoundingClientRect();
    const ox = cx === null ? rect.width / 2 : cx - rect.left;
    const oy = cy === null ? rect.height / 2 : cy - rect.top;
    const ratio = clamped / state.zoom;
    state.panX = ox - (ox - state.panX) * ratio;
    state.panY = oy - (oy - state.panY) * ratio;
    state.zoom = clamped;
    applyTransform();
    drawBar();
  };

  const selectEntry = (entry, { openCode = false } = {}) => {
    state.id = entry?.id ?? null;
    state.title = entry?.title ?? "Blank diagram";
    state.code = entry?.code ?? "";
    state.theme = entry?.theme ?? "auto";
    codeIn.value = state.code;
    if (openCode) {
      state.showCode = true;
      editorWrap.hidden = false;
    }
    drawBar();
    drawSvg({ fit: true });
    if (openCode) codeIn.focus();
  };

  const drawSvg = ({ fit = false } = {}) => {
    if (!state.code.trim()) {
      state.svg = null;
      viewport.replaceChildren(el("div", { class: "dg-empty" },
        el("strong", { text: "Blank diagram canvas" }),
        el("p", { class: "note", text: "Write Mermaid code above, pick a template, or ask the chat to draw a diagram." }),
      ));
      state.panX = 32;
      state.panY = 32;
      state.zoom = 1;
      applyTransform();
      drawBar();
      return;
    }
    const res = renderMermaidSvg(state.code, { theme: state.theme, dark: isDarkUi(), transparent: true });
    if (res.error) {
      state.svg = null;
      viewport.replaceChildren(el("div", { class: "dg-error" }, problem(res.error)));
      state.panX = 24;
      state.panY = 24;
      state.zoom = 1;
      applyTransform();
      drawBar();
      return;
    }
    state.svg = res.svg;
    state.svgW = Number(res.svg.getAttribute("width") || 600);
    state.svgH = Number(res.svg.getAttribute("height") || 320);
    viewport.replaceChildren(res.svg);
    if (fit) requestAnimationFrame(fitView);
    else applyTransform();
  };

  const downloadSvg = () => {
    const full = renderMermaidSvg(state.code, { theme: state.theme, dark: isDarkUi(), transparent: false });
    if (!full.svg) {
      announce("Add a valid diagram before downloading SVG.");
      showToast("Add a valid diagram before downloading SVG.");
      return;
    }
    const xml = new XMLSerializer().serializeToString(full.svg);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: `${state.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "diagram"}.svg` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    announce("SVG downloaded.");
  };

  const openTemplatesMenu = (anchor) => {
    menu(anchor, TEMPLATES.map((tpl) => ({
      label: tpl.label,
      action: () => {
        const entry = upsertDiagram({ title: tpl.label, code: tpl.code, theme: state.theme });
        selectEntry(entry);
      },
    })));
  };

  const openSessionMenu = (anchor) => {
    const items = saved.length > 0
      ? saved.map((d) => ({
        label: d.hidden ? `${d.title} (hidden)` : d.title,
        checked: d.id === state.id,
        action: () => {
          delete d.hidden;
          saveList(chatId, saved);
          selectEntry(d);
        },
      }))
      : [{ label: "No diagrams in this session yet", disabled: true }];
    menu(anchor, items);
  };

  const openSavedLibraryMenu = (anchor) => {
    const lib = loadLibrary();
    const items = lib.length > 0
      ? lib.map((d) => ({
        label: d.title,
        action: () => {
          const entry = upsertDiagram({ title: d.title, code: d.code, theme: d.theme });
          selectEntry(entry);
        },
      }))
      : [{ label: "No saved diagrams yet", disabled: true }];
    menu(anchor, items);
  };

  const saveToSavedLibrary = () => {
    if (!state.code.trim()) {
      showToast("Write or generate a diagram first");
      return;
    }
    const lib = loadLibrary();
    const title = state.title.trim() || "Untitled diagram";
    const existing = lib.find((d) => d.title === title);
    if (existing) {
      existing.code = state.code;
      existing.theme = state.theme;
    } else {
      lib.unshift({ id: newId(), title, code: state.code, theme: state.theme });
    }
    saveLibrary(lib);
    showToast(`Saved "${title}" to Saved Diagrams`);
  };

  const hideCurrentFromList = () => {
    if (state.id === null) return;
    const hit = saved.find((d) => d.id === state.id);
    if (!hit) return;
    hit.hidden = true;
    saveList(chatId, saved);
    const next = saved.find((d) => !d.hidden) ?? null;
    selectEntry(next, { openCode: next === null });
    showToast(`Removed "${hit.title}" from list (kept in Session diagrams)`);
  };

  const openDiagramMenu = (anchor) => {
    const visible = saved.filter((d) => !d.hidden);
    const libCount = loadLibrary().length;
    const items = [
      ...visible.map((d) => ({
        label: d.title,
        checked: d.id === state.id,
        action: () => selectEntry(d),
      })),
      ...(visible.length > 0 ? [{ line: true }] : []),
      {
        label: "New blank diagram",
        icon: "plus",
        action: () => {
          const item = { id: newId(), title: `Diagram ${saved.length + 1}`, code: "", theme: state.theme };
          saved.unshift(item);
          saveList(chatId, saved);
          selectEntry(item, { openCode: true });
        },
      },
      ...(state.code.trim() ? [{
        label: "Save to Saved Diagrams",
        icon: "download",
        action: saveToSavedLibrary,
      }] : []),
      ...(state.id !== null ? [{
        label: "Remove from list",
        icon: "x",
        action: hideCurrentFromList,
      }] : []),
      { line: true },
      {
        label: saved.length > 0 ? `Session diagrams (${saved.length}) ›` : "Session diagrams ›",
        icon: "list",
        action: () => openSessionMenu(anchor),
      },
      {
        label: libCount > 0 ? `Saved Diagrams (${libCount}) ›` : "Saved Diagrams ›",
        icon: "folder",
        action: () => openSavedLibraryMenu(anchor),
      },
      {
        label: "Templates ›",
        icon: "branch",
        action: () => openTemplatesMenu(anchor),
      },
    ];
    menu(anchor, items);
  };

  const deleteCurrent = async () => {
    if (state.id === null) return;
    if (!await confirmed(`Delete "${state.title}" permanently?`, "Removes this diagram from this chat.", "Delete", true)) return;
    const idx = saved.findIndex((d) => d.id === state.id);
    if (idx !== -1) saved.splice(idx, 1);
    saveList(chatId, saved);
    const next = saved.find((d) => !d.hidden) ?? null;
    selectEntry(next, { openCode: next === null });
    showToast("Diagram deleted");
  };

  // Drag to pan
  let drag = null;
  stage.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || /** @type {Element} */ (ev.target).closest("button, textarea, input")) return;
    drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, px: state.panX, py: state.panY };
    stage.setPointerCapture(ev.pointerId);
    stage.classList.add("panning");
  });
  stage.addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    state.panX = drag.px + (ev.clientX - drag.x);
    state.panY = drag.py + (ev.clientY - drag.y);
    applyTransform();
  });
  const endDrag = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag = null;
    stage.classList.remove("panning");
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);

  // Scroll wheel to zoom around cursor
  stage.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 0.89;
    zoomAt(state.zoom * factor, ev.clientX, ev.clientY);
  }, { passive: false });

  const drawBar = () => {
    const picker = el("button", { type: "button", class: "btn", "aria-haspopup": "menu", "aria-label": "Diagrams", onclick: () => openDiagramMenu(picker) },
      el("span", { class: "path", text: state.title }),
      icon("down"),
    );
    const copyBtn = button("Copy", () => void copy(state.code, copyBtn), { icon: "copy", quiet: true });
    bar.replaceChildren(
      ...[
        picker,
        dropdown("Diagram theme", THEME_CHOICES, state.theme, (theme) => {
          state.theme = theme;
          persistCurrent();
          drawBar();
          drawSvg();
        }),
        button(state.showCode ? "Hide code" : "Code", () => {
          state.showCode = !state.showCode;
          editorWrap.hidden = !state.showCode;
          drawBar();
          if (state.showCode) codeIn.focus();
        }, { icon: "code", quiet: true }),
        state.id !== null && el("button", { type: "button", class: "btn quiet", "aria-label": "Remove from list", title: "Remove from list (keeps in Session diagrams)", onclick: hideCurrentFromList }, icon("x")),
        state.id !== null && el("button", { type: "button", class: "btn quiet danger", "aria-label": "Delete this diagram permanently", title: "Delete this diagram permanently", onclick: () => void deleteCurrent() }, icon("trash")),
        el("span", { class: "grow" }),
        button("−", () => zoomAt(state.zoom - 0.2), { quiet: true, title: "Zoom out" }),
        button(`${Math.round(state.zoom * 100)}%`, fitView, { quiet: true, title: "Fit diagram to canvas" }),
        button("+", () => zoomAt(state.zoom + 0.2), { quiet: true, title: "Zoom in" }),
        copyBtn,
        button("SVG", downloadSvg, { icon: "download", quiet: true, title: "Download SVG" }),
      ].filter(Boolean),
    );
  };

  codeIn.addEventListener("input", () => {
    state.code = codeIn.value;
    persistCurrent();
    drawSvg();
  });

  activeDiagramSink = (patch) => {
    if (!root.isConnected) {
      activeDiagramSink = null;
      return false;
    }
    const entry = upsertDiagram({
      title: typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : `Diagram ${saved.length + 1}`,
      code: typeof patch.code === "string" ? patch.code : state.code,
      theme: THEME_CHOICES.some(([id]) => id === patch.theme) ? patch.theme : state.theme,
    });
    selectEntry(entry);
    showToast(typeof patch.note === "string" && patch.note.trim() ? patch.note.trim().slice(0, 120) : `Saved: ${entry.title}`);
    return true;
  };

  drawBar();
  drawSvg({ fit: true });
  if (initial && typeof initial.note === "string" && initial.note.trim()) showToast(initial.note.trim().slice(0, 120));
  return [root];
}
