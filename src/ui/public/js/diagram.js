// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { announce, button, copy, dropdown, el, problem } from "./dom.js";
import { renderMermaidSvg } from "./mermaid-render.js";

// Diagram Mode: live interactive Mermaid SVG canvas with starter templates, themes, zoom, editable source, and SVG export.
// Pure DOM + SVG only (I15).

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
  if (activeDiagramSink) {
    activeDiagramSink(patch);
    return true;
  }
  return false;
}

function isDarkUi() {
  const mode = document.documentElement.dataset.mode;
  if (mode === "light") return false;
  if (mode === "dark") return true;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
}

/** Render Diagram Mode inside the right-hand panel body. */
export function renderDiagram(opts = {}) {
  const initial = opts.diagram ?? {};
  const state = {
    title: typeof initial.title === "string" && initial.title.trim() ? initial.title.trim() : TEMPLATES[0].label,
    code: typeof initial.code === "string" && initial.code.trim() ? initial.code.trim() : TEMPLATES[0].code,
    theme: THEME_CHOICES.some(([id]) => id === initial.theme) ? initial.theme : "auto",
    zoom: 1,
    showCode: false,
    svg: null,
  };

  let toastTimer = 0;
  const root = el("div", { class: "dg-root" });
  const bar = el("div", { class: "dg-bar" });
  const editorWrap = el("div", { class: "dg-editor", hidden: true });
  const stage = el("div", { class: "dg-stage" });
  const canvas = el("div", { class: "dg-canvas" });
  const toastHost = el("div", { class: "pg-toast-host" });
  stage.append(canvas, toastHost);

  const codeIn = el("textarea", { class: "input dg-code", rows: "8", spellcheck: "false", "aria-label": "Mermaid diagram source" });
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

  const drawSvg = () => {
    const res = renderMermaidSvg(state.code, { theme: state.theme, dark: isDarkUi() });
    if (res.error) {
      state.svg = null;
      canvas.replaceChildren(problem(res.error));
      return;
    }
    state.svg = res.svg;
    const baseW = Number(res.svg.getAttribute("width") || 600);
    const baseH = Number(res.svg.getAttribute("height") || 320);
    res.svg.style.width = `${Math.round(baseW * state.zoom)}px`;
    res.svg.style.height = `${Math.round(baseH * state.zoom)}px`;
    canvas.replaceChildren(res.svg);
  };

  const downloadSvg = () => {
    if (!state.svg) return;
    const xml = new XMLSerializer().serializeToString(state.svg);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: `${state.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "diagram"}.svg` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    announce("SVG downloaded.");
  };

  const drawBar = () => {
    const matchedTpl = TEMPLATES.find((t) => t.code.trim() === state.code.trim())?.id ?? "";
    const tplChoices = [...(matchedTpl ? [] : [["", state.title]]), ...TEMPLATES.map((t) => [t.id, t.label])];
    bar.replaceChildren(
      dropdown("Diagram template", tplChoices, matchedTpl, (id) => {
        const tpl = TEMPLATES.find((t) => t.id === id);
        if (!tpl) return;
        state.title = tpl.label;
        state.code = tpl.code;
        codeIn.value = tpl.code;
        drawBar();
        drawSvg();
      }),
      dropdown("Diagram theme", THEME_CHOICES, state.theme, (theme) => {
        state.theme = theme;
        drawBar();
        drawSvg();
      }),
      button(state.showCode ? "Hide code" : "Code", () => {
        state.showCode = !state.showCode;
        editorWrap.hidden = !state.showCode;
        drawBar();
        if (state.showCode) codeIn.focus();
      }, { icon: "code", quiet: true }),
      el("span", { class: "grow" }),
      button("−", () => { state.zoom = Math.max(0.5, +(state.zoom - 0.15).toFixed(2)); drawBar(); drawSvg(); }, { quiet: true, title: "Zoom out" }),
      button(`${Math.round(state.zoom * 100)}%`, () => { state.zoom = 1; drawBar(); drawSvg(); }, { quiet: true, title: "Reset zoom" }),
      button("+", () => { state.zoom = Math.min(2, +(state.zoom + 0.15).toFixed(2)); drawBar(); drawSvg(); }, { quiet: true, title: "Zoom in" }),
      button("Copy", () => { void copy(state.code); showToast("Copied Mermaid code"); }, { icon: "copy", quiet: true }),
      button("SVG", downloadSvg, { icon: "download", quiet: true, title: "Download SVG" }),
    );
  };

  codeIn.addEventListener("input", () => {
    state.code = codeIn.value;
    drawSvg();
  });

  activeDiagramSink = (patch) => {
    if (!root.isConnected) {
      activeDiagramSink = null;
      return;
    }
    if (typeof patch.title === "string" && patch.title.trim()) state.title = patch.title.trim().slice(0, 80);
    if (typeof patch.code === "string" && patch.code.trim()) {
      state.code = patch.code.trim();
      codeIn.value = state.code;
    }
    if (THEME_CHOICES.some(([id]) => id === patch.theme)) state.theme = patch.theme;
    drawBar();
    drawSvg();
    showToast(typeof patch.note === "string" && patch.note.trim() ? patch.note.trim().slice(0, 120) : `Updated: ${state.title}`);
  };

  drawBar();
  drawSvg();
  if (typeof initial.note === "string" && initial.note.trim()) showToast(initial.note.trim().slice(0, 120));
  return [root];
}
