// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC
//
// The harness app (DESIGN.md 11.3-11.5). Plain browser JavaScript, no build step. Model output is never inserted
// as HTML: every text goes into the page through textContent, and the Markdown renderer builds DOM nodes. Icons
// are SVG elements built from fixed path data below.
"use strict";

(() => {
  const TOKEN = document.querySelector('meta[name="harness-token"]').content;
  const $ = (id) => document.getElementById(id);
  const SVG = "http://www.w3.org/2000/svg";
  const MARK = { done: "✓", cur: "●", wait: "", blocked: "✕", skipped: "↷" };
  const FINISHED = ["done", "failed", "stopped", "plan_rejected"];
  const RUNNING = ["running", "planning", "starting"];
  const SUB_STEPS = [["Read", "task.gather"], ["Write", "task.implement"], ["Apply", "task.apply"], ["Check", "task.gates"],
    ["Fix", "task.fix"], ["Review", "review"], ["Commit", "task.commit"]];
  const STAGE_WORDS = {
    intake: "Making a separate copy of your project and running its checks once",
    map: "Reading the project", plan: "Planning the tasks", "plan.check": "Checking the plan",
    "task.gather": "Reading files", "task.implement": "Writing changes", "task.apply": "Applying edits",
    "task.gates": "Running your checks", "task.fix": "Fixing what the checks found", "task.commit": "Committing",
    integration: "Running the final checks", final_review: "Reviewing the whole change", report: "Writing the report",
  };

  // A phone in LAN mode: models, projects and settings stay on the computer running the harness.
  const REMOTE = !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const MOD_KEY = IS_MAC ? "Cmd" : "Ctrl";
  const MAX_PAYLOAD_BYTES = 1024 * 1024;
  const MAX_CSV_BYTES = 512000;
  const IMAGE_TOKENS = 1500;
  const MAX_ATTACH_CHARS = 8000;
  const utf8Encoder = new TextEncoder();
  const utf8Bytes = (s) => utf8Encoder.encode(String(s || "")).length;

  function announce(text) {
    const sr = $("sr-status");
    if (!sr) return;
    sr.textContent = "";
    requestAnimationFrame(() => { sr.textContent = String(text || ""); });
  }

  function wireRovingKeys(container, selector, orientation, activateOnMove) {
    container.addEventListener("keydown", (ev) => {
      const items = [...container.querySelectorAll(selector)].filter((el) => !el.disabled && !el.hidden);
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement);
      if (idx < 0) return;
      const horiz = orientation === "horizontal" || orientation === "both";
      const vert = orientation === "vertical" || orientation === "both";
      let next = -1;
      if ((horiz && ev.key === "ArrowRight") || (vert && ev.key === "ArrowDown")) next = (idx + 1) % items.length;
      else if ((horiz && ev.key === "ArrowLeft") || (vert && ev.key === "ArrowUp")) next = (idx - 1 + items.length) % items.length;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = items.length - 1;
      if (next < 0) return;
      ev.preventDefault();
      items[next].focus();
      if (activateOnMove) items[next].click();
    });
  }

  const app = {
    remote: REMOTE,
    state: null, chat: null, mode: "chat", view: "home", stream: null, streamId: null, builds: new Map(),
    projects: [], settingsTab: "models", appearance: { mode: "system", dark: {}, light: {} }, preview: null, chatsTimer: null,
    probeTimer: null, settingsModes: null, tokenExpired: false, compacting: false, transientNoteUntil: 0,
    transientNoteTimer: null, lastTurn: null, focusSettingsTab: false,
  };

  function enterToSend() {
    try { return localStorage.getItem("harness.enterSend") !== "0"; } catch (e) { return true; }
  }
  function setEnterToSend(on) {
    try { localStorage.setItem("harness.enterSend", on ? "1" : "0"); } catch (e) { /* storage may be off */ }
    syncComposer();
  }

  function pollProbe() {
    if (app.probeTimer) return;
    app.probeTimer = setInterval(async () => {
      try {
        const p = await get("/api/probe");
        if (!p || !p.status) { clearInterval(app.probeTimer); app.probeTimer = null; return; }
        app.probed = p;
        if (p.status !== "probing") {
          clearInterval(app.probeTimer);
          app.probeTimer = null;
          abilities.clear();
          ctxCache.key = null;
          syncStatus();
          syncComposer();
          if (app.view === "settings" && app.settingsTab === "models") renderSettings();
          else if (app.view === "home") renderHome();
        }
      } catch (e) {
        clearInterval(app.probeTimer);
        app.probeTimer = null;
        app.probed = { status: "error", model: app.probed && app.probed.model, error: (e && e.message) || "Could not check model status." };
        syncStatus();
        syncComposer();
        if (app.view === "settings" && app.settingsTab === "models") renderSettings();
        else if (app.view === "home") renderHome();
      }
    }, 1200);
  }

  // ---------------------------------------------------------------- icons (fixed path data, built as SVG nodes)

  const ICONS = {
    chat: [["p", "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.5 3.5V16h0A2.5 2.5 0 0 1 4 13.5z"]],
    build: [["p", "M12 3 3 7.8l9 4.8 9-4.8z"], ["p", "m3 12.2 9 4.8 9-4.8"], ["p", "m3 16.4 9 4.6 9-4.6"]],
    plus: [["p", "M12 5v14M5 12h14"]],
    sliders: [["p", "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"], ["c", 15, 6, 2], ["c", 9, 12, 2], ["c", 17, 18, 2]],
    folder: [["p", "M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2h7.2a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"]],
    check: [["p", "m5 12.5 4.5 4.5L19 7.5"]],
    branch: [["c", 7, 5.5, 2], ["c", 7, 18.5, 2], ["c", 17, 7.5, 2], ["p", "M7 7.5v9"], ["p", "M17 9.5c0 4-4 5-9.2 7.6"]],
    more: [["c", 6, 12, 1.2], ["c", 12, 12, 1.2], ["c", 18, 12, 1.2]],
    up: [["p", "M12 19V6M6.5 11.5 12 6l5.5 5.5"]],
    copy: [["r", 8.5, 8.5, 11, 11, 2.2], ["p", "M15.5 8.5V6.7a2.2 2.2 0 0 0-2.2-2.2H6.7a2.2 2.2 0 0 0-2.2 2.2v6.6a2.2 2.2 0 0 0 2.2 2.2h1.8"]],
    doc: [["p", "M7 3.5h6.5l5 5V19a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z"], ["p", "M13.5 3.5V8.5h5M9 13h6M9 16.5h6"]],
    clock: [["c", 12, 12, 8.5], ["p", "M12 7.5V12l3 2"]],
    down: [["p", "m6.5 9.5 5.5 5.5 5.5-5.5"]],
    right: [["p", "m9.5 6.5 5.5 5.5-5.5 5.5"]],
    x: [["p", "M6.5 6.5l11 11M17.5 6.5l-11 11"]],
    q: [["c", 12, 12, 8.5], ["p", "M9.7 9.6a2.4 2.4 0 1 1 3.3 2.2c-.6.3-1 .8-1 1.4v.6M12 16.6h.01"]],
    stop: [["r", 7, 7, 10, 10, 2]],
    server: [["r", 4, 4.5, 16, 6, 1.8], ["r", 4, 13.5, 16, 6, 1.8], ["p", "M8 7.5h.01M8 16.5h.01"]],
    shield: [["p", "M12 3.5 5.5 6v5.6c0 4 2.8 7.2 6.5 8.9 3.7-1.7 6.5-4.9 6.5-8.9V6z"], ["p", "m9.2 12 2 2 3.8-3.8"]],
    play: [["p", "M8 5.8v12.4L18 12z"]],
    link: [["p", "M10.5 13.5a3.8 3.8 0 0 0 5.4 0l2.7-2.7a3.8 3.8 0 0 0-5.4-5.4l-.9.9"], ["p", "M13.5 10.5a3.8 3.8 0 0 0-5.4 0l-2.7 2.7a3.8 3.8 0 0 0 5.4 5.4l.9-.9"]],
    download: [["p", "M12 4.5v10.5M7.5 10.5 12 15l4.5-4.5M5 19.5h14"]],
    spark: [["p", "M12 4v4M12 16v4M4 12h4M16 12h4M6.6 6.6l2.2 2.2M15.2 15.2l2.2 2.2M6.6 17.4l2.2-2.2M15.2 8.8l2.2-2.2"]],
    refresh: [["p", "M19 12a7 7 0 1 1-2-4.9M19 4.5v3.6h-3.6"]],
    note: [["p", "M5 19.5h4L19 9.5l-4-4-10 10z"], ["p", "m13.5 7 4 4"]],
    pause: [["p", "M9 6.5v11M15 6.5v11"]],
    sun: [["c", 12, 12, 3.8], ["p", "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"]],
    moon: [["p", "M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"]],
    monitor: [["r", 3.5, 4.5, 17, 11.5, 2], ["p", "M8.5 20h7M12 16v4"]],
    palette: [["p", "M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.2-1-1.6-1-2.6 0-.9.7-1.6 1.6-1.6h2.1a4 4 0 0 0 4-4C20.5 6.6 16.7 3.5 12 3.5z"],
      ["c", 7.8, 11.5, 1], ["c", 10, 7.6, 1], ["c", 14.6, 7.6, 1]],
    resume: [["p", "M6 5.5v13"], ["p", "M10 5.8v12.4L19 12z"]],
    menu: [["p", "M4 7h16M4 12h16M4 17h16"]],
  };

  function icon(name, cls) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "i" + (cls ? " " + cls : ""));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    for (const [kind, ...a] of ICONS[name] || []) {
      let shape;
      if (kind === "p") { shape = document.createElementNS(SVG, "path"); shape.setAttribute("d", a[0]); }
      else if (kind === "c") { shape = document.createElementNS(SVG, "circle"); ["cx", "cy", "r"].forEach((k, i) => shape.setAttribute(k, a[i])); }
      else { shape = document.createElementNS(SVG, "rect"); ["x", "y", "width", "height", "rx"].forEach((k, i) => shape.setAttribute(k, a[i])); }
      svg.append(shape);
    }
    return svg;
  }

  // <span data-icon="name"> in index.html becomes its icon.
  function hydrateIcons(root) {
    for (const span of root.querySelectorAll("span[data-icon]")) span.replaceWith(icon(span.dataset.icon, "sm"));
  }

  // ---------------------------------------------------------------- DOM helpers (text only)

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function button(label, attrs, iconName) {
    const b = el("button", Object.assign({ type: "button", class: "btn" }, attrs || {}));
    if (iconName) b.append(icon(iconName, "sm"));
    if (label) b.append(document.createTextNode(label));
    return b;
  }

  // ---------------------------------------------------------------- lattice loader (3x3 orbit + done/error marks)

  const LL_ORBIT = [0, 1, 2, 7, null, 3, 6, 5, 4];
  const LL_MARKS = { done: [2, 3, 5, 7], error: [0, 2, 4, 6, 8] };

  function fmtStopwatch(ms) {
    const s = Math.max(0, ms) / 1000;
    return s < 60 ? s.toFixed(1) + "s" : Math.floor(s / 60) + "m " + (s % 60).toFixed(1).padStart(4, "0") + "s";
  }

  function latticeLoader(opts) {
    const o = opts || {};
    const run = el("span", { class: "ll-run", "aria-hidden": "true" });
    for (const unit of LL_ORBIT) {
      run.append(el("span", unit === null ? { class: "ll-cell", "data-hole": "" } : { class: "ll-cell", "data-d": String(unit) }));
    }
    const mark = el("span", { class: "ll-mark", "aria-hidden": "true" });
    const markCells = [];
    for (let i = 0; i < 9; i += 1) {
      const c = el("span", { class: "ll-cell" });
      markCells.push(c);
      mark.append(c);
    }
    const labelEl = o.label ? el("span", { class: "ll-label", text: o.label }) : null;
    const timerEl = o.timer ? el("span", { class: "ll-timer", text: "0.0s" }) : null;
    const node = el("span", { class: "ll" + (o.size === "sm" ? " sm" : "") + (o.cls ? " " + o.cls : ""), "data-status": "working", "data-glow": o.glow === false ? null : "" },
      el("span", { class: "ll-grid" }, run, mark), labelEl, timerEl);
    const started = performance.now();
    let iv = null;
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    if (timerEl) {
      iv = setInterval(() => {
        if (!document.contains(node) && performance.now() - started > 500) { stop(); return; }
        timerEl.textContent = fmtStopwatch(performance.now() - started);
      }, 100);
    }
    const setStatus = (status, finalLabel, finalMs) => {
      node.setAttribute("data-status", status);
      if (status !== "working") stop();
      const lit = LL_MARKS[status] || [];
      markCells.forEach((c, idx) => {
        if (lit.includes(idx)) c.setAttribute("data-on", "");
        else c.removeAttribute("data-on");
      });
      if (labelEl && finalLabel !== undefined) labelEl.textContent = finalLabel;
      if (timerEl && finalMs !== undefined) timerEl.textContent = fmtStopwatch(finalMs);
    };
    const setLabel = (text) => { if (labelEl) labelEl.textContent = text; };
    return { node, setLabel, setStatus, stop };
  }

  // ---------------------------------------------------------------- morphing send / stop SVG glyph

  const SEND_ARROW = [12, 4.5, 18.5, 11, 14.25, 11, 14.25, 19.5, 9.75, 19.5, 9.75, 11, 5.5, 11];
  const SEND_STOP = [12, 6, 18, 6, 18, 12, 18, 18, 6, 18, 6, 12, 6, 6];

  function polyPath(pts) {
    let d = "M" + pts[0].toFixed(2) + " " + pts[1].toFixed(2);
    for (let i = 2; i < pts.length; i += 2) d += "L" + pts[i].toFixed(2) + " " + pts[i + 1].toFixed(2);
    return d + "Z";
  }

  function easeInOutQuart(x) {
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  }

  function createSendGlyph() {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "send-glyph");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.75");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("d", polyPath(SEND_ARROW));
    svg.append(path);
    let current = 0;
    let target = 0;
    let raf = 0;
    const draw = (t, dir) => {
      const pts = SEND_ARROW.map((a, i) => a + (SEND_STOP[i] - a) * t);
      path.setAttribute("d", polyPath(pts));
      const goo = Math.sin(t * Math.PI);
      const sx = 1 - 0.12 * goo;
      svg.style.transform = goo > 0.001 ? "rotate(" + (dir * 8 * goo).toFixed(2) + "deg) scale(" + sx.toFixed(3) + "," + (1 / sx).toFixed(3) + ")" : "";
    };
    return {
      node: svg,
      setBusy(busy) {
        const next = busy ? 1 : 0;
        if (next === target) return;
        target = next;
        if (raf) cancelAnimationFrame(raf);
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { current = next; draw(current, 1); return; }
        const from = current;
        const dir = next > from ? 1 : -1;
        const start = performance.now();
        const dur = 240;
        const tick = (now) => {
          const p = Math.min(1, (now - start) / dur);
          current = from + (next - from) * easeInOutQuart(p);
          draw(current, dir);
          if (p < 1) raf = requestAnimationFrame(tick);
          else { raf = 0; current = next; draw(current, dir); }
        };
        raf = requestAnimationFrame(tick);
      },
    };
  }
  const sendGlyph = createSendGlyph();

  function copyText(text, b) {
    navigator.clipboard.writeText(text).then(() => {
      const old = b.lastChild.textContent;
      b.lastChild.textContent = "Copied";
      setTimeout(() => { b.lastChild.textContent = old; }, 1200);
    }).catch(() => {});
  }

  // ---------------------------------------------------------------- server calls

  function handleUnauthorized() {
    window.location.replace("/");
    const err = new Error("Session expired. Redirecting to pairing…");
    err.unauthorized = true;
    return err;
  }

  async function get(path) {
    const res = await fetch(path, { headers: { Accept: "application/json" } });
    if (res.status === 401) throw handleUnauthorized();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
    return data;
  }

  function showRestartBanner() {
    app.tokenExpired = true;
    const n = $("composer-note");
    if (!n) return;
    clear(n);
    n.className = "composer-note bad";
    const btn = button("Reload page", { class: "btn sm primary" }, "refresh");
    btn.addEventListener("click", () => location.reload());
    n.append(icon("x", "sm"), document.createTextNode("VB Harness restarted — reload this page to reconnect."), btn);
  }

  function apiError(res, data) {
    if (res.status === 401) return handleUnauthorized();
    if (res.status === 403 && data && data.error === "missing or wrong token") {
      showRestartBanner();
      const err = new Error("VB Harness restarted — reload this page to reconnect.");
      err.tokenExpired = true;
      return err;
    }
    return new Error((data && data.error) || "HTTP " + res.status);
  }

  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Harness-Token": TOKEN },
      body: JSON.stringify(body || {}),
    });
    if (res.status === 401) throw handleUnauthorized();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw apiError(res, data);
    return data;
  }

  // A POST that may answer 409 with {"confirm": {...}}: what it would run, for the user to agree to first.
  async function postConfirmable(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Harness-Token": TOKEN },
      body: JSON.stringify(body || {}),
    });
    if (res.status === 401) throw handleUnauthorized();
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.confirm) return { confirm: data.confirm };
    if (!res.ok) throw apiError(res, data);
    return { done: data };
  }

  // ---------------------------------------------------------------- safe Markdown

  // Inline: code spans, **strong**, *em* / _em_, [text](url) shown as text plus the URL in brackets.
  function inline(text) {
    const frag = document.createDocumentFragment();
    const re = /(\x60[^\x60\n]+\x60)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|_[^_\n]+_)|(\[[^\]\n]+\]\([^)\s]+\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
      const t = m[0];
      if (m[1]) frag.append(el("code", { text: t.slice(1, -1) }));
      else if (m[2]) frag.append(el("strong", { text: t.slice(2, -2) }));
      else if (m[3]) frag.append(el("em", { text: t.slice(1, -1) }));
      else {
        const label = t.slice(1, t.indexOf("]("));
        const url = t.slice(t.indexOf("](") + 2, -1);
        frag.append(el("span", { class: "link-text", text: label + " (" + url + ")" }));
      }
      last = m.index + t.length;
    }
    if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
    return frag;
  }

  function codeBlock(code, lang) {
    const copy = button("Copy", { class: "btn ghost sm" }, "copy");
    copy.addEventListener("click", () => copyText(code, copy));
    const pre = el("pre", {}, el("code", { text: code }));
    if (lang) pre.setAttribute("data-lang", lang);
    return el("div", { class: "codeblock" }, el("div", { class: "code-head" }, el("span", { text: lang || "code" }), copy), pre);
  }

  // A table's second line: | --- | :---: | ...
  const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

  // The cells of one table row; "\|" is a literal pipe inside a cell.
  function cells(row) {
    const parts = row.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/);
    return parts.map((c) => c.trim().replace(/\\\|/g, "|"));
  }

  function markdown(text) {
    const root = document.createDocumentFragment();
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    let i = 0;
    let para = [];
    const flush = () => {
      if (para.length) root.append(el("p", {}, inline(para.join(" "))));
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^\s*(\x60{3,}|~{3,})\s*([\w+-]*)\s*$/);
      if (fence) {
        flush();
        const body = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
        i += 1;
        root.append(codeBlock(body.join("\n"), fence[2]));
        continue;
      }
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flush();
        root.append(el("h" + Math.min(h[1].length + 1, 4), {}, inline(h[2])));
        i += 1;
        continue;
      }
      if (/^\s*\|/.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
        flush();
        const head = cells(line);
        const table = el("table", {}, el("thead", {}, el("tr", {}, ...head.map((c) => el("th", {}, inline(c))))));
        const tbody = el("tbody");
        i += 2;
        while (i < lines.length && /^\s*\|/.test(lines[i])) {
          tbody.append(el("tr", {}, ...cells(lines[i]).map((c) => el("td", {}, inline(c)))));
          i += 1;
        }
        table.append(tbody);
        root.append(el("div", { class: "table-wrap" }, table));
        continue;
      }
      const item = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
      if (item) {
        flush();
        const ordered = /\d/.test(item[1]);
        const list = el(ordered ? "ol" : "ul");
        while (i < lines.length) {
          const m = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
          if (!m || /\d/.test(m[1]) !== ordered) break;
          list.append(el("li", {}, inline(m[2])));
          i += 1;
        }
        root.append(list);
        continue;
      }
      if (line.trim() === "") flush();
      else para.push(line.trim());
      i += 1;
    }
    flush();
    return root;
  }

  // ---------------------------------------------------------------- state, sidebar, top bar

  async function loadState() {
    app.state = await get("/api/state");
    if (app.state.appearance) {
      app.appearance = app.state.appearance;
      try { localStorage.setItem("harness.mode", app.appearance.mode); } catch (e) { /* storage may be off */ }
    }
    if (Array.isArray(app.state.efforts)) app.settingsModes = app.state.efforts;
    if (app.state.probe && app.state.probe.status) {
      app.probed = app.state.probe;
      if (app.probed.status === "probing") pollProbe();
    }
    renderChats();
    renderPicker();
    syncStatus();
    syncComposer();
    fetchContextMeter(false);
  }

  function renderChats() {
    const list = $("chat-list");
    clear(list);
    const chats = app.state ? app.state.chats : [];
    if (!chats.length) {
      list.append(el("div", { class: "side-label", text: "No chats yet" }));
      return;
    }
    const seen = seenMap();
    let seenDirty = false;
    const today = new Date().toDateString();
    let group = null;
    for (const c of chats) {
      const label = new Date(c.updated).toDateString() === today ? "Today" : "Earlier";
      if (label !== group) { list.append(el("div", { class: "side-label", text: label })); group = label; }
      const on = app.view === "chat" && app.chat && app.chat.id === c.id;
      const b = el("button", { class: "chat-item", type: "button", title: c.title, "aria-current": on ? "page" : null },
        el("span", { class: "ic" + iconState(c, on, seen) }, icon(c.run ? "build" : "chat", "sm")), el("span", { class: "t", text: c.title }), chatBadge(c.runStatus));
      if (on && markSeen(c, seen)) seenDirty = true;
      b.addEventListener("click", () => openChat(c.id));
      const del = el("button", { class: "chat-del", type: "button", title: "Delete chat", "aria-label": "Delete chat: " + c.title }, icon("x", "sm"));
      del.addEventListener("click", (ev) => { ev.stopPropagation(); deleteChat(c); });
      list.append(el("div", { class: "chat-row" + (on ? " on" : "") }, b, del));
    }
    if (seenDirty) {
      try { localStorage.setItem("harness.seen", JSON.stringify(seen)); } catch (e) { /* storage may be off */ }
    }
  }

  // Delete a chat after asking. A chat whose build is still going is refused (the server says so too).
  async function deleteChat(c) {
    if (RUNNING.includes(c.runStatus)) {
      await confirmModal("Stop the build first", "\"" + c.title + "\" has a build that is still going. Stop it in the chat, then delete the chat.", "OK", false);
      return;
    }
    const ok = await confirmModal("Delete this chat?", "\"" + c.title + "\" and its messages are deleted. Builds keep their branches and reports. This cannot be undone.", "Delete chat", true);
    if (!ok) return;
    try {
      await post("/api/chats/" + c.id + "/delete", {});
    } catch (e) {
      await confirmModal("Could not delete the chat", e.message || String(e), "OK", false);
      return;
    }
    const current = app.chat && app.chat.id === c.id;
    if (current) app.chat = null;
    await refreshChats();
    if (current) showView("home");
  }

  function chatBadge(st) {
    if (!st) return null;
    if (RUNNING.includes(st)) return el("span", { class: "badge run status-badge", text: "Building" });
    if (st === "waiting") return el("span", { class: "badge warn status-badge", text: "Waiting" });
    if (st === "failed" || st === "plan_rejected") return el("span", { class: "badge bad", text: "Failed" });
    if (st === "stopped") return el("span", { class: "badge plain", text: "Stopped" });
    if (st === "done") return null;
    return null;
  }

  // What the reader has already seen of each chat's build, kept in this browser only.
  function seenMap() {
    try { return JSON.parse(localStorage.getItem("harness.seen") || "{}"); } catch (e) { return {}; }
  }

  function markSeen(c, seen) {
    if (!c.runStatus) return false;
    const map = seen || seenMap();
    if (map[c.id] === c.runStatus) return false;
    map[c.id] = c.runStatus;
    if (!seen) {
      try { localStorage.setItem("harness.seen", JSON.stringify(map)); } catch (e) { /* storage may be off */ }
    }
    return true;
  }

  // " spin" while a build runs; " glow" when it finished, failed or waits for an answer since the chat was last open.
  function iconState(c, open, seen) {
    const st = c.runStatus;
    if (!st) return "";
    if (RUNNING.includes(st)) return " spin";
    if (open) return "";
    return (seen || seenMap())[c.id] === st ? "" : " glow";
  }

  // The chat list again, at most every second (build cards ask for it when a run's status changes).
  function refreshChatsSoon() {
    if (app.chatsTimer) return;
    app.chatsTimer = setTimeout(async () => {
      app.chatsTimer = null;
      try { app.state.chats = await get("/api/chats"); renderChats(); } catch (e) { /* the next change retries */ }
    }, 1000);
  }

  async function refreshChats() {
    app.state.chats = await get("/api/chats");
    renderChats();
  }

  function renderPicker() {
    const pick = $("model-picker");
    clear(pick);
    const models = app.state ? app.state.models : [];
    $("model-box").hidden = !models.length || app.view === "settings";
    models.forEach((m, i) => {
      const o = el("option", { value: String(i), text: m.error ? m.label + " (unreachable)" : m.label });
      if (app.chat && app.chat.model && app.chat.model.profile === m.profile && app.chat.model.model === m.model) o.selected = true;
      pick.append(o);
    });
    const chosen = models[Number(pick.value)];
    $("chip-dot").className = "dot " + (chosen && chosen.error ? "bad" : "ok");
  }

  function currentModel() {
    const models = app.state ? app.state.models : [];
    return models[Number($("model-picker").value)] || models[0] || null;
  }

  // The model line at the foot of the sidebar: set up or not, and whether anything is working right now.
  function syncStatus() {
    const configured = app.state && app.state.configured;
    const m = currentModel();
    const busy = !!app.stream || [...app.builds.values()].some((c) => c.es && RUNNING.includes(c.run.status || "starting"));
    $("status-name").textContent = configured ? (m ? m.model : "model") : "No model set up";
    $("status-text").textContent = !configured ? "" : m && m.error ? "unreachable" : app.stream ? "answering" : busy ? "working" : "ready";
    $("status-dot").className = "dot " + (!configured || (m && m.error) ? "bad" : busy ? "busy" : "ok");
  }

  const EFFORTS = [
    ["quick", "Quick", "Fastest on local models: skips review rounds and keeps only the project's checks."],
    ["balanced", "Balanced", "Recommended: light review and up to 3 fix rounds for a solid speed/quality mix."],
    ["careful", "Careful", "Thorough: full multi-role review, green baseline required, and up to 3 fix rounds."],
  ];

  function effortList() {
    const src = (app.state && Array.isArray(app.state.efforts) && app.state.efforts) || app.settingsModes;
    if (!Array.isArray(src) || !src.length) return EFFORTS;
    const order = ["quick", "balanced", "careful"];
    const byId = new Map(src.map((m) => [m.id, m]));
    return order.map((id) => {
      const s = byId.get(id);
      const fallback = EFFORTS.find((e) => e[0] === id);
      if (!s) return fallback;
      const raw = String(s.text || "").trim();
      const desc = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) + (/[.!?]$/.test(raw) ? "" : ".") : fallback[2];
      return [id, s.label || fallback[1], desc];
    });
  }

  function currentEffort() {
    const list = effortList();
    const m = app.state && app.state.mode;
    return list.find((e) => e[0] === m) || list[1];
  }

  function syncEffortButton() {
    const btn = $("effort-btn");
    const lbl = $("effort-label");
    if (!btn || !lbl) return;
    const configured = app.state && app.state.configured;
    btn.hidden = app.remote || !configured;
    const [id, name] = currentEffort();
    lbl.textContent = name;
    btn.setAttribute("data-max", String(id === "careful"));
  }

  function closeEffortMenu(returnFocus) {
    const menu = $("effort-menu");
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    const btn = $("effort-btn");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("data-on", "false");
    if (returnFocus) btn.focus();
  }

  function renderEffortMenu() {
    const menu = $("effort-menu");
    clear(menu);
    const list = effortList();
    let idx = list.findIndex((e) => e[0] === currentEffort()[0]);
    if (idx < 0) idx = 1;
    const stepPos = (f) => "calc(11px + (100% - 22px) * " + f + ")";
    const fillPos = (f) => (f >= 0.999 ? "100%" : "calc(" + stepPos(f) + " + 7px)");

    const valEl = el("strong", { text: list[idx][1] });
    const descEl = el("div", { class: "pb-effort-desc" });
    const descItems = list.map(([, , text], i) => {
      const item = el("div", { class: "pb-effort-desc-item" + (i === idx ? " on" : ""), text, "aria-hidden": String(i !== idx) });
      descEl.append(item);
      return item;
    });
    const track = el("div", { class: "pb-effort-track", role: "slider", tabindex: "0", "aria-label": "Build carefulness",
      "aria-valuemin": "0", "aria-valuemax": String(list.length - 1), "aria-valuenow": String(idx),
      "aria-valuetext": list[idx][1], "data-max": String(idx === list.length - 1) });
    const fill = el("div", { class: "pb-effort-fill" });
    const thumb = el("div", { class: "pb-effort-thumb" });
    track.append(fill);
    list.forEach((_, i) => {
      const dot = el("span", { class: "pb-effort-dot" });
      dot.style.left = stepPos(i / (list.length - 1));
      track.append(dot);
    });
    track.append(thumb);

    const syncDesc = (activeIdx) => {
      descItems.forEach((item, j) => {
        const on = j === activeIdx;
        item.classList.toggle("on", on);
        item.setAttribute("aria-hidden", String(!on));
        item.style.maxHeight = on ? (item.scrollHeight ? item.scrollHeight + "px" : "96px") : "0px";
      });
    };

    const paintAt = (frac, snappedIdx) => {
      const i = Math.max(0, Math.min(list.length - 1, snappedIdx));
      const f = Math.max(0, Math.min(1, frac));
      fill.style.width = fillPos(f);
      thumb.style.left = stepPos(f);
      valEl.textContent = list[i][1];
      syncDesc(i);
      track.setAttribute("aria-valuenow", String(i));
      track.setAttribute("aria-valuetext", list[i][1]);
      track.setAttribute("data-max", String(i === list.length - 1));
    };
    paintAt(idx / (list.length - 1), idx);

    const commit = async (nextIdx) => {
      const clamped = Math.max(0, Math.min(list.length - 1, nextIdx));
      idx = clamped;
      paintAt(idx / (list.length - 1), idx);
      const [modeId] = list[idx];
      if (app.state && app.state.mode === modeId) return;
      if (app.state) app.state.mode = modeId;
      syncEffortButton();
      try {
        await post("/api/settings", { mode: modeId });
      } catch (e) { note(e.message, "x", true, true); }
    };
    const fracFromClientX = (clientX) => {
      const r = track.getBoundingClientRect();
      return Math.max(0, Math.min(1, (clientX - r.left - 11) / Math.max(1, r.width - 22)));
    };
    let dragging = false;
    track.addEventListener("pointerdown", (ev) => {
      dragging = true;
      track.setPointerCapture(ev.pointerId);
      track.setAttribute("data-dragging", "true");
      const f = fracFromClientX(ev.clientX);
      paintAt(f, Math.round(f * (list.length - 1)));
    });
    track.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const f = fracFromClientX(ev.clientX);
      paintAt(f, Math.round(f * (list.length - 1)));
    });
    const finishDrag = (ev) => {
      if (!dragging) return;
      dragging = false;
      track.removeAttribute("data-dragging");
      const f = fracFromClientX(ev.clientX);
      commit(Math.round(f * (list.length - 1)));
    };
    track.addEventListener("pointerup", finishDrag);
    track.addEventListener("pointercancel", finishDrag);
    track.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") { ev.preventDefault(); commit(idx - 1); }
      else if (ev.key === "ArrowRight" || ev.key === "ArrowUp") { ev.preventDefault(); commit(idx + 1); }
      else if (ev.key === "Home") { ev.preventDefault(); commit(0); }
      else if (ev.key === "End") { ev.preventDefault(); commit(list.length - 1); }
      else if (ev.key === "Escape") { ev.preventDefault(); closeEffortMenu(true); }
    });

    menu.append(
      el("div", { class: "pb-effort-head" }, el("span", { class: "muted", text: "Build speed" }), valEl),
      el("div", { class: "pb-effort-ends" }, el("span", { text: "Faster" }), el("span", { text: "More thorough" })),
      track,
      descEl
    );
    requestAnimationFrame(() => syncDesc(idx));
  }

  function fmtTokensShort(n) {
    if (!n || n < 0) return "0";
    if (n >= 1024) {
      const k = n / 1024;
      return (k >= 10 ? Math.round(k) : k.toFixed(1)) + "K";
    }
    return String(Math.round(n));
  }

  const ctxCache = { key: null, used: 0, total: null };
  let ctxReqSeq = 0;

  function ctxKey(m) {
    return (app.chat ? app.chat.id : "new") + "|" + (m ? m.profile + "|" + m.model : "");
  }

  function estimateDraftTokens() {
    const input = $("input");
    const text = input ? input.value || "" : "";
    let tokens = text ? Math.ceil(utf8Bytes(text) / 3) : 0;
    if (app.mode !== "build") {
      tokens += pictures.length * IMAGE_TOKENS;
      let fileBytes = 0;
      let pdfImgs = 0;
      for (const f of attachedFiles) {
        if (f.kind === "csv" || f.kind === "pdf") {
          fileBytes += utf8Bytes(f.text || "");
          if (f.images && f.images.length) pdfImgs += f.images.length;
        } else if (f.kind === "xlsx" && Array.isArray(f.sheets)) {
          for (const sh of f.sheets) {
            for (const row of sh.rows || []) {
              for (const cell of row) fileBytes += utf8Bytes(cell) + 3;
            }
          }
        }
      }
      if (fileBytes > 0) tokens += Math.ceil(Math.min(MAX_ATTACH_CHARS, fileBytes) / 3);
      tokens += pdfImgs * IMAGE_TOKENS;
    }
    if (tokens > 0) tokens += 4;
    return tokens;
  }

  function paintContextMeter() {
    const meter = $("ctx-meter");
    if (!meter) return;
    const configured = app.state && app.state.configured;
    const m = currentModel();
    if (!configured || !m || m.error || app.view === "settings" || ctxCache.key !== ctxKey(m) || !ctxCache.total) {
      meter.hidden = true;
      return;
    }
    const used = (ctxCache.used || 0) + estimateDraftTokens();
    const pct = Math.min(100, Math.round((used / ctxCache.total) * 100));
    meter.hidden = false;
    meter.className = "ctx-meter" + (pct >= 90 ? " bad" : pct >= 75 ? " warn" : "");
    $("ctx-fill").style.width = Math.max(pct, used > 0 ? 4 : 0) + "%";
    $("ctx-text").textContent = fmtTokensShort(used) + " / " + fmtTokensShort(ctxCache.total) + " ctx";
    meter.title = "Estimated context used (" + used + " of " + ctxCache.total + " tokens, " + pct + "%). Click to compact this chat and free context.";
  }

  async function fetchContextMeter(force) {
    const meter = $("ctx-meter");
    if (!meter) return;
    const configured = app.state && app.state.configured;
    const m = currentModel();
    if (!configured || !m || m.error || app.view === "settings") { meter.hidden = true; return; }
    const key = ctxKey(m);
    if (!force && ctxCache.key === key && ctxCache.total) { paintContextMeter(); return; }
    const seq = ++ctxReqSeq;
    const q = "profile=" + encodeURIComponent(m.profile) + "&model=" + encodeURIComponent(m.model) + (app.chat ? "&chat=" + encodeURIComponent(app.chat.id) : "");
    try {
      const r = await get("/api/context?" + q);
      if (seq !== ctxReqSeq) return;
      if (!r || !r.total) { ctxCache.key = key; ctxCache.used = 0; ctxCache.total = null; meter.hidden = true; return; }
      ctxCache.key = key;
      ctxCache.used = r.used || 0;
      ctxCache.total = r.total;
      paintContextMeter();
    } catch (e) {
      if (seq === ctxReqSeq) { ctxCache.total = null; meter.hidden = true; }
    }
  }

  async function compactChat() {
    if (!app.chat || app.stream || app.compacting) return;
    closeMenu();
    const meter = $("ctx-meter");
    if (meter) meter.disabled = true;
    app.compacting = true;
    let compactLoader = null;
    const n = $("composer-note");
    if (!app.tokenExpired && n) {
      clear(n);
      n.className = "composer-note";
      compactLoader = latticeLoader({ label: "Compacting conversation…", size: "sm", timer: true });
      n.append(compactLoader.node);
    }
    try {
      app.chat = await post("/api/chats/" + app.chat.id + "/compact", {});
      app.compacting = false;
      if (compactLoader) compactLoader.setStatus("done", "Compacted");
      renderTranscript();
      syncTop();
      await fetchContextMeter(true);
      note("Compacted earlier messages to free context.", "spark", false, true);
      announce("Conversation compacted.");
    } catch (e) {
      app.compacting = false;
      if (compactLoader) compactLoader.setStatus("error", e.message);
      note(e.message, "x", true, true);
      announce(e.message);
    }
    if (meter) meter.disabled = false;
  }

  async function clearChat() {
    if (app.stream) return false;
    closeMenu();
    if (!app.chat) { note("Chat is already empty.", "check", false, true); return true; }
    const listed = app.state && (app.state.chats || []).find((x) => x.id === app.chat.id);
    if ((listed && RUNNING.includes(listed.runStatus)) || runningBuild()) {
      await confirmModal("Stop the build first", "\"" + app.chat.title + "\" has a build that is still going. Stop it in the chat, then clear the chat.", "OK", false);
      return false;
    }
    const ok = await confirmModal("Clear this chat?", "All messages and the summary in \"" + app.chat.title + "\" will be cleared. Builds keep their branches and reports. This cannot be undone.", "Clear chat", true);
    if (!ok) return false;
    try {
      app.chat = await post("/api/chats/" + app.chat.id + "/clear", {});
      renderTranscript();
      syncTop();
      await fetchContextMeter(true);
      await refreshChats();
      note("Cleared chat history and reset context.", "check", false, true);
      announce("Chat cleared.");
      return true;
    } catch (e) {
      note(e.message, "x", true, true);
      return false;
    }
  }

  function syncTop(fetchCtx) {
    const title = $("view-title");
    const sub = $("view-sub");
    const chatOpen = app.view === "chat" && app.chat;
    if (app.view === "settings") { title.textContent = "Settings"; sub.textContent = ""; }
    else if (chatOpen) {
      title.textContent = app.chat.title;
      const built = app.chat.messages.filter((m) => m.role === "build").pop();
      sub.textContent = app.mode === "build" ? "Build · " + ($("project-picker").value || "no project")
        : built ? "Build · " + (built.project || "project") : "Chat · changes no files";
    } else { title.textContent = "Welcome"; sub.textContent = ""; }
    $("chat-menu").hidden = !chatOpen;
    $("model-box").hidden = app.view === "settings" || !(app.state && app.state.models.length);
    $("open-settings").classList.toggle("on", app.view === "settings");
    if (fetchCtx === false) paintContextMeter();
    else fetchContextMeter(false);
    closeMenu();
  }

  function closeMenu(returnFocus) {
    const list = $("chat-menu-list");
    const wasOpen = !list.hidden;
    list.hidden = true;
    $("chat-menu").setAttribute("aria-expanded", "false");
    if (returnFocus && wasOpen) $("chat-menu").focus();
  }

  // ---------------------------------------------------------------- views

  // Phones: the sidebar slides in over the page and closes when something in it is chosen.
  function setSide(open) {
    $("app").classList.toggle("side-open", open);
    $("side-toggle").setAttribute("aria-expanded", String(open));
  }

  function showView(view, skipCtx) {
    if (app.view === "settings" && view !== "settings") discardPreview();
    setSide(false);
    app.view = view;
    $("settings").hidden = view !== "settings";
    $("transcript").hidden = view === "settings";
    $("composer-wrap").hidden = view === "settings";
    if (view === "settings") renderSettings();
    else if (view === "home") renderHome();
    syncTop(skipCtx ? false : undefined);
    renderChats();
    syncComposer();
  }

  async function openChat(id) {
    saveDraft();
    app.chat = await get("/api/chats/" + encodeURIComponent(id));
    app.view = "chat";
    renderPicker();
    showView("chat", true);
    renderTranscript();
    $("input").value = loadDraft();
    autosize();
    syncComposer();
    fetchContextMeter(true);
  }

  // Home: prompt-first start page once a model is connected, or guided quick-connect when not yet configured.
  async function renderHome() {
    app.chat = null;
    const t = $("transcript");
    clear(t);
    const configured = app.state && app.state.configured;
    const hasProject = app.projects.length > 0;
    const model = currentModel();
    if (configured) {
      const chips = el("div", { class: "starter-chips" });
      const demo = el("button", { class: "starter-chip", type: "button" }, icon("play", "sm"), document.createTextNode("Try 20s demo"));
      demo.addEventListener("click", () => runDemo(demo));
      const newProj = el("button", { class: "starter-chip", type: "button" }, icon("spark", "sm"), document.createTextNode("New project"));
      newProj.addEventListener("click", () => addProjectModal("create"));
      const linkProj = el("button", { class: "starter-chip", type: "button" }, icon("folder", "sm"), document.createTextNode("Link a folder"));
      linkProj.addEventListener("click", () => addProjectModal("link"));
      chips.append(demo);
      if (!app.remote) chips.append(newProj, linkProj);
      const pill = el("div", { class: "probe-pill" });
      if (app.probed && app.probed.status === "probing") {
        pill.append(latticeLoader({ label: "Checking " + app.probed.model + " in the background…", size: "sm" }).node);
      } else if (app.probed && app.probed.status === "error") {
        pill.append(el("span", { class: "dot bad" }), el("span", { text: "Check failed: " + (app.probed.error || "unreachable") }));
      } else {
        pill.append(el("span", { class: "dot " + (model && model.error ? "bad" : "ok") }),
          el("span", { text: (model ? model.label : "Model ready") + (hasProject ? " · " + app.projects.length + " project" + (app.projects.length === 1 ? "" : "s") : "") }));
      }
      t.append(el("div", { class: "prompt-home" },
        pill,
        el("h2", { text: "What shall we build?" }),
        el("p", { class: "lead", text: "Type below to chat right away, or switch to Build and pick a project. Every change is checked on its own branch." }),
        chips));
      if (!$("input").disabled) $("input").focus();
      return;
    }
    const found = el("div", { class: "found" }, latticeLoader({ label: "Looking on this computer…", size: "sm" }).node);
    const step = (n, state, title, desc, extra, action) => el("div", { class: "card wstep " + state },
      el("span", { class: "num", text: state === "done" ? "✓" : String(n) }),
      el("div", {}, el("div", { class: "h", text: title }), el("div", { class: "d", text: desc }), extra), action || el("span"));
    const connect = button("Connect", { class: "btn primary" }, "right");
    connect.addEventListener("click", () => openSettings("models"));
    const add = button("Add project", { class: "btn", disabled: true }, "plus");
    add.addEventListener("click", () => addProjectModal("link"));
    const start = button("New chat", { class: "btn", disabled: true }, "chat");
    start.addEventListener("click", newChat);
    const demo = button("Try the demo", {}, "play");
    demo.addEventListener("click", () => runDemo(demo));
    const step1Action = el("div", { class: "row" }, connect);
    t.append(el("div", { class: "welcome" },
      el("div", {}, el("h2", { text: "Let's build something with your local model" }),
        el("p", { class: "lead", text: "The harness plans your feature as small tasks, has your model write each one, and keeps only changes that pass your project's own checks." })),
      el("div", { class: "steps" },
        step(1, "cur", "Connect a model", "Found on this computer:", found, step1Action),
        step(2, "later", "Add a project", "Link a folder on this computer, clone one, or start a new project.", null, add),
        step(3, "later", "Describe what to build", "Chat to plan it first, or switch to Build, pick the project and send the request.", null, start)),
      el("div", { class: "card demo-card" }, el("div", { class: "b-icon" }, icon("play")),
        el("div", { class: "grow" }, el("div", { class: "h", text: "Watch a 20-second demo build" }),
          el("div", { class: "muted", text: "A scripted model plans two tasks on a sample project, fails a check, fixes it and gets reviewed. Nothing is installed and your projects are not touched." })),
        demo)));
    try {
      const providers = await get("/api/providers");
      clear(found);
      for (const p of providers) found.append(el("span", { class: "badge " + providerState(p).cls, text: p.label + " · " + providerState(p).text.toLowerCase() }));
      const ready = providers.find((p) => p.up && p.models && p.models.length);
      const stoppedLms = !ready && providers.find((p) => p.kind === "lmstudio" && p.cli && !p.up);
      if (ready) {
        const quick = button("Use " + ready.models[0], { class: "btn primary" }, "check");
        quick.addEventListener("click", async () => {
          quick.disabled = true;
          try {
            const r = await post("/api/providers/use", { kind: ready.kind, model: ready.models[0], async: true });
            app.probed = r;
            if (r.status === "probing") pollProbe();
            await loadState();
            await loadProjects();
            renderHome();
          } catch (e) { clear(found); found.append(el("span", { class: "error-text", text: e.message })); quick.disabled = false; }
        });
        connect.className = "btn ghost";
        connect.lastChild.textContent = "All models";
        step1Action.prepend(quick);
      } else if (stoppedLms) {
        const boot = button("Start LM Studio & load", { class: "btn primary" }, "play");
        boot.addEventListener("click", () => startAndLoadLms(stoppedLms, found, boot));
        connect.className = "btn ghost";
        connect.lastChild.textContent = "All models";
        step1Action.prepend(boot);
      } else {
        const check8080 = button("Check localhost:8080", { class: "btn" }, "link");
        check8080.addEventListener("click", async () => {
          check8080.disabled = true;
          clear(found);
          const ll = latticeLoader({ label: "Checking http://127.0.0.1:8080/v1…", size: "sm" });
          found.append(ll.node);
          try {
            const p = await post("/api/providers/custom", { baseUrl: "http://127.0.0.1:8080/v1" });
            if (p.up && p.models.length) {
              const r = await post("/api/providers/use", { kind: "custom", baseUrl: "http://127.0.0.1:8080/v1", model: p.models[0], async: true });
              app.probed = r;
              if (r.status === "probing") pollProbe();
              await loadState();
              await loadProjects();
              renderHome();
              return;
            }
            ll.setStatus("error", p.error || "No models found on port 8080");
          } catch (e) { ll.setStatus("error", e.message); }
          check8080.disabled = false;
        });
        step1Action.prepend(check8080);
      }
    } catch (e) { clear(found); found.textContent = e.message; }
  }

  // One-click start LM Studio server, list downloaded models, load the first chat model, and connect.
  async function startAndLoadLms(p, statusBox, btn) {
    btn.disabled = true;
    clear(statusBox);
    const ll = latticeLoader({ label: "Starting LM Studio's server…", size: "sm", timer: true });
    statusBox.append(ll.node);
    try {
      const s = await post("/api/providers/action", { kind: "lmstudio", action: "server_start" });
      if (!s.ok) throw new Error(s.output || "Could not start LM Studio's server");
      ll.setLabel("Checking downloaded models…");
      const ls = await post("/api/providers/action", { kind: "lmstudio", action: "ls" });
      const models = ls.models || [];
      if (!models.length) {
        ll.setStatus("done", "Server started — download a model in LM Studio's Discover tab.");
        openSettings("models");
        return;
      }
      ll.setLabel("Unloading previous models…");
      await post("/api/providers/action", { kind: "lmstudio", action: "unload_all" }).catch(() => {});
      ll.setLabel("Loading " + models[0] + "…");
      const ld = await post("/api/providers/action", { kind: "lmstudio", action: "load", model: models[0] });
      if (!ld.ok) throw new Error(ld.output || "Could not load " + models[0]);
      const r = await post("/api/providers/use", { kind: "lmstudio", model: models[0], async: true });
      app.probed = r;
      if (r.status === "probing") pollProbe();
      ll.setStatus("done", "Connected " + models[0]);
      await loadState();
      await loadProjects();
      if (app.view === "settings") renderSettings();
      else renderHome();
    } catch (e) {
      ll.setStatus("error", e.message);
      btn.disabled = false;
    }
  }

  function renderTranscript() {
    const t = $("transcript");
    clear(t);
    const col = el("div", { class: "col" });
    t.append(col);
    if (!app.chat.messages.length) col.append(emptyChat());
    let request = "";
    for (const m of app.chat.messages) {
      if (m.role === "user") request = m.content;
      col.append(messageNode(m, m.role === "build" ? request : undefined));
    }
    // At the very end of the conversation, so it shows only when scrolled to the bottom and never covers anything.
    if (app.chat.messages.length) col.append(el("div", { class: "disclaimer", text: "Local AI makes mistakes, so check its output. VB Harness is experimental and comes with no warranty; you use it at your own risk." }));
    t.scrollTop = t.scrollHeight;
    syncComposer();
  }

  function emptyChat() {
    const card = (name, title, text) => el("div", { class: "card mode-card" }, el("div", { class: "h" }, icon(name, "sm"), document.createTextNode(title)), el("div", { class: "d", text }));
    return el("div", { class: "empty" }, el("h2", { text: "What are we making?" }),
      el("div", { class: "muted", text: "Type below. Choose Chat or Build under the text box." }),
      el("div", { class: "modes" },
        card("chat", "Chat", "Plan with the model: goals, approaches, trade-offs, small steps. It never changes files."),
        card("build", "Build", "Describe a feature and pick a project. The harness plans it, builds it task by task on a new branch, and checks every change.")));
  }

  function messageNode(m, req) {
    if (m.role === "user" && ((m.images && m.images.length) || (m.files && m.files.length))) {
      return el("div", { class: "msg user" },
        m.files && m.files.length ? fileRow(m.files) : null,
        m.images && m.images.length ? pictureRow(m.images) : null,
        m.content ? el("div", { text: m.content }) : null);
    }
    if (m.role === "user") return el("div", { class: "msg user", text: m.content });
    if (m.role === "note") return el("div", { class: "msg note", text: m.content });
    if (m.role === "build") return buildCard(m.runId, m.project, req !== undefined ? req : m.request).node;
    const node = el("div", { class: "msg assistant" });
    node.append(el("div", { class: "who" }, el("span", { class: "avatar", text: "AI" }), el("span", { text: m.model || "model" })));
    if (m.thinking) node.append(thinkingBlock(m.thinking, m.thinkingMs).node);
    if (m.retried) node.append(el("div", { class: "meta", text: "Ran out of room while thinking; answered with thinking off." }));
    if (m.read && m.read.length) {
      const looked = readBlock();
      for (const step of m.read) looked.add(step);
      node.append(looked.node);
    }
    node.append(markdown(m.content));
    if (m.finish && m.finish !== "stop") node.append(el("div", { class: "meta", text: "ended: " + m.finish }));
    if (m.content) node.append(suggestRow(m.content));
    return node;
  }

  // "12s", "1m 05s"
  function seconds(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
  }

  // The model's thinking, folded away above its reply: "Thought for 12s", open it to read the whole thought process.
  // While it streams (live) the header reads "Thinking… 4s" with the latest line of thought under it, and the open
  // panel follows the text as it arrives unless the reader has scrolled up in it.
  function thinkingBlock(text, ms, live) {
    const ll = live ? latticeLoader({ label: "Thinking", size: "sm", timer: true }) : null;
    const label = el("span", { class: "th-label" });
    const preview = el("span", { class: "th-preview" });
    const initial = (text || "").replace(/^\s+/, "");
    const body = el("div", { class: "th-body", text: initial });
    const head = el("span", { class: "th-head" }, ll ? ll.node : el("span", { class: "th-dot" }), ll ? null : label, icon("down", "sm"));
    const node = el("details", { class: "thinking" + (live ? " live" : "") },
      el("summary", {}, head, preview), body);
    const started = Date.now();
    let hasText = initial.length > 0;
    let lastLine = "";
    let lineBuf = "";
    if (hasText) {
      const parts = initial.split("\n");
      for (let i = parts.length - 1; i >= 0; i--) {
        const trimmed = parts[i].trim();
        if (trimmed) { lastLine = trimmed; break; }
      }
      lineBuf = parts[parts.length - 1];
    }
    const done = (took) => {
      node.classList.remove("live");
      preview.textContent = "";
      const txt = took ? "Thought for " + seconds(took) : "Thoughts";
      if (ll) ll.setStatus("done", txt, took);
      else label.textContent = txt;
    };
    if (!live) done(ms);
    return {
      node,
      add(piece) {
        if (!piece) return;
        const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
        const chunk = hasText ? piece : piece.replace(/^\s+/, "");
        if (chunk) {
          hasText = true;
          body.append(document.createTextNode(chunk));
          const combined = lineBuf + chunk;
          const nl = combined.lastIndexOf("\n");
          if (nl >= 0) {
            const before = combined.slice(0, nl).split("\n");
            for (let i = before.length - 1; i >= 0; i--) {
              const trimmed = before[i].trim();
              if (trimmed) { lastLine = trimmed; break; }
            }
            lineBuf = combined.slice(nl + 1);
          } else {
            lineBuf = combined;
          }
          const cur = lineBuf.trim();
          preview.textContent = cur || lastLine;
        }
        if (follow) body.scrollTop = body.scrollHeight;
      },
      finish(took) { if (node.classList.contains("live")) done(took || (Date.now() - started)); },
      stopTimer() { if (ll) ll.stop(); },
    };
  }

  // "Use as build request": copies the reply into the text box in Build mode. It only fills the box; the user still
  // edits it, picks a project and sends (a model's words never start anything).
  function suggestRow(text) {
    const b = button("Use as build request", { class: "btn soft sm" }, "build");
    b.addEventListener("click", () => useAsRequest(text));
    return el("div", { class: "suggest" }, el("span", { class: "grow", text: "Ready to build it? This reply can become a Build request: you edit it before anything starts." }), b);
  }

  function useAsRequest(text) {
    setMode("build");
    $("input").value = text;
    saveDraft();
    autosize();
    $("input").focus();
    note("Edit the request, check the project, then Start build.", "build");
  }

  // ---------------------------------------------------------------- composer

  function note(text, iconName, bad, isTransient) {
    if (app.tokenExpired) return;
    if (app.compacting && !isTransient) return;
    if (app.transientNoteTimer) { clearTimeout(app.transientNoteTimer); app.transientNoteTimer = null; }
    if (isTransient) {
      app.transientNoteUntil = Date.now() + 5000;
      app.transientNoteTimer = setTimeout(() => {
        app.transientNoteTimer = null;
        app.transientNoteUntil = 0;
        if (!app.tokenExpired && !app.compacting) syncComposer();
      }, 5200);
    } else {
      app.transientNoteUntil = 0;
    }
    const n = $("composer-note");
    clear(n);
    n.className = "composer-note" + (bad ? " bad" : "");
    if (iconName) n.append(icon(iconName, "sm"));
    n.append(document.createTextNode(text));
  }

  function defaultComposerNote() {
    if (app.tokenExpired || app.compacting || Date.now() < app.transientNoteUntil) return;
    const configured = app.state && app.state.configured;
    const build = app.mode === "build";
    const p = project();
    if (!configured) note("Connect a model in Settings to start. The demo needs none.", "server");
    else if (build && !app.projects.length) note("Add a project to build in: + Add project.", "folder");
    else if (build && p && (p.error || !p.clean)) note("Fix " + p.name + " first (see above), or pick another project.", "folder");
    else if (build) note("Works on a new branch in a separate copy" + (p && p.stack ? " (" + p.stack + (p.version ? " " + p.version : "") + ")" : "") + ". Your checkout is never touched.", "branch");
    else if (reads()) note("Chat can read the files git tracks in " + reads() + " and sends what it reads to your model. It changes nothing.", "folder");
    else note("Chat plans with you and never changes files. Switch to Build when you're ready.", "chat");
  }

  function project() {
    return app.projects.find((p) => p.name === $("project-picker").value) || null;
  }

  // Placeholder, send button, project state and the line under the box, from the mode and what is going on.
  function syncComposer() {
    const configured = app.state && app.state.configured;
    const build = app.mode === "build";
    const input = $("input");
    input.disabled = !configured;
    input.placeholder = !configured ? "Set up a model first, or try the demo"
      : build ? "Describe the feature to build…" : "Ask anything: plan a feature, compare approaches…";
    const tray = $("project-tray");
    if (tray) {
      tray.classList.toggle("open", build);
      tray.setAttribute("aria-hidden", String(!build));
      tray.style.maxHeight = build ? (tray.scrollHeight + 18) + "px" : "0px";
    } else {
      $("project-box").hidden = !build;
    }
    const send = $("send");
    const streaming = !build && !!app.streamId;
    const hasDraft = input.value.trim().length > 0 || (!build && (pictures.length > 0 || attachedFiles.length > 0));
    const p = project();
    const state = $("project-state");
    state.className = "pstate";
    state.textContent = "";
    if (p && p.error) { state.className = "pstate bad"; state.textContent = "✕ problem"; }
    else if (p && !p.clean) { state.className = "pstate bad"; state.textContent = "✕ uncommitted changes"; }
    else if (p) { state.className = "pstate ok"; state.textContent = "✓ " + (p.branch || "") + " · clean"; }
    const busy = !!runningBuild();
    $("composer").classList.toggle("is-working", !!app.streamId || busy);
    const canSend = configured && !app.stream && hasDraft && (!build || (!busy && !!p && !p.error && p.clean));
    if (build) {
      clear(send);
      send.append(icon("play", "sm"), document.createTextNode("Start build"));
      send.className = "send label";
      send.setAttribute("aria-label", "Start build");
      send.removeAttribute("data-busy");
      send.setAttribute("data-armed", String(canSend));
      send.setAttribute("aria-disabled", String(!canSend));
      send.disabled = !configured || !!app.stream || busy || !p || !!p.error || !p.clean;
    } else {
      if (send.firstChild !== sendGlyph.node || send.childNodes.length !== 1) {
        clear(send);
        send.append(sendGlyph.node);
      }
      send.className = "send";
      send.setAttribute("aria-label", streaming ? "Stop" : "Send");
      send.setAttribute("data-busy", String(streaming));
      send.setAttribute("data-armed", String(canSend && !streaming));
      send.setAttribute("aria-disabled", String(!streaming && !canSend));
      send.disabled = !streaming && (!configured || !!app.stream);
      sendGlyph.setBusy(streaming);
    }
    const hint = $("send-hint");
    if (hint) hint.textContent = streaming ? "" : canSend ? (enterToSend() ? "Enter" : MOD_KEY + "+Enter") : "";
    // One build per chat at a time: Build and Add project rest while this chat's build runs, and say why on hover.
    const why = busy ? "A build is running in this chat. Wait for it to finish or stop it, then start the next one." : "";
    for (const b of document.querySelectorAll('.seg button[data-mode="build"]')) {
      b.disabled = busy && !build;
      b.title = busy && !build ? why : "";
    }
    $("project-add").disabled = busy;
    $("project-add").title = why;
    $("project-preview").hidden = app.remote || !p || !p.preview;
    $("project-add").hidden = app.remote;
    syncStop();
    syncPictures();
    syncReads();
    syncEffortButton();
    syncProjectNotice(build && configured && app.view !== "settings" && p && (p.error || !p.clean) ? p : null);
    defaultComposerNote();
    if (app.view === "chat" && app.chat) syncTop(false);
    else paintContextMeter();
  }

  // The picked project's problem, as a card in the chat just above the text box: what is wrong and its one-click
  // fixes. A fix shows its exact command, asks before it runs, and shows its output in the same card.
  function syncProjectNotice(p) {
    const box = $("project-notice");
    if (app.fixing && p && app.fixing === p.name) return;
    app.fixing = null;
    const key = p ? p.name + "|" + (p.error || "") + "|" + p.clean : "";
    if (key === box.dataset.key) return;
    box.dataset.key = key;
    clear(box);
    box.hidden = !p;
    if (!p) return;
    const text = p.error ? (p.display || p.name) + ": " + p.error : p.name + " has uncommitted changes. Commit or stash them, then build.";
    const acts = el("div", { class: "row fail-actions" });
    for (const fx of app.remote || !p.error ? [] : (p.fixes || [])) {
      const b = button(fx.label, { class: "btn sm primary", title: fx.command }, "check");
      b.addEventListener("click", () => fixInCard(box, p, fx, b));
      acts.append(b);
    }
    box.append(el("div", { class: "notice-card" }, el("div", { class: "next bad fail" }, icon("x", "sm"),
      el("div", { class: "grow fail-text", text }), acts.childElementCount ? acts : null)));
  }

  // The command block a fix shows before it runs.
  function fixCommand(plan) {
    if (plan.note) return el("div", { class: "cmd" }, el("div", { class: "help", text: plan.note }), el("div", { class: "mono", text: plan.command }));
    return el("div", { class: "cmd" }, el("div", { class: "help", text: "In " + plan.target + " this runs:" }), el("div", { class: "mono", text: plan.command }),
      el("div", { class: "help", text: (/ (install|ci|add)\b/.test(plan.command) ? "It may download packages (install scripts stay off). " : "") + "Nothing runs until you choose Run it." }));
  }

  // A project fix inside its notice card: the command, Run it or Cancel, then the outcome and the output.
  async function fixInCard(box, p, fx, trigger) {
    const path = "/api/projects/fix";
    const body = { name: p.name, fix: fx.id };
    const card = box.querySelector(".notice-card");
    const msg = el("div", { class: "validate" });
    const out = el("pre", { class: "fix-output" });
    const foot = el("div", { class: "row" });
    const step = el("div", { class: "notice-step" }, el("div", { class: "name", text: fx.label }), msg, out, foot);
    // Not "": that is the key of a project with no problem, and the card would stay.
    const finish = () => { app.fixing = null; box.dataset.key = "fixed"; loadProjects(); };
    trigger.disabled = true;
    let r;
    try { r = await postConfirmable(path, body); } catch (e) { r = { error: e.message }; }
    trigger.disabled = false;
    if (!r.error && !r.confirm) { finish(); return; }
    app.fixing = p.name;
    for (const b of card.querySelectorAll(".fail-actions button")) b.disabled = true;
    card.append(step);
    if (r.error) {
      msg.className = "validate bad";
      msg.textContent = r.error;
      foot.append(button("Close", { class: "btn sm", onclick: finish }));
      return;
    }
    step.insertBefore(fixCommand(r.confirm), msg);
    const go = button(r.confirm.note ? "Add these checks" : "Run it", { class: "btn sm primary" }, r.confirm.note ? "check" : "play");
    const cancel = button("Cancel", { class: "btn sm", onclick: finish });
    foot.append(go, cancel);
    step.scrollIntoView({ block: "nearest" });
    go.addEventListener("click", async () => {
      go.disabled = true;
      cancel.disabled = true;
      msg.className = "validate";
      msg.textContent = "Running… this can take a few minutes.";
      try {
        const res = await post(path, Object.assign({}, body, { confirm: true }));
        out.textContent = res.output || "";
        msg.className = "validate " + (res.ok ? "ok" : "bad");
        msg.textContent = res.ok ? "✓ Done." : "✕ It did not finish: the end of its output is below.";
        clear(foot);
        foot.append(button(res.ok ? "Done" : "Close", { class: "btn sm primary", onclick: finish }));
      } catch (e) { msg.className = "validate bad"; msg.textContent = e.message; go.disabled = false; cancel.disabled = false; }
    });
  }

  function autosize() {
    const t = $("input");
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight + 2, window.innerHeight * 0.4) + "px";
  }

  function setMode(mode) {
    app.mode = mode;
    for (const b of document.querySelectorAll(".seg button")) {
      const on = b.dataset.mode === mode;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", String(on));
    }
    if (mode === "build") loadProjects();
    syncComposer();
  }

  // ---------------------------------------------------------------- sending

  async function ensureChat() {
    if (app.chat) return app.chat;
    const chosen = currentModel();
    app.chat = await post("/api/chats", { model: chosen ? { profile: chosen.profile, model: chosen.model } : null });
    app.view = "chat";
    await refreshChats();
    showView("chat");
    renderTranscript();
    return app.chat;
  }

  async function newChat() {
    saveDraft();
    app.chat = null;
    await ensureChat();
    $("input").value = loadDraft();
    autosize();
    $("input").focus();
  }

  // Pictures for a chat message, offered only when the model was measured to see them. Each is drawn smaller and saved
  // as JPEG here, so a message stays well inside the request limit and nothing else about the file (its name, where
  // it was taken) is sent.
  const PICTURES = 3;
  const PICTURE_SIDE = 1280;
  const PICTURE_CHARS = 290000;
  const MAX_ATTACH_FILES = 3;
  const abilities = new Map();
  let pictures = [];
  let attachedFiles = [];

  // What the chosen model was measured to do, for Chat: {images, tools}.
  function able() {
    const m = currentModel();
    if (!m || m.error || app.mode === "build" || !(app.state && app.state.configured)) return {};
    const key = m.profile + "|" + m.model;
    if (!abilities.has(key)) {
      abilities.set(key, {});
      get("/api/abilities?profile=" + encodeURIComponent(m.profile) + "&model=" + encodeURIComponent(m.model))
        .then((a) => { abilities.set(key, a); syncPictures(); syncReads(); }).catch(() => abilities.delete(key));
    }
    return abilities.get(key);
  }

  function canSee() { return able().images === true; }

  // Chat reads a project only when one is picked here; it starts at none in every chat and after every reload.
  function syncReads() {
    const box = $("reads-box");
    const pick = $("reads-picker");
    const names = app.projects.filter((p) => p.git && p.branch).map((p) => p.name);
    // Another chat starts at none; a new chat that just got its id is the same chat.
    const chat = app.chat ? app.chat.id : "";
    if (pick.dataset.chat && pick.dataset.chat !== chat) pick.value = "";
    pick.dataset.chat = chat;
    box.hidden = app.remote || app.mode === "build" || able().tools !== true || !names.length;
    const key = names.join("|");
    if (pick.dataset.key !== key) {
      const was = pick.value;
      pick.dataset.key = key;
      clear(pick);
      pick.append(el("option", { value: "", text: "Reads no project" }));
      for (const n of names) pick.append(el("option", { value: n, text: "Reads " + n }));
      pick.value = names.includes(was) ? was : "";
    }
  }

  function reads() { return $("reads-box").hidden ? null : $("reads-picker").value || null; }

  // What a reply looked at, one line that opens to the list.
  function readBlock() {
    const label = el("summary");
    const list = el("ul");
    const node = el("details", { class: "read-block" }, label, list);
    let n = 0;
    const verbs = { read_file: "Read", list_dir: "Listed", search: "Searched for", find_symbol: "Looked for" };
    return { node, add(step) {
      n += 1;
      label.textContent = "Looked at the project: " + n + (n === 1 ? " lookup" : " lookups");
      list.append(el("li", { text: (verbs[step.tool] || step.tool) + " " + (step.target || "") + (step.ok ? "" : " (nothing found)") }));
    } };
  }

  function syncPictures() {
    const configured = app.state && app.state.configured;
    const sees = canSee();
    const btn = $("picture-add");
    const unavailable = !sees || pictures.length >= PICTURES;
    btn.hidden = !configured || app.mode === "build";
    btn.disabled = false;
    btn.setAttribute("aria-disabled", String(unavailable));
    btn.classList.toggle("is-unavailable", unavailable);
    btn.removeAttribute("title");
    btn.setAttribute("data-tip", sees
      ? (pictures.length >= PICTURES ? "Up to " + PICTURES + " pictures per message" : "Attach a picture (or paste one)")
      : "Vision unavailable — this model only reads text. Switch to a vision-capable model to attach pictures.");
    const box = $("pictures");
    box.hidden = !pictures.length || app.mode === "build";
    const wantKeys = pictures.map((url) => url.length + ":" + url.slice(-32));
    const showWarn = pictures.length > 0 && !sees && app.mode !== "build";
    const curNodes = [...box.querySelectorAll(".picture")];
    const curKeys = curNodes.map((n) => n.dataset.key);
    const hasWarn = !!box.querySelector(".help");
    const same = curKeys.length === wantKeys.length && curKeys.every((k, i) => k === wantKeys[i]) && hasWarn === showWarn;
    if (!same) {
      const existing = new Map();
      for (const node of curNodes) {
        if (!existing.has(node.dataset.key)) existing.set(node.dataset.key, []);
        existing.get(node.dataset.key).push(node);
      }
      const nextNodes = pictures.map((url, i) => {
        const key = wantKeys[i];
        const bucket = existing.get(key);
        if (bucket && bucket.length) {
          const reused = bucket.shift();
          const img = reused.querySelector("img");
          const x = reused.querySelector(".picture-x");
          if (img) img.alt = "Picture " + (i + 1) + " to send";
          if (x) x.setAttribute("aria-label", "Remove picture " + (i + 1));
          return reused;
        }
        const x = button("", { class: "picture-x", "aria-label": "Remove picture " + (i + 1), title: "Remove" }, "x");
        const wrap = el("div", { class: "picture", "data-key": key }, el("img", { src: url, alt: "Picture " + (i + 1) + " to send" }), x);
        x.addEventListener("click", () => {
          const idx = [...box.querySelectorAll(".picture")].indexOf(wrap);
          if (idx >= 0) { pictures.splice(idx, 1); syncPictures(); syncComposer(); }
        });
        return wrap;
      });
      for (const stale of box.querySelectorAll(".picture, .help")) stale.remove();
      for (const node of nextNodes) box.append(node);
      if (showWarn) box.append(el("div", { class: "help", text: "This model cannot see pictures. Choose another model, or remove them." }));
    }
    syncFiles();
  }

  function syncFiles() {
    const configured = app.state && app.state.configured;
    const sees = canSee();
    const btn = $("file-add");
    if (!btn) return;
    btn.hidden = !configured || app.mode === "build";
    btn.disabled = attachedFiles.length >= MAX_ATTACH_FILES;
    btn.setAttribute("data-tip", sees
      ? "Attach .csv, .xlsx, or .pdf (read-only parsed by tool)"
      : "Attach .csv or .xlsx (read-only parsed). PDFs require a vision-capable model.");
    const docInput = $("doc-file");
    if (docInput) {
      docInput.accept = sees
        ? ".csv,.xlsx,.pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/pdf"
        : ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    const box = $("attached-files");
    if (!box) return;
    clear(box);
    box.hidden = !attachedFiles.length || app.mode === "build";
    attachedFiles.forEach((f, i) => {
      const x = button("", { class: "fx", "aria-label": "Remove " + f.name, title: "Remove" }, "x");
      x.addEventListener("click", () => { attachedFiles.splice(i, 1); syncFiles(); syncComposer(); });
      box.append(el("div", { class: "file-chip", title: "Read-only parsed attachment — source file cannot be modified" },
        el("span", { class: "fkind", text: f.kind }),
        el("span", { class: "fname", text: f.name }),
        f.meta ? el("span", { class: "fmeta", text: f.meta }) : null,
        x));
    });
    if (attachedFiles.some((f) => f.kind === "pdf") && !sees && app.mode !== "build") {
      box.append(el("div", { class: "help", text: "PDF attachments need a vision-capable model. Switch models or remove the PDF." }));
    }
  }

  function fileRow(files) {
    return el("div", { class: "attached-files" }, ...files.map((f) =>
      el("div", { class: "file-chip", title: "Read-only parsed attachment" },
        el("span", { class: "fkind", text: f.kind || "file" }),
        el("span", { class: "fname", text: f.name || "attachment" }),
        f.meta ? el("span", { class: "fmeta", text: f.meta }) : null)));
  }

  async function inflateBytes(bytes, format) {
    if (typeof DecompressionStream === "undefined") throw new Error("This browser does not support DecompressionStream.");
    const ds = new DecompressionStream(format);
    const w = ds.writable.getWriter();
    w.write(bytes);
    w.close();
    const chunks = [];
    const r = ds.readable.getReader();
    let total = 0;
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > 8 * 1024 * 1024) throw new Error("Decompressed stream exceeds 8 MB safety cap.");
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }

  function decodeXml(s) {
    return String(s || "").replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
      if (ent === "amp") return "&";
      if (ent === "lt") return "<";
      if (ent === "gt") return ">";
      if (ent === "quot") return '"';
      if (ent === "apos") return "'";
      const code = ent.startsWith("#x") || ent.startsWith("#X") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
  }

  function xmlAttr(attrs, name) {
    const re = new RegExp("(?:^|\\s)(?:[\\w-]+:)?" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
    const m = String(attrs || "").match(re);
    return m ? decodeXml(m[1] !== undefined ? m[1] : m[2]) : "";
  }

  function collectXmlText(fragment) {
    const clean = String(fragment || "").replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
    const parts = [];
    for (const m of clean.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) parts.push(decodeXml(m[1]));
    return parts.join("");
  }

  function resolveZipPath(baseDir, target) {
    const raw = String(target || "").replace(/\\/g, "/");
    const joined = raw.startsWith("/") ? raw.slice(1) : (baseDir ? baseDir + "/" + raw : raw);
    const out = [];
    for (const seg of joined.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (out.length) out.pop(); }
      else out.push(seg);
    }
    return out.join("/");
  }

  function countCsvRows(text) {
    const src = String(text || "").replace(/^\uFEFF/, "");
    let rows = 0;
    let inQuotes = false;
    let hasContent = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < src.length && src[i + 1] === '"') i += 1;
          else inQuotes = false;
        } else if (ch.trim()) {
          hasContent = true;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && i + 1 < src.length && src[i + 1] === "\n") i += 1;
        if (hasContent) rows += 1;
        hasContent = false;
      } else if (ch !== "," && ch.trim()) {
        hasContent = true;
      }
    }
    if (hasContent) rows += 1;
    return rows;
  }

  function colToIndex(ref) {
    const letters = (ref || "").replace(/[^A-Z]/gi, "").toUpperCase();
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return Math.max(0, n - 1);
  }

  // Deterministic zero-dependency .xlsx (OOXML ZIP) parser. Never hands raw XML/binary to the model.
  async function parseXlsx(buf, name) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("Not a valid .xlsx (ZIP) archive.");
    const cdCount = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder("utf-8");
    const entries = new Map();
    let pos = cdOffset;
    for (let k = 0; k < cdCount && pos + 46 <= u8.length; k++) {
      if (dv.getUint32(pos, true) !== 0x02014b50) break;
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const localOff = dv.getUint32(pos + 42, true);
      const nextPos = pos + 46 + nameLen + extraLen + commentLen;
      if (pos + 46 + nameLen > u8.length || nextPos > u8.length) throw new Error("Corrupt .xlsx central directory.");
      const entryName = dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
      entries.set(entryName, { method, compSize, localOff });
      pos = nextPos;
    }
    const readEntry = async (path) => {
      const e = entries.get(path);
      if (!e) return null;
      if (e.localOff + 30 > u8.length || dv.getUint32(e.localOff, true) !== 0x04034b50) {
        throw new Error("Corrupt .xlsx entry header for " + path + ".");
      }
      const fnLen = dv.getUint16(e.localOff + 26, true);
      const exLen = dv.getUint16(e.localOff + 28, true);
      const start = e.localOff + 30 + fnLen + exLen;
      if (start < e.localOff || start + e.compSize > u8.length) {
        throw new Error("Corrupt .xlsx entry bounds for " + path + ".");
      }
      const raw = u8.subarray(start, start + e.compSize);
      if (e.method === 0) return dec.decode(raw);
      if (e.method === 8) return dec.decode(await inflateBytes(raw, "deflate-raw"));
      throw new Error("Unsupported ZIP compression in .xlsx.");
    };
    const shared = [];
    const ssXml = await readEntry("xl/sharedStrings.xml");
    if (ssXml) {
      for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(collectXmlText(m[1]));
    }
    const rels = new Map();
    const relXml = await readEntry("xl/_rels/workbook.xml.rels");
    if (relXml) {
      for (const m of relXml.matchAll(/<Relationship\b([^>]*?)\/?\s*>/g)) {
        const id = xmlAttr(m[1], "Id");
        const target = xmlAttr(m[1], "Target");
        if (id && target) rels.set(id, resolveZipPath("xl", target));
      }
    }
    const sheetDefs = [];
    const wbXml = await readEntry("xl/workbook.xml");
    if (wbXml) {
      for (const m of wbXml.matchAll(/<sheet\b([^>]*?)\/?\s*>/g)) {
        const sname = xmlAttr(m[1], "name") || "Sheet";
        const rid = xmlAttr(m[1], "id");
        const path = (rid && rels.get(rid)) || "xl/worksheets/sheet" + (sheetDefs.length + 1) + ".xml";
        sheetDefs.push({ name: sname, path });
      }
    }
    if (!sheetDefs.length) {
      for (const k of entries.keys()) {
        if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) sheetDefs.push({ name: k.split("/").pop().replace(/\.xml$/i, ""), path: k });
      }
    }
    const sheets = [];
    let totalRows = 0;
    for (const def of sheetDefs.slice(0, 10)) {
      const xml = await readEntry(def.path);
      if (!xml) continue;
      const rows = [];
      for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
        if (rows.length >= 200) break;
        const rowBody = rm[1];
        if (!rowBody) continue;
        const cells = [];
        for (const cm of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = cm[1] || "";
          const body = cm[2] || "";
          const ref = xmlAttr(attrs, "r");
          const type = xmlAttr(attrs, "t");
          const col = ref ? colToIndex(ref) : cells.length;
          if (col >= 40) continue;
          let val = "";
          if (type === "inlineStr") {
            val = collectXmlText(body);
          } else {
            const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
            const raw = vm ? decodeXml(vm[1]) : "";
            if (type === "s") val = shared[parseInt(raw, 10)] ?? "";
            else if (type === "b") val = raw === "1" ? "TRUE" : "FALSE";
            else val = raw;
          }
          while (cells.length < col) cells.push("");
          cells[col] = val;
        }
        if (cells.some((c) => String(c || "").trim() !== "")) rows.push(cells);
      }
      totalRows += rows.length;
      sheets.push({ name: def.name, rows });
    }
    if (!sheets.length || totalRows === 0) throw new Error("No readable rows found in " + name + ".");
    return { kind: "xlsx", name, sheets, meta: sheets.length + " sheet" + (sheets.length === 1 ? "" : "s") + " · " + totalRows + " rows" };
  }

  function pdfUnescape(s) {
    return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => {
      if (e === "n") return "\n";
      if (e === "r") return "\r";
      if (e === "t") return "\t";
      if (e === "b") return "\b";
      if (e === "f") return "\f";
      if (e === "(" || e === ")" || e === "\\") return e;
      return String.fromCharCode(parseInt(e, 8));
    });
  }

  function extractPdfTextFromStream(str) {
    const out = [];
    for (const bt of str.matchAll(/BT([\s\S]*?)ET/g)) {
      const block = bt[1];
      const line = [];
      for (const m of block.matchAll(/\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|\[((?:[^\[\]]|\((?:\\.|[^\\()])*\))*)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
        if (m[1] !== undefined) {
          for (const part of m[1].matchAll(/\((?:\\.|[^\\()])*\)|<([0-9a-fA-F]+)>/g)) {
            if (part[1]) {
              let h = "";
              for (let i = 0; i + 1 < part[1].length; i += 2) h += String.fromCharCode(parseInt(part[1].slice(i, i + 2), 16));
              line.push(h);
            } else line.push(pdfUnescape(part[0].slice(1, -1)));
          }
        } else if (m[2] !== undefined) {
          let h = "";
          for (let i = 0; i + 1 < m[2].length; i += 2) h += String.fromCharCode(parseInt(m[2].slice(i, i + 2), 16));
          line.push(h);
        } else {
          const lit = m[0].match(/\(((?:\\.|[^\\()])*)\)/);
          if (lit) line.push(pdfUnescape(lit[1]));
        }
      }
      const joined = line.join("").replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, " ").replace(/\s+/g, " ").trim();
      if (joined) out.push(joined);
    }
    return out.join("\n");
  }

  // Deterministic zero-dependency PDF extractor: pulls text streams and embedded JPEG/RGB images.
  async function parsePdf(buf, name) {
    const u8 = new Uint8Array(buf);
    const latin = new TextDecoder("latin1").decode(u8);
    if (!latin.startsWith("%PDF-")) throw new Error(name + " is not a valid PDF file.");
    if (/\/Encrypt\b/.test(latin)) throw new Error(name + " is password-protected or encrypted.");
    const pages = Math.max(1, (latin.match(/\/Type\s*\/Page\b(?!s)/g) || []).length);
    const textParts = [];
    let textLen = 0;
    const images = [];
    const re = /<<([\s\S]{0,2000}?)>>\s*stream\r?\n/g;
    let m;
    while ((m = re.exec(latin)) !== null) {
      const dict = m[1];
      const start = m.index + m[0].length;
      const end = latin.indexOf("endstream", start);
      if (end < 0) break;
      let rawEnd = end;
      if (rawEnd > start && u8[rawEnd - 1] === 10) rawEnd--;
      if (rawEnd > start && u8[rawEnd - 1] === 13) rawEnd--;
      const raw = u8.subarray(start, rawEnd);
      const isImage = /\/Subtype\s*\/Image\b/.test(dict);
      const isJpeg = /\/DCTDecode\b/.test(dict);
      const isFlate = /\/FlateDecode\b/.test(dict);
      if (isImage && isJpeg && images.length < PICTURES) {
        try { images.push(await shrink(new Blob([raw], { type: "image/jpeg" }))); } catch (_) { /* skip unreadable image */ }
      } else if (isImage && isFlate && images.length < PICTURES) {
        const w = parseInt((dict.match(/\/Width\s+(\d+)/) || [])[1] || "0", 10);
        const h = parseInt((dict.match(/\/Height\s+(\d+)/) || [])[1] || "0", 10);
        const bpc = parseInt((dict.match(/\/BitsPerComponent\s+(\d+)/) || [])[1] || "8", 10);
        if (w > 0 && h > 0 && w * h <= 4_000_000 && bpc === 8) {
          try {
            const px = await inflateBytes(raw, "deflate");
            const rgb = px.length === w * h * 3;
            const gray = px.length === w * h;
            if (rgb || gray) {
              const canvas = document.createElement("canvas");
              canvas.width = w; canvas.height = h;
              const g = canvas.getContext("2d");
              const imgData = g.createImageData(w, h);
              for (let i = 0, j = 0; i < w * h; i++, j += 4) {
                if (rgb) { imgData.data[j] = px[i * 3]; imgData.data[j + 1] = px[i * 3 + 1]; imgData.data[j + 2] = px[i * 3 + 2]; }
                else { imgData.data[j] = imgData.data[j + 1] = imgData.data[j + 2] = px[i]; }
                imgData.data[j + 3] = 255;
              }
              g.putImageData(imgData, 0, 0);
              const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
              if (blob) images.push(await shrink(blob));
            }
          } catch (_) { /* skip unsupported pixel format */ }
        }
      } else if (!isImage && textLen < 10000) {
        try {
          const bytes = isFlate ? await inflateBytes(raw, "deflate") : raw;
          const decoded = new TextDecoder("latin1").decode(bytes);
          const extracted = extractPdfTextFromStream(decoded);
          if (extracted) {
            textLen += extracted.length + (textParts.length ? 1 : 0);
            textParts.push(extracted);
          }
        } catch (_) { /* skip non-text or unsupported stream */ }
      }
      re.lastIndex = end + 9;
    }
    const text = textParts.join("\n").trim();
    if (!text && !images.length) throw new Error("Could not extract text or images from " + name + ".");
    const meta = pages + " page" + (pages === 1 ? "" : "s") + (images.length ? " · " + images.length + " image" + (images.length === 1 ? "" : "s") : "");
    return { kind: "pdf", name, pages, text, images, meta };
  }

  async function addDocFiles(fileList) {
    let hadNotice = false;
    for (const file of fileList) {
      if (attachedFiles.length >= MAX_ATTACH_FILES) { note("Up to " + MAX_ATTACH_FILES + " files in one message.", "chat", false, true); hadNotice = true; break; }
      const ext = (file.name.split(".").pop() || "").toLowerCase();
      if (ext === "pdf" && !canSee()) {
        note("PDF attachments require a vision-capable model to inspect extracted text and images. Switch to a vision model first.", "x", true, true);
        hadNotice = true;
        continue;
      }
      try {
        if (ext === "csv") {
          const text = await file.text();
          if (utf8Bytes(text) > MAX_CSV_BYTES) throw new Error(file.name + " is larger than 512 KB.");
          const rowCount = countCsvRows(text);
          attachedFiles.push({ kind: "csv", name: file.name, text, meta: rowCount + (rowCount === 1 ? " row" : " rows") });
        } else if (ext === "xlsx") {
          attachedFiles.push(await parseXlsx(await file.arrayBuffer(), file.name));
        } else if (ext === "pdf") {
          attachedFiles.push(await parsePdf(await file.arrayBuffer(), file.name));
        } else {
          note("Only .csv, .xlsx and .pdf files are supported here.", "x", true, true);
          hadNotice = true;
        }
      } catch (e) {
        note(e.message || ("Could not parse " + file.name), "x", true, true);
        hadNotice = true;
      }
    }
    syncFiles();
    syncComposer();
    if (!hadNotice) defaultComposerNote();
  }

  async function addPictures(files) {
    for (const file of files) {
      if (pictures.length >= PICTURES) { note("Up to " + PICTURES + " pictures in one message.", "chat", false, true); break; }
      try { pictures.push(await shrink(file)); } catch (e) { note("That picture could not be read: use a PNG, JPEG or WebP.", "x", true, true); }
    }
    syncPictures();
    syncComposer();
  }

  async function shrink(file) {
    const bitmap = await createImageBitmap(file);
    let side = PICTURE_SIDE;
    for (;;) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const g = canvas.getContext("2d");
      g.fillStyle = "#fff"; // a see-through screenshot on black would hide dark text
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL("image/jpeg", 0.85);
      if (url.length <= PICTURE_CHARS || side <= 320) return url;
      side = Math.round(side * 0.75);
    }
  }

  function pictureRow(images) {
    return el("div", { class: "pictures" }, ...images.map((url, i) => el("div", { class: "picture" }, el("img", { src: url, alt: "Picture " + (i + 1) }))));
  }

  function showPayloadError(msg) {
    note(msg, "x", true, true);
    const col = $("transcript").querySelector(".col");
    if (col) col.append(el("div", { class: "msg error", text: msg }));
    announce(msg);
  }

  function restoreTurnDraft(turn) {
    if (!turn) return;
    $("input").value = turn.text || "";
    pictures = (turn.pictures || []).slice();
    attachedFiles = (turn.attachedFiles || []).slice();
    saveDraft();
    autosize();
    syncPictures();
    syncComposer();
    $("input").focus();
  }

  async function send() {
    const input = $("input");
    const text = input.value;
    const images = app.mode === "build" ? [] : pictures.slice();
    const files = app.mode === "build" ? [] : attachedFiles.slice();
    if ((!text.trim() && !images.length && !files.length) || app.stream || $("send").disabled) return;
    if (app.mode === "chat" && (text.trim() === "/compact" || text.trim() === "/clear") && !images.length && !files.length) {
      const cmd = text.trim();
      if (cmd === "/compact" && !app.chat) {
        note("Start a conversation first before compacting.", "chat", false, true);
        return;
      }
      if (cmd === "/clear") {
        const cleared = await clearChat();
        if (cleared) {
          input.value = "";
          saveDraft();
          autosize();
          syncComposer();
        }
        return;
      }
      input.value = "";
      saveDraft();
      autosize();
      syncComposer();
      return compactChat();
    }
    const modeNow = app.mode;
    const p = modeNow === "build" ? project() : null;
    if (modeNow === "build" && !p) {
      showPayloadError("Choose a project first, or add one.");
      return;
    }
    const readsNow = modeNow === "chat" ? reads() : null;
    const payload = modeNow === "build"
      ? { text, mode: "build", project: p.name }
      : Object.assign({ text, mode: "chat" },
        images.length ? { images } : {},
        files.length ? { files } : {},
        readsNow ? { reads: readsNow } : {});
    const payloadBytes = utf8Bytes(JSON.stringify(payload));
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      showPayloadError("This message and its attachments exceed the 1 MB request limit (" + Math.ceil(payloadBytes / 1024) + " KB). Remove an attachment or shorten the message.");
      return;
    }
    try {
      const chat = await ensureChat();
      if (modeNow === "build") {
        await post("/api/chats/" + chat.id + "/send", payload);
        input.value = "";
        saveDraft();
        autosize();
        app.chat = await get("/api/chats/" + chat.id);
        renderTranscript();
      } else {
        app.lastTurn = { chatId: chat.id, text, pictures: images.slice(), attachedFiles: files.slice(), reads: readsNow };
        const out = await post("/api/chats/" + chat.id + "/send", payload);
        input.value = "";
        pictures = [];
        attachedFiles = [];
        saveDraft();
        autosize();
        const col = $("transcript").querySelector(".col");
        const empty = col.querySelector(".empty");
        if (empty) empty.remove();
        const shownImages = images.concat(...files.map((f) => f.images || []));
        col.append(messageNode({ role: "user", content: text, images: shownImages, files }));
        streamReply(out.stream, app.lastTurn);
      }
      await refreshChats();
      const listed = app.state.chats.find((c) => app.chat && c.id === app.chat.id);
      if (listed) { app.chat.title = listed.title; syncTop(false); }
    } catch (e) {
      const col = $("transcript").querySelector(".col");
      if (col && e.tokenExpired) {
        if (!col.querySelector(".msg.error[data-restarted]")) {
          const btn = button("Reload page", { class: "btn sm primary" }, "refresh");
          btn.addEventListener("click", () => location.reload());
          col.append(el("div", { class: "msg error", "data-restarted": "true" },
            el("div", { text: e.message }),
            el("div", { class: "err-actions" }, btn)));
        }
      } else if (col && !e.unauthorized) {
        col.append(el("div", { class: "msg error", text: e.message }));
      }
    }
    syncStatus();
  }

  function safeParseJson(data) {
    try { return data ? JSON.parse(data) : {}; } catch (e) { return {}; }
  }

  function streamReply(id, turn) {
    const t = $("transcript");
    const col = t.querySelector(".col");
    const model = currentModel();
    const node = el("div", { class: "msg assistant" }, el("div", { class: "who" }, el("span", { class: "avatar", text: "AI" }), el("span", { text: model ? model.model : "model" })));
    let thought = null;
    let waiting = latticeLoader({ label: "Thinking", size: "sm", timer: true, cls: "ll-wait" });
    const dropWait = () => { if (waiting) { waiting.stop(); waiting.node.remove(); waiting = null; } };
    const body = el("div");
    const cursor = el("span", { class: "cursor", hidden: true });
    node.append(waiting.node, body, cursor);
    col.append(node);
    t.scrollTop = t.scrollHeight;
    let text = "";
    let paintTimer = null;
    const cancelPaint = () => { if (paintTimer !== null) { clearTimeout(paintTimer); paintTimer = null; } };
    const paint = () => {
      paintTimer = null;
      clear(body);
      body.append(markdown(text));
      t.scrollTop = t.scrollHeight;
    };
    const es = new EventSource("/api/streams/" + id);
    app.stream = es;
    app.streamId = id;
    syncStatus();
    syncComposer();
    const end = () => {
      cancelPaint();
      es.close();
      dropWait();
      cursor.remove();
      if (thought) thought.stopTimer();
      app.stream = null;
      app.streamId = null;
      syncStatus();
      syncComposer();
    };
    es.addEventListener("text", (ev) => {
      dropWait();
      cursor.hidden = false;
      if (thought) thought.finish();
      text += safeParseJson(ev.data).text || "";
      if (paintTimer === null) paintTimer = setTimeout(paint, 60);
    });
    es.addEventListener("thinking", (ev) => {
      dropWait();
      if (!thought) {
        thought = thinkingBlock("", null, true);
        node.insertBefore(thought.node, body);
      }
      thought.add(safeParseJson(ev.data).text || "");
      if (!text) t.scrollTop = t.scrollHeight;
    });
    let looked = null;
    es.addEventListener("read", (ev) => {
      if (!looked) { looked = readBlock(); node.insertBefore(looked.node, body); }
      looked.add(safeParseJson(ev.data));
      t.scrollTop = t.scrollHeight;
    });
    es.addEventListener("notice", (ev) => {
      node.insertBefore(el("div", { class: "meta", text: safeParseJson(ev.data).text || "" }), body);
    });
    es.addEventListener("done", (ev) => {
      const data = safeParseJson(ev.data);
      if (thought) thought.finish(data.thinkingMs);
      cancelPaint();
      paint();
      if (text.trim()) node.append(suggestRow(text));
      end();
      fetchContextMeter(true);
      announce(data.finish === "stop" || !data.finish ? "Reply finished." : "Reply ended: " + data.finish);
    });
    es.addEventListener("error", (ev) => {
      const msg = ev.data ? (safeParseJson(ev.data).error || "the connection closed") : "the connection closed";
      const errBox = el("div", { class: "msg error" }, el("div", { text: msg }));
      const acts = el("div", { class: "err-actions" });
      if (turn && app.chat && turn.chatId === app.chat.id) {
        const restoreBtn = button("Restore draft", { class: "btn sm" }, "refresh");
        restoreBtn.addEventListener("click", () => restoreTurnDraft(turn));
        const retryBtn = button("Retry", { class: "btn sm primary" }, "play");
        retryBtn.addEventListener("click", () => {
          retryBtn.disabled = true;
          restoreTurnDraft(turn);
          send();
        });
        acts.append(restoreBtn, retryBtn);
      }
      if (!app.remote && /connect|refused|unreachable|no model|not listed|allowance|thinking|timeout/i.test(msg)) {
        const openModels = button("Open Models", { class: "btn sm" }, "server");
        openModels.addEventListener("click", () => openSettings("models"));
        acts.append(openModels);
      }
      if (acts.childElementCount) errBox.append(acts);
      node.append(errBox);
      end();
      fetchContextMeter(true);
      announce("Error: " + msg);
    });
  }

  // A chat reply stops at once; a build stops before its next task, keeping what it committed.
  async function stop() {
    if (app.streamId) {
      await post("/api/streams/" + app.streamId + "/stop", {}).catch(() => {});
      return;
    }
    const card = runningBuild();
    if (card) await stopRun(card);
  }

  async function stopRun(card) {
    card.stopping = true;
    card.render();
    try {
      await post("/api/runs/" + card.runId + "/stop", {});
    } catch (e) {
      card.stopping = false;
      card.error = e.message;
      card.render();
    }
  }

  // The build of the open chat that is still going, if any.
  function runningBuild() {
    if (!app.chat) return null;
    for (const m of app.chat.messages) {
      const card = m.role === "build" && app.builds.get(m.runId);
      if (card && card.es && RUNNING.includes(card.run.status || "starting")) return card;
    }
    return null;
  }

  function syncStop() {
    const card = !app.streamId && runningBuild();
    const b = $("stop");
    // In Chat mode, the morphing send button becomes the Stop square while streaming.
    const morphHandlesStop = app.mode === "chat" && !!app.streamId;
    b.hidden = morphHandlesStop || (!app.streamId && !card);
    b.disabled = !!(card && card.stopping);
    b.lastChild.textContent = card && card.stopping ? "Stopping…" : app.streamId ? "Stop" : "Stop build";
  }

  // ---------------------------------------------------------------- build cards (progress view, DESIGN.md 11.5)

  function buildCard(runId, projectName, request) {
    if (app.builds.has(runId)) {
      const known = app.builds.get(runId);
      if (request && !known.request) { known.request = request; known.render(); }
      return known;
    }
    const node = el("section", { class: "card build", "aria-label": "Build" });
    const card = {
      node, runId, project: projectName, request, events: [], seq: 0, run: {}, tasks: [], open: false, why: false, whyCode: null,
      activity: false, es: null, timer: null, stopping: false, error: null, status: null,
      noteInput: el("input", { class: "input", type: "text", "data-keep": "1", "aria-label": "Note to the agent" }),
      answers: [], answersKey: "",
    };
    card.render = () => renderBuild(card);
    card.resume = () => connect(card);
    app.builds.set(runId, card);
    connect(card);
    card.render();
    return card;
  }

  function isDemoCard(card) {
    return card.run.demo === true || card.project === "demo (scripted model)";
  }

  function runsDirFor(card) {
    return isDemoCard(card) ? "demo/runs/" : "runs/";
  }

  function connect(card) {
    if (card.es) card.es.close();
    card.connLost = false;
    const es = new EventSource("/api/runs/" + card.runId + "/events?after=" + card.seq);
    card.es = es;
    const later = () => {
      if (!card.timer) card.timer = setTimeout(() => { card.timer = null; card.render(); }, 250);
    };
    es.addEventListener("event", (ev) => {
      card.connLost = false;
      const e = safeParseJson(ev.data);
      if (!e.seq || e.seq <= card.seq) return;
      card.seq = e.seq;
      card.events.push(e);
      later();
    });
    es.addEventListener("run", (ev) => {
      card.connLost = false;
      const r = safeParseJson(ev.data);
      card.run = r;
      card.stopping = !!r.stopping && !idle(r.status);
      if (r.tasks) card.tasks = r.tasks;
      if (r.status !== card.status) {
        card.status = r.status;
        refreshChatsSoon();
        if (FINISHED.includes(r.status) || r.status === "waiting") {
          announce("Build " + (r.status === "waiting" ? "is waiting for your answer." : r.status + "."));
        }
      }
      later();
    });
    es.addEventListener("failed", (ev) => {
      card.connLost = false;
      card.run = Object.assign({}, card.run, { status: "failed", error: safeParseJson(ev.data).error });
      refreshChatsSoon();
      announce("Build failed.");
      later();
    });
    es.addEventListener("end", () => {
      es.close();
      card.es = null;
      card.connLost = false;
      card.stopping = false;
      refreshChatsSoon();
      later();
    });
    es.addEventListener("error", () => {
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        if (card.es === es) card.es = null;
        card.stopping = false;
        if (!idle(card.run.status || "starting")) {
          card.connLost = true;
          refreshChatsSoon();
        }
        later();
      }
    });
  }

  function idle(st) {
    return FINISHED.includes(st) || ["waiting", "planned", "error"].includes(st);
  }

  function fold(card) {
    const fKey = card.seq + ":" + card.events.length;
    if (card._foldKey === fKey && card._fold) return card._fold;
    const tasks = {};
    const reasons = new Map();
    let produced = 0, accepted = 0, rejected = 0;
    const runStages = {};
    let runStage = null, runSubject = null, lastTaskEvent = null;
    for (const e of card.events) {
      // Intake's notes (a check skipped before the run) are not model answers.
      if (e.stage === "intake" && (e.kind === "accepted" || e.kind === "rejected")) continue;
      if (e.kind === "accepted" || e.kind === "rejected") {
        produced += 1;
        if (e.kind === "accepted") accepted += 1; else rejected += 1;
      }
      if (e.kind === "rejected" && e.reason) {
        const r = reasons.get(e.reason) || { code: e.reason, text: e.reasonText || e.reason, stage: e.stage, items: [] };
        r.items.push(e);
        reasons.set(e.reason, r);
      }
      if (e.task) {
        const t = tasks[e.task] || (tasks[e.task] = { stage: null, status: "running", attempt: 1, seen: new Set(), reason: null });
        t.stage = e.stage;
        t.seen.add(e.stage.startsWith("review.") ? "review" : e.stage);
        t.attempt = Math.max(t.attempt, e.attempt || 1);
        if (["done", "blocked", "skipped"].includes(e.kind) && e.subject === "task") {
          t.status = e.kind;
          t.reason = e.reasonText || e.detail || null;
          t.code = e.reason || null;
          t.commit = e.kind === "done" ? e.detail : null;
        }
        lastTaskEvent = e;
      } else {
        if (e.kind === "stage_started" || e.kind === "stage_finished") runStages[e.stage] = e.kind === "stage_finished" ? "done" : "active";
        runStage = e.stage;
        runSubject = e.subject || null;
      }
    }
    const first = card.events[0], last = card.events[card.events.length - 1];
    const tokens = card.events.reduce((n, e) => n + (e.tokens ? (e.tokens.in || 0) + (e.tokens.out || 0) : 0), 0);
    const res = { tasks, reasons: [...reasons.values()].sort((a, b) => b.items.length - a.items.length), produced, accepted, rejected,
      runStages, runStage, runSubject, lastTaskEvent, first, last, tokens };
    card._foldKey = fKey;
    card._fold = res;
    return res;
  }

  function stageWords(stage) {
    if (!stage) return "Starting";
    if (stage.startsWith("review.")) return "Reviewing (" + stage.slice(7).replace(/_/g, " ") + ")";
    return STAGE_WORDS[stage] || stage;
  }

  function duration(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
    return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  }

  function clockTime(iso) {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function tokensText(n) {
    return n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + "K tokens" : n + " tokens";
  }

  function statusBadge(st, f, blocked) {
    if (RUNNING.includes(st)) return el("span", { class: "badge run", text: "Building" });
    if (st === "waiting") return el("span", { class: "badge warn", text: "Waiting for you" });
    if (st === "done") return blocked ? el("span", { class: "badge warn", text: "Done, with blocked tasks" }) : el("span", { class: "badge ok", text: "Done" });
    if (st === "stopped") return el("span", { class: "badge plain", text: "Stopped" });
    if (st === "planned") return el("span", { class: "badge plain", text: "Planned" });
    if (st === "plan_rejected") return el("span", { class: "badge bad", text: "Plan rejected" });
    return el("span", { class: "badge bad", text: "Failed" });
  }

  function renderBuild(card) {
    const f = fold(card);
    const node = card.node;
    // Inputs inside the card survive the re-render (same elements), and keep focus and caret.
    const active = document.activeElement;
    const keep = active && node.contains(active) && active.dataset && active.dataset.keep ? active : null;
    const caret = keep && typeof keep.selectionStart === "number" ? [keep.selectionStart, keep.selectionEnd] : null;
    clear(node);
    const st = card.run.status || "starting";
    const questions = card.run.questions || [];
    const waiting = st === "waiting" && questions.length > 0;
    const finished = FINISHED.includes(st) || st === "error";
    const running = RUNNING.includes(st);
    const total = card.tasks.length;
    const states = card.tasks.map((t) => (f.tasks[t.id] || {}).status);
    const doneCount = states.filter((s) => s === "done").length;
    const blocked = states.filter((s) => s === "blocked").length;
    const skipped = states.filter((s) => s === "skipped").length;
    const finishedTasks = doneCount + blocked + skipped;
    node.className = "card build" + (waiting ? " needs" : "");

    // head
    const iconName = waiting ? "q" : st === "done" ? "check" : st === "stopped" ? "pause" : finished ? "x" : "build";
    const iconCls = waiting ? "warn" : st === "done" ? "ok" : finished && st !== "stopped" ? "bad" : "";
    const title = (card.request || "").split("\n").find((l) => l.trim()) || "Build " + card.runId;
    const sub = el("div", { class: "sub" }, icon("folder", "sm"), el("span", { text: card.project || "project" }));
    if (card.run.branch) sub.append(el("span", { text: "·" }), icon("branch", "sm"), el("span", { class: "mono", text: card.run.branch }));
    if (card.run.mode) sub.append(el("span", { text: "· " + (card.run.mode === "agent" ? "Agent mode" : "Pipeline mode") }));
    const elapsed = f.first ? ((finished || !card.es ? Date.parse(f.last.at) : Date.now()) - Date.parse(f.first.at)) / 1000 : 0;
    const when = f.first ? duration(elapsed) + (finished ? " · finished " + clockTime(f.last.at) : " · started " + clockTime(f.first.at)) : "starting…";
    // A finished build leads with its outcome; the request it answered becomes one quiet line under it.
    const outcome = !finished ? null
      : st === "done" ? (total ? "Built " + doneCount + " of " + total + (total === 1 ? " part" : " parts") : "Done")
      : st === "stopped" ? (total ? "Stopped after " + doneCount + " of " + total + (total === 1 ? " part" : " parts") : "Stopped before planning")
      : st === "plan_rejected" ? "The plan didn't pass its checks"
      : (total ? "Didn't finish: " + doneCount + " of " + total + (total === 1 ? " part" : " parts") + " built" : "Didn't finish before planning");
    const short = title.length > 160 ? title.slice(0, 160) + "…" : title;
    const titleBlock = outcome
      ? el("div", { class: "b-title" }, el("h3", { text: outcome }), el("div", { class: "b-req", text: short, title }),
        el("div", { class: "sub" }, icon("folder", "sm"), el("span", { text: card.project || "project" }), el("span", { text: "· " + when })))
      : el("div", { class: "b-title" }, el("h3", { text: short, title }), sub);
    const head = el("div", { class: "b-head" + (outcome ? " outcome" : "") }, el("div", { class: "b-icon " + iconCls }, icon(iconName)), titleBlock,
      outcome ? el("span") : el("div", { class: "b-status" }, statusBadge(st, f, blocked), el("span", { class: "time", text: when })));
    node.append(head);

    const summary = () => {
      const chips = el("div", { class: "done-sum" });
      if (total && !finished) chips.append(el("span", { class: "cap" + (doneCount === total ? " ok" : ""), text: doneCount + " of " + total + " tasks committed" }));
      if (blocked) chips.append(el("span", { class: "cap bad", text: blocked + " blocked" }));
      if (skipped) chips.append(el("span", { class: "cap", text: skipped + " skipped" }));
      if (!finished && f.rejected) chips.append(el("span", { class: "cap", text: f.rejected + " model answers caught by the checks" }));
      if (!finished && f.tokens) chips.append(el("span", { class: "cap", text: tokensText(f.tokens) }));
      return chips.childElementCount ? chips : el("span");
    };
    const nextRow = () => {
      if (st === "done" && card.run.branch) {
        const copy = button("Copy", { class: "btn ghost sm", title: "Copy the branch name" }, "copy");
        copy.addEventListener("click", () => copyText(card.run.branch, copy));
        return el("div", { class: "branch-line", title: "Your checkout is unchanged: merge this branch when you're happy." }, icon("branch", "sm"),
          el("span", { text: "Saved on branch " }), el("code", { text: card.run.branch }), copy);
      }
      if (st === "stopped") {
        const again = button("Resume", { class: "btn sm primary" }, "resume");
        again.addEventListener("click", () => resumeRun(card, again));
        return el("div", { class: "next" }, icon("pause", "sm"), el("div", { class: "grow", text: "Stopped. Committed tasks are kept; Resume continues where it left off." }), again);
      }
      if (st === "failed" || st === "error") return failRow(card);
      if (st === "plan_rejected") return el("div", { class: "next bad" }, icon("x", "sm"), el("div", { class: "grow", text: "The plan did not pass its checks after the allowed rounds. See the report for why; try a smaller or clearer request." }));
      return null;
    };
    const actions = () => {
      const row = el("div", { class: "b-actions" });
      // The most rewarding next step leads: see what was built. The report follows; details stay a quiet link.
      const canPreview = card.run.canPreview && !app.remote;
      const report = button("View report", { class: canPreview ? "btn" : "btn primary" }, "doc");
      report.addEventListener("click", () => openReport(card));
      const more = button(card.open ? "Hide details" : "Show details", { class: "btn ghost" }, card.open ? "down" : "right");
      more.addEventListener("click", () => { card.open = !card.open; card.render(); });
      if (canPreview) {
        const prev = button(st === "done" ? "Preview what was built" : "Preview", { class: "btn primary" }, "play");
        prev.addEventListener("click", () => openPreview({ run: card.runId }, "what build " + card.runId + " made"));
        row.append(prev);
      }
      row.append(report, more);
      return row;
    };

    if (finished && !card.open) {
      node.append(summary(), nextRow() || el("span"), actions());
      if (card.error) node.append(el("div", { class: "b-actions error-text", text: card.error }));
      afterRender(card, keep, caret);
      return;
    }

    // stepper
    const planState = waiting ? "ask" : st === "plan_rejected" ? "bad" : total ? "done" : running ? "cur" : "";
    const tasksState = !total ? "" : finishedTasks === total ? "done" : running ? "cur" : "";
    const runStep = (key) => f.runStages[key] === "done" ? "done" : f.runStages[key] === "active" ? "cur" : "";
    const reviewOff = card.run.review === "off";
    const steps = [["Plan", planState], ["Tasks", tasksState, total ? finishedTasks + " of " + total : ""],
      ["Final checks", runStep("integration")], ["Review", reviewOff ? "" : runStep("final_review"), reviewOff ? "(off)" : ""],
      ["Report", st === "done" ? "done" : runStep("report")]];
    const stepper = el("div", { class: "stepper", "aria-label": "Progress" });
    steps.forEach(([name, s, extra], i) => {
      const mark = s === "done" ? "✓" : s === "cur" ? "●" : s === "ask" ? "?" : s === "bad" ? "✕" : String(i + 1);
      stepper.append(el("div", { class: "step " + s }, el("span", { class: "c", text: mark }), el("span", { class: "lbl", text: name }), extra ? el("span", { class: "faint", text: " " + extra }) : null));
      if (i < steps.length - 1) stepper.append(el("div", { class: "line" + (s === "done" ? " done" : "") }));
    });
    node.append(stepper);

    // now
    if (running) {
      const activeTask = card.tasks.find((t) => f.tasks[t.id] && f.tasks[t.id].status === "running");
      let what;
      if (activeTask) what = [el("span", { text: activeTask.id + " " + activeTask.title + ": " }), el("strong", { text: stageWords(f.tasks[activeTask.id].stage).toLowerCase() })];
      else what = [el("strong", { text: stageWords(f.runStage) }), f.runSubject && f.runStage === "map" ? el("span", { class: "faint", text: " · " + f.runSubject.slice(0, 80) }) : null];
      const ago = f.last ? (Date.now() - Date.parse(f.last.at)) / 1000 : 0;
      const small = f.last ? "updated " + duration(ago) + " ago" : "starting…";
      node.append(el("div", { class: "nowbar" }, latticeLoader({ size: "sm" }).node, el("span", { class: "lbl", text: "Now" }),
        el("span", { class: "grow" }, ...what), el("span", { class: "small", text: small })));
      if (ago > 120) node.append(el("div", { class: "help nowhelp" }, document.createTextNode("Quiet for a while: the model is still writing. Long answers on a local model can take several minutes.")));
    }

    if (card.connLost && !finished) {
      const recon = button("Reconnect", { class: "btn sm primary" }, "refresh");
      recon.addEventListener("click", () => card.resume());
      node.append(el("div", { class: "next bad" }, icon("x", "sm"),
        el("div", { class: "grow", text: "Lost connection to this build's live updates." }), recon));
    }

    // questions
    if (waiting) node.append(askBox(card, questions));

    // tasks
    if (total) {
      const list = el("div", { class: "tasks" });
      for (const task of card.tasks) {
        const t = f.tasks[task.id];
        let mark = "wait", right;
        if (!t) {
          const wait = (task.dependsOn || []).filter((d) => !(f.tasks[d] && f.tasks[d].status === "done"));
          right = el("span", { text: wait.length ? "waits for " + wait.join(", ") : finished ? "not started" : "waiting" });
        } else if (t.status === "done") {
          mark = "done";
          right = el("span", { class: "row" }, t.commit ? el("span", { class: "sha", text: t.commit.slice(0, 7) }) : null, el("span", { text: t.attempt > 1 ? "attempt " + t.attempt : "committed" }));
        } else if (t.status === "blocked") { mark = "blocked"; right = el("span", { text: "blocked" }); }
        else if (t.status === "skipped") { mark = "skipped"; right = el("span", { text: "skipped" }); }
        else if (!running) { mark = "wait"; right = el("span", { text: "stopped at: " + stageWords(t.stage).toLowerCase() }); }
        else { mark = "cur"; right = t.attempt > 1 ? el("span", { class: "faint", text: "attempt " + t.attempt }) : el("span", { class: "now-word", text: "in progress" }); }
        list.append(el("div", { class: "task" }, el("span", { class: "m " + mark, text: MARK[mark] }), el("span", { class: "id", text: task.id }),
          el("span", { class: "tt", text: task.title, title: task.title }), el("span", { class: "r" }, right)));
        if (t && t.status === "blocked") list.append(el("div", { class: "task-note", text: (t.reason || "blocked") + " · patch: " + runsDirFor(card) + card.runId + "/tasks/" + task.id + "/blocked.patch" }));
        if (t && t.status === "skipped" && t.reason) list.append(el("div", { class: "task-note plain", text: t.reason }));
        if (t && t.status === "running" && running) {
          const cur = t.stage && t.stage.startsWith("review.") ? "review" : t.stage;
          list.append(el("div", { class: "sub-steps" }, ...SUB_STEPS.map(([name, key]) =>
            el("span", { class: "ss " + (key === cur ? "cur" : t.seen.has(key) ? "done" : "pend"), text: name }))));
        }
      }
      node.append(list);
    }

    // foot: guardrails summary, why, agent activity, steering
    const foot = el("div", { class: "b-foot" });
    const meter = el("div", { class: "meter", "aria-hidden": "true" });
    if (f.produced) {
      const k = el("span", { class: "k" });
      k.style.width = (100 * f.accepted) / f.produced + "%";
      const d = el("span", { class: "d" });
      d.style.width = (100 * f.rejected) / f.produced + "%";
      meter.append(k, d);
    }
    const whyBtn = el("button", { class: "linkish", type: "button", "aria-expanded": String(card.why) }, document.createTextNode(card.why ? "Hide" : "Details"), icon(card.why ? "down" : "right", "sm"));
    whyBtn.addEventListener("click", () => { card.why = !card.why; card.render(); });
    foot.append(el("div", { class: "meter-row" }, icon("shield", "sm"), meter,
      el("span", { class: "grow" },
        f.produced ? el("strong", { text: f.accepted + " verified" }) : document.createTextNode("Guardrails active"),
        f.produced && f.rejected ? el("span", { class: "muted", text: " · " + f.rejected + " caught & filtered by checks" }) : null),
      f.produced ? whyBtn : null));
    if (card.why) foot.append(whyPanel(card, f));
    if (card.run.mode === "agent") {
      const steps = agentEvents(card);
      if (steps.length) {
        const tog = el("button", { class: "linkish", type: "button", "aria-expanded": String(card.activity) }, icon(card.activity ? "down" : "right", "sm"),
          document.createTextNode("Agent activity (" + steps.length + " steps)"));
        tog.addEventListener("click", () => { card.activity = !card.activity; card.render(); });
        foot.append(el("div", {}, tog));
        if (card.activity) foot.append(agentSteps(steps));
      }
    }
    if (running && card.run.mode === "agent") foot.append(steerBox(card));
    if (running) {
      if (card.stopping) foot.append(el("div", { class: "help", text: "Stopping after the current task…" }));
      else {
        const stopBtn = button("Stop after this task", { class: "btn ghost sm" }, "pause");
        stopBtn.addEventListener("click", () => stopRun(card));
        foot.append(el("div", { class: "row" }, stopBtn, el("span", { class: "help", text: "Committed tasks are kept, and Resume continues later." })));
      }
    }
    node.append(foot);
    if (finished) node.append(summary(), nextRow() || el("span"), actions());
    if (card.error) node.append(el("div", { class: "b-actions error-text", text: card.error }));
    afterRender(card, keep, caret);
  }

  // Every render ends here, finished or not, so the model line, the Stop button and the note under the text box
  // never go on saying "building" after a run ends.
  function afterRender(card, keep, caret) {
    restore(keep, caret);
    if (app.chat && app.chat.messages.some((m) => m.role === "build" && m.runId === card.runId)) syncComposer();
    syncStatus();
  }

  // Why a run that raised no error still failed: which parts are not finished.
  function unfinishedText(card) {
    const f = fold(card);
    const left = card.tasks.map((t) => f.tasks[t.id] || { status: "pending" }).filter((t) => t.status !== "done");
    if (!left.length) return card.tasks.length ? "Every part was built, but the final checks did not pass." : "The run stopped on an error.";
    const same = left.filter((t) => t.code === "task.no_changes").length;
    const n = left.length + " of " + card.tasks.length + " parts " + (left.length === 1 ? "is" : "are") + " not finished";
    if (same === left.length) return n + ": the model left nothing changed in " + (same === 1 ? "it" : "them") + ". Finished parts are kept.";
    return n + ". Finished parts are kept.";
  }

  // A failed build: the reason in full, the one-click fixes for its project, and the next step. A run that failed
  // before its tasks started (setup, a red baseline) is built again; one that failed later is resumed.
  function failRow(card) {
    const row = el("div", { class: "next bad fail" }, icon("x", "sm"),
      el("div", { class: "grow fail-text", text: card.run.error || unfinishedText(card) }));
    const acts = el("div", { class: "row fail-actions" });
    // A run that stopped before its tasks (a missing package, uncommitted package files) builds again by itself once
    // its fix has worked, so a beginner needs one click, not three in two places.
    const rebuilds = !card.tasks.length && card.request && app.chat && !isDemoCard(card);
    if (!app.remote) {
      for (const fx of card.run.setupFixes || []) {
        const b = button(rebuilds ? fx.label + ", then build again" : fx.label, { class: "btn sm primary", title: fx.command }, "check");
        b.addEventListener("click", () => runFix("/api/runs/" + card.runId + "/fix", { fix: fx.id }, (res) => {
          if (rebuilds && res && res.ok) buildAgain(card);
          else card.resume();
        }));
        acts.append(b);
      }
    }
    if (card.tasks.length) {
      const again = button("Resume", { class: "btn sm" }, "resume");
      again.addEventListener("click", () => resumeRun(card, again));
      acts.append(again);
    } else if (rebuilds) {
      const again = button("Build again", { class: "btn sm" }, "play");
      again.addEventListener("click", () => buildAgain(card, again));
      acts.append(again);
      if (/requireGreenBaseline/.test(card.run.error || "") && !app.remote) {
        const anyway = button("Build anyway (Balanced)", { class: "btn sm", title: "Switch to Balanced, which builds on a red baseline and judges tasks only on new problems" }, "play");
        anyway.addEventListener("click", async () => {
          anyway.disabled = true;
          try { await post("/api/settings", { mode: "balanced" }); await loadState(); await buildAgain(card, anyway); } catch (e) { card.error = e.message; card.render(); }
        });
        acts.append(anyway);
      }
      if (/timeout|timed out|context|overflow|allowance|thinking/i.test(card.run.error || "") && !app.remote && currentEffort()[0] !== "quick") {
        const quickRetry = button("Retry in Quick mode", { class: "btn sm", title: "Switch to Quick mode (faster on smaller local models) and try again" }, "spark");
        quickRetry.addEventListener("click", async () => {
          quickRetry.disabled = true;
          try { await post("/api/settings", { mode: "quick" }); await loadState(); await buildAgain(card, quickRetry); } catch (e) { card.error = e.message; card.render(); }
        });
        acts.append(quickRetry);
      }
      if (/connect|refused|unreachable|not listed|no model/i.test(card.run.error || "") && !app.remote) {
        const modelsBtn = button("Open Models", { class: "btn sm" }, "server");
        modelsBtn.addEventListener("click", () => openSettings("models"));
        acts.append(modelsBtn);
      }
    }
    if (!app.remote) {
      const check = button("Check setup", { class: "btn sm ghost" }, "shield");
      check.addEventListener("click", () => openSettings("check"));
      acts.append(check);
    }
    row.append(acts);
    return row;
  }

  // The same request, in the same chat and project, as a new build.
  async function buildAgain(card, b) {
    if (b) b.disabled = true;
    try {
      await post("/api/chats/" + app.chat.id + "/send", { text: card.request, mode: "build", project: card.project });
      app.chat = await get("/api/chats/" + app.chat.id);
      renderTranscript();
      refreshChatsSoon();
    } catch (e) { card.error = e.message; card.render(); }
  }

  // One-click setup: the server first answers with the exact command; it runs only after "Run it".
  async function runFix(path, body, after) {
    let r;
    try { r = await postConfirmable(path, body); } catch (e) { openModal("Could not fix this", el("p", { class: "error-text", text: e.message }), [], true); return; }
    if (!r.confirm) { if (after) after(r.done); return; }
    const plan = r.confirm;
    const msg = el("div", { class: "validate" });
    const out = el("pre", { class: "fix-output" });
    const go = button(plan.note ? "Add these checks" : "Run it", { class: "btn primary" }, plan.note ? "check" : "play");
    const cancel = button("Cancel");
    const m = openModal(plan.action, el("div", { class: "steps" }, fixCommand(plan), msg, out), [cancel, go]);
    cancel.addEventListener("click", m.close);
    go.addEventListener("click", async () => {
      go.disabled = true;
      cancel.disabled = true;
      msg.className = "validate";
      msg.textContent = "Running… this can take a few minutes.";
      try {
        const res = await post(path, Object.assign({}, body, { confirm: true }));
        out.textContent = res.output || "";
        msg.className = "validate " + (res.ok ? "ok" : "bad");
        msg.textContent = res.ok ? "✓ Done." : "✕ It did not finish: the end of its output is below.";
        clear(m.foot);
        const close = button("Close", { class: "btn primary" });
        close.addEventListener("click", m.close);
        m.foot.append(close);
        if (after) after(res);
      } catch (e) { msg.className = "validate bad"; msg.textContent = e.message; go.disabled = false; cancel.disabled = false; }
    });
  }

  // Running previews list with per-preview Stop buttons (server caps active previews at 3).
  async function renderRunningPreviews(box, onChange) {
    clear(box);
    box.append(el("div", { class: "help", text: "Loading running previews…" }));
    let list = [];
    try { list = await get("/api/previews"); }
    catch (e) { clear(box); box.append(el("div", { class: "error-text", text: e.message })); return; }
    clear(box);
    if (!list.length) {
      box.append(el("div", { class: "help", text: "No previews are running." }));
      return;
    }
    const wrap = el("div", { class: "preview-list" });
    for (const p of list) {
      const stopBtn = button("Stop", { class: "btn sm danger" }, "stop");
      stopBtn.addEventListener("click", async () => {
        stopBtn.disabled = true;
        try { await post("/api/previews/stop", { key: p.key }); } catch (e) { /* refresh reflects state */ }
        await renderRunningPreviews(box, onChange);
        if (onChange) onChange();
      });
      const openLink = p.ready
        ? el("a", { class: "btn sm", href: p.url, target: "_blank", rel: "noopener noreferrer" }, icon("play", "sm"), document.createTextNode("Open"))
        : null;
      const stateLabel = p.ready ? "Running" : p.alive ? "Starting…" : "Stopped";
      wrap.append(el("div", { class: "preview-row" },
        el("div", { class: "grow" }, el("div", { class: "name", text: p.label || p.key }),
          el("div", { class: "help mono", text: p.url })),
        el("span", { class: "badge " + (p.ready ? "ok" : p.alive ? "run" : "plain"), text: stateLabel }),
        openLink, stopBtn));
    }
    box.append(wrap);
  }

  // Preview: the project's dev server on this computer. It keeps running after the dialog closes; Stop ends it.
  async function openPreview(body, label) {
    const status = el("div", { class: "validate" }, latticeLoader({ label: "Starting the dev server…", size: "sm", timer: true }).node);
    const out = el("pre", { class: "fix-output" });
    const listBox = el("div");
    const open = el("a", { class: "btn primary", target: "_blank", rel: "noopener noreferrer", hidden: true }, icon("play", "sm"), document.createTextNode("Open preview"));
    const stopB = button("Stop preview", {}, "stop");
    const close = button("Close");
    const m = openModal("Preview " + label, el("div", { class: "steps" },
      el("div", { class: "help", text: "The project's own dev server, on this computer only. It keeps running when you close this; Stop preview ends it." }), status, out, listBox), [stopB, close, open]);
    let key = null;
    const poll = async () => {
      if (!document.contains(status)) return;
      let nextDelay = 1000;
      try {
        const p = (await get("/api/previews")).find((x) => x.key === key);
        if (!p) { status.textContent = "Stopped."; return; }
        out.textContent = p.output || "";
        if (p.ready) {
          status.className = "validate ok";
          status.textContent = "✓ Running at " + p.url;
          open.href = p.url;
          open.hidden = false;
          nextDelay = 5000;
        } else if (!p.alive) {
          status.className = "validate bad";
          status.textContent = "✕ The dev server stopped: the end of its output is below.";
          return;
        }
      } catch (e) {
        if (e && e.unauthorized) return;
        /* the next poll tries again */
      }
      setTimeout(poll, nextDelay);
    };
    close.addEventListener("click", m.close);
    stopB.addEventListener("click", async () => { if (key) await post("/api/previews/stop", { key }).catch(() => {}); m.close(); });
    try { key = (await post("/api/previews/start", body)).key; poll(); }
    catch (e) {
      status.className = "validate bad";
      status.textContent = e.message;
      stopB.hidden = true;
      await renderRunningPreviews(listBox);
    }
  }

  function restore(keep, caret) {
    if (!keep || !document.contains(keep)) return;
    keep.focus();
    if (caret) keep.setSelectionRange(caret[0], caret[1]);
  }

  function whyPanel(card, f) {
    const box = el("div", { class: "why" });
    for (const r of f.reasons) {
      const open = card.whyCode === r.code;
      const row = el("button", { class: "reason", type: "button", "aria-expanded": String(open) },
        el("span", { class: "n", text: String(r.items.length) }), el("span", { text: r.text }), el("span", { class: "st", text: stageWords(r.stage) }));
      row.addEventListener("click", () => { card.whyCode = open ? null : r.code; card.render(); });
      box.append(row);
      if (open) {
        const items = el("div", { class: "items" });
        for (const e of r.items.slice(-20)) {
          items.append(el("div", { class: "item", text: (e.subject || "") + (e.task ? " · " + e.task : "") + (e.attempt ? " · attempt " + e.attempt : "") + (e.detail ? "\n" + e.detail : "") }));
        }
        if (r.items.length > 20) items.append(el("div", { class: "help", text: "… " + (r.items.length - 20) + " earlier ones in " + runsDirFor(card) + card.runId + "/events.jsonl" }));
        box.append(items);
      }
    }
    box.append(el("div", { class: "note", text: f.reasons.length
      ? "Catching bad output is the harness doing its job: none of these reached your code."
      : "Nothing caught yet." }));
    return box;
  }

  // Agent mode: what the agents did, per task (and the investigation before planning), newest last. Tool output is
  // shown as text only.
  const AGENT_TOOL = /^(read_file|list_dir|search|find_symbol|edit_file|write_file|append_file|view_diff|run_gate|run_command|ask_user|finish)\b|^note from the user|^agent question/;
  function agentEvents(card) {
    return card.events.filter((e) => {
      const subject = e.subject || "";
      return AGENT_TOOL.test(subject) || (e.stage === "map" && subject && subject !== "investigation");
    });
  }

  function agentSteps(events) {
    const box = el("div", { class: "activity" });
    const groups = new Map();
    for (const e of events) {
      const key = e.task || "investigation";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const [key, items] of groups) {
      box.append(el("div", { class: "head", text: key === "investigation" ? "Reading the project" : "Task " + key + " · " + items.length + " steps" }));
      for (const e of items.slice(-12)) {
        const bad = e.kind === "rejected";
        const ask = e.kind === "question";
        const text = bad ? (e.subject || "") + ": " + (e.detail || e.reasonText || "") : (e.subject || "") + (e.detail && /note|question/.test(e.subject || "") ? ": " + e.detail : "");
        box.append(el("div", { class: "act" }, el("span", { class: bad ? "no" : ask ? "q" : "ok", text: bad ? "✕" : ask ? "?" : "✓" }), el("span", { text })));
      }
      if (items.length > 12) box.append(el("div", { class: "help", text: "… " + (items.length - 12) + " earlier steps" }));
    }
    return box;
  }

  // Agent mode: a note to the running agent, or the answer to its question.
  function steerBox(card) {
    const q = card.run.agentQuestion;
    const input = card.noteInput;
    input.placeholder = q ? "Your answer" : "Send the agent a note, e.g. reuse the existing Button component";
    const send = button(q ? "Answer" : "Send note", { class: "btn sm" + (q ? " primary" : "") }, q ? "check" : "note");
    const msg = el("span", { class: "help", text: card.noteMsg || "" });
    const go = async () => {
      if (!input.value.trim()) return;
      send.disabled = true;
      try {
        await post("/api/runs/" + card.runId + "/note", { text: input.value });
        input.value = "";
        card.noteMsg = q ? "Answer sent." : "Note sent: the agent reads it before its next step.";
      } catch (e) { card.noteMsg = e.message; }
      card.render();
    };
    send.addEventListener("click", go);
    input.onkeydown = (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); go(); } };
    const box = el("div", { class: "steer" });
    if (q) box.append(el("div", { class: "agent-q grow" }, el("strong", { text: "The agent asks (" + q.task + "):" }), el("span", { text: q.text })));
    box.append(icon("note", "sm"), input, send, msg);
    return box;
  }

  // Blocking questions from the planner: one field per question, answered here.
  function askBox(card, questions) {
    const key = questions.join("\n");
    if (card.answersKey !== key) {
      card.answersKey = key;
      card.answers = questions.map((q, i) => el("input", { class: "input", type: "text", "data-keep": "1", "aria-label": "Answer " + (i + 1) }));
    }
    const box = el("div", { class: "askbox" },
      el("div", { class: "h" }, icon("q"), el("span", { text: "The planner has " + (questions.length === 1 ? "a question" : questions.length + " questions") + " before it can plan the tasks" })));
    questions.forEach((q, i) => box.append(el("label", { class: "q" }, el("span", { text: (i + 1) + ". " + q }), card.answers[i])));
    const go = button("Answer and continue", { class: "btn primary" });
    const msg = el("span", { class: "help", text: card.answerMsg || "The build is paused until you answer. Nothing has changed in your project yet." });
    go.addEventListener("click", async () => {
      const answers = card.answers.map((a) => a.value.trim());
      if (answers.some((a) => !a)) { card.answerMsg = "Answer every question (a short answer is fine)."; card.render(); return; }
      go.disabled = true;
      try {
        await post("/api/runs/" + card.runId + "/answer", { answers });
        card.answerMsg = null;
        card.answersKey = "";
        card.run = Object.assign({}, card.run, { status: "planning", questions: [] });
        card.resume();
        refreshChatsSoon();
      } catch (e) { card.answerMsg = e.message; }
      card.render();
    });
    box.append(el("div", { class: "row" }, go, msg));
    return box;
  }

  async function resumeRun(card, b) {
    b.disabled = true;
    try {
      await post("/api/runs/" + card.runId + "/resume", {});
      card.open = false;
      card.error = null;
      card.run = Object.assign({}, card.run, { status: "running", error: null });
      card.resume();
      refreshChatsSoon();
    } catch (e) { card.error = e.message; }
    card.render();
  }

  // ---------------------------------------------------------------- report drawer

  async function openReport(card) {
    const d = $("drawer");
    clear(d);
    const body = el("div", { class: "db msg", text: "Loading the report…" });
    const copy = button("Copy as Markdown", { class: "btn ghost sm" }, "copy");
    const close = el("button", { class: "btn ghost icon-only", type: "button", "aria-label": "Close the report" }, icon("x"));
    close.addEventListener("click", closeDrawer);
    d.append(el("div", { class: "dh" }, icon("doc"), el("span", { class: "grow", text: "Report" }), copy, close), body);
    d.hidden = false;
    try {
      const res = await fetch("/api/runs/" + card.runId + "/report");
      if (res.status === 401) throw handleUnauthorized();
      const text = await res.text();
      if (!res.ok) throw new Error("no report yet");
      clear(body);
      body.append(markdown(text));
      copy.addEventListener("click", () => copyText(text, copy));
    } catch (e) {
      body.textContent = e.message;
    }
    close.focus();
  }

  function closeDrawer() {
    $("drawer").hidden = true;
  }

  // ---------------------------------------------------------------- modals

  const modalStack = [];
  const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

  function openModal(title, content, actions, small, opts) {
    const o = opts || {};
    const root = $("modal-root");
    const prev = document.activeElement;
    const x = el("button", { class: "btn ghost icon-only", type: "button", "aria-label": "Close" }, icon("x"));
    const box = el("div", { class: "card modal" + (small ? " small" : ""), role: "dialog", "aria-modal": "true", "aria-label": title },
      el("div", { class: "mh" }, el("h3", { text: title }), x), el("div", { class: "mb" }, content));
    const foot = el("div", { class: "mf" }, ...actions);
    box.append(foot);
    const scrim = el("div", { class: "scrim" }, box);
    const entry = { box, scrim };
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      const idx = modalStack.indexOf(entry);
      if (idx >= 0) modalStack.splice(idx, 1);
      scrim.remove();
      document.removeEventListener("keydown", onKey, true);
      if (o.onClose) o.onClose();
      if (prev && prev.focus && document.contains(prev)) prev.focus();
    };
    const onKey = (ev) => {
      if (modalStack[modalStack.length - 1] !== entry) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
        return;
      }
      if (ev.key === "Tab") {
        const items = [...box.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
        if (!items.length) { ev.preventDefault(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        if (ev.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
          ev.preventDefault();
          first.focus();
        }
      }
    };
    x.addEventListener("click", close);
    scrim.addEventListener("mousedown", (ev) => { if (ev.target === scrim) close(); });
    document.addEventListener("keydown", onKey, true);
    modalStack.push(entry);
    root.append(scrim);
    const first = o.initialFocus || box.querySelector("input:not(:disabled), textarea:not(:disabled), select:not(:disabled)") || foot.lastChild || x;
    if (first && first.focus) first.focus();
    return { close, box, foot };
  }

  function confirmModal(title, text, ok, danger) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
      const yes = button(ok, { class: "btn " + (danger ? "danger" : "primary") });
      const no = button("Cancel");
      const m = openModal(title, el("p", { class: "muted", text }), [no, yes], true, {
        initialFocus: danger ? no : yes,
        onClose: () => finish(false),
      });
      no.addEventListener("click", () => { m.close(); finish(false); });
      yes.addEventListener("click", () => { m.close(); finish(true); });
    });
  }

  function promptModal(title, label, value) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
      const input = el("input", { class: "input", type: "text", value: value || "", "aria-label": label });
      const yes = button("Save", { class: "btn primary" });
      const no = button("Cancel");
      const m = openModal(title, el("label", { class: "q" }, el("span", { class: "help", text: label }), input), [no, yes], true, {
        initialFocus: input,
        onClose: () => finish(null),
      });
      input.select();
      const done = () => { const v = input.value.trim() || null; m.close(); finish(v); };
      input.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); done(); } });
      no.addEventListener("click", () => { m.close(); finish(null); });
      yes.addEventListener("click", done);
    });
  }

  // Add a project: link a folder, clone, or create an Astro site. Clone and create first show the exact command the
  // server would run; it runs only after "Clone project" / "Create project".
  function addProjectModal(kind) {
    const optsBox = el("div", { class: "opts", role: "radiogroup", "aria-label": "How to add it" });
    wireRovingKeys(optsBox, 'button[role="radio"]', "both", true);
    const form = el("div", { class: "field-row" });
    const extra = el("div");
    const msg = el("div", { class: "validate" });
    const go = button("", { class: "btn primary" });
    const cancel = button("Cancel");
    let timer = null;
    let valSeq = 0;
    const m = openModal("Add a project", el("div", { class: "steps" }, optsBox, form, extra, msg), [cancel, go], false, {
      onClose: () => { if (timer) { clearTimeout(timer); timer = null; } valSeq += 1; },
    });
    cancel.addEventListener("click", m.close);
    const OPTS = [["link", "folder", "Link a folder", "Any project folder already on this computer."],
      ["clone", "download", "Clone from Git", "Copy a repository from a URL into projects/."],
      ["create", "spark", "New project", "Start fresh with Astro, Next.js, Vite, or blank HTML/JS."]];
    const TEMPLATES = [
      ["astro", "Astro (Best supported)", "Fast content & web sites with full checks and live preview."],
      ["nextjs", "Next.js", "React App Router with TypeScript, ESLint, and live preview."],
      ["vite", "Vite + React", "Fast React + TypeScript SPA with live preview."],
      ["blank", "Blank HTML / JS", "Zero downloads — ready to build in under 1 second."],
    ];
    let plan = null;
    let template = "astro";
    let addChecks = false;
    const show = (k) => {
      if (timer) { clearTimeout(timer); timer = null; }
      valSeq += 1;
      kind = k;
      plan = null;
      addChecks = false;
      go.disabled = false;
      clear(optsBox); clear(form); clear(extra);
      msg.textContent = "";
      msg.className = "validate";
      for (const [id, ic, h, d] of OPTS) {
        const b = el("button", { class: "opt" + (id === k ? " on" : ""), type: "button", role: "radio", "aria-checked": String(id === k) },
          el("span", { class: "oi" }, icon(ic)), el("span", { class: "h", text: h }), el("span", { class: "d", text: d }));
        b.addEventListener("click", () => show(id));
        optsBox.append(b);
      }
      clear(go);
      if (k === "link") {
        const path = el("input", { class: "input mono", type: "text", placeholder: "choose a folder or paste its path", spellcheck: "false", "aria-label": "Folder path" });
        const browse = button("Browse…", { class: "btn" }, "folder");
        form.append(path, browse);
        go.append(icon("link", "sm"), document.createTextNode("Link folder"));
        const validatePath = async () => {
          const seq = ++valSeq;
          clear(extra);
          addChecks = false;
          if (!path.value.trim()) { msg.textContent = ""; return; }
          try {
            const s = await post("/api/projects/validate", { path: path.value.trim() });
            if (seq !== valSeq || kind !== "link") return;
            const hasChecksFix = (s.fixes || []).some((f) => f.id === "checks");
            const notGit = !s.git && s.error && /not a git repository/i.test(s.error);
            if (hasChecksFix) {
              addChecks = true;
              msg.className = "validate ok";
              msg.textContent = "✓ " + s.display + " · branch " + s.branch + " · checks detected (will be enabled automatically)";
            } else if (notGit) {
              msg.className = "validate bad";
              msg.textContent = "✕ " + s.error;
              const initBtn = button("Initialize Git & link", { class: "btn sm primary" }, "branch");
              initBtn.addEventListener("click", async () => {
                initBtn.disabled = true;
                try {
                  const r = await postConfirmable("/api/projects/init-git", { path: path.value.trim() });
                  if (r.confirm) {
                    clear(extra);
                    const confirmInit = button("Run git init & link", { class: "btn sm primary" }, "check");
                    extra.append(el("div", { class: "cmd" }, el("div", { class: "help", text: "In " + r.confirm.target + " this runs:" }),
                      el("div", { class: "mono", text: r.confirm.command }), el("div", { class: "row" }, confirmInit)));
                    confirmInit.addEventListener("click", async () => {
                      confirmInit.disabled = true;
                      try {
                        await post("/api/projects/init-git", { path: path.value.trim(), confirm: true });
                        const p = await post("/api/projects/link", { path: path.value.trim(), addChecks: true });
                        await chooseProject(p.name);
                        m.close();
                      } catch (err) { msg.className = "validate bad"; msg.textContent = err.message; confirmInit.disabled = false; }
                    });
                  }
                } catch (err) { msg.className = "validate bad"; msg.textContent = err.message; initBtn.disabled = false; }
              });
              extra.append(el("div", { class: "row" }, initBtn));
            } else {
              msg.className = "validate " + (s.error ? "bad" : "ok");
              msg.textContent = s.error ? "✕ " + s.error : "✓ " + projectLine(s);
            }
          } catch (e) {
            if (seq !== valSeq || kind !== "link") return;
            msg.className = "validate bad";
            msg.textContent = e.message;
          }
        };
        browse.addEventListener("click", async () => {
          browse.disabled = true;
          clear(browse);
          browse.append(icon("folder", "sm"), document.createTextNode("Opening…"));
          try {
            const r = await post("/api/projects/pick", {});
            if (r.path) { path.value = r.path; await validatePath(); }
          } catch (e) { msg.className = "validate bad"; msg.textContent = e.message; }
          clear(browse);
          browse.append(icon("folder", "sm"), document.createTextNode("Browse…"));
          browse.disabled = false;
        });
        path.addEventListener("input", () => { if (timer) clearTimeout(timer); timer = setTimeout(validatePath, 300); });
        path.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); if (!go.disabled) go.click(); }
        });
        go.onclick = async () => {
          go.disabled = true;
          try { const p = await post("/api/projects/link", { path: path.value.trim(), addChecks }); await chooseProject(p.name); m.close(); }
          catch (e) { msg.className = "validate bad"; msg.textContent = e.message; go.disabled = false; }
        };
        path.focus();
      } else {
        const url = k === "clone" ? el("input", { class: "input mono", type: "text", placeholder: "https://github.com/owner/repo.git", spellcheck: "false", "aria-label": "Git URL" }) : null;
        const name = el("input", { class: "input", type: "text", placeholder: k === "clone" ? "name (optional)" : "project name, e.g. my-app", spellcheck: "false", "aria-label": "Project name" });
        const tplGrid = k === "create" ? el("div", { class: "tpl-grid", role: "radiogroup", "aria-label": "Starter template" }) : null;
        if (tplGrid) wireRovingKeys(tplGrid, 'button[role="radio"]', "both", true);
        const paintTemplates = () => {
          if (!tplGrid) return;
          const hadFocusId = document.activeElement && tplGrid.contains(document.activeElement) ? document.activeElement.dataset.tpl : null;
          clear(tplGrid);
          for (const [id, label, desc] of TEMPLATES) {
            const on = template === id;
            const c = el("button", { class: "rc" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on), "data-tpl": id },
              el("span", { class: "h" }, el("span", { class: "radio" }), document.createTextNode(label)),
              el("span", { class: "d", text: desc }));
            c.addEventListener("click", () => { template = id; paintTemplates(); reset(); });
            tplGrid.append(c);
            if (hadFocusId === id) c.focus();
          }
        };
        if (url) form.append(url);
        form.append(name);
        if (tplGrid) { paintTemplates(); extra.append(tplGrid); }
        go.append(icon(k === "clone" ? "download" : "spark", "sm"), document.createTextNode("Continue"));
        const reset = () => {
          if (plan) {
            plan = null;
            clear(extra);
            if (tplGrid) extra.append(tplGrid);
            clear(go);
            go.append(icon(k === "clone" ? "download" : "spark", "sm"), document.createTextNode("Continue"));
          }
        };
        const submitOnEnter = (ev) => {
          if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); if (!go.disabled) go.click(); }
        };
        if (url) {
          url.addEventListener("input", reset);
          url.addEventListener("keydown", submitOnEnter);
        }
        name.addEventListener("input", reset);
        name.addEventListener("keydown", submitOnEnter);
        go.onclick = async () => {
          const body = k === "clone" ? { url: url.value.trim(), name: name.value.trim() } : { name: name.value.trim(), template };
          const path = "/api/projects/" + k;
          try {
            if (!plan) {
              const r = await postConfirmable(path, body);
              if (r.done) { await chooseProject(r.done.name); m.close(); return; }
              plan = r.confirm;
              clear(extra);
              if (tplGrid) extra.append(tplGrid);
              extra.append(el("div", { class: "cmd" }, el("div", { class: "help", text: "Before anything runs, this is exactly what will happen:" }),
                el("div", { class: "mono", text: plan.command }), el("div", { class: "help", text: "Into " + plan.target + "." + (k === "clone" ? " It downloads code from the internet." : template === "blank" ? " Ready immediately — nothing is downloaded." : " Downloads and installs the starter template.") })));
              clear(go);
              go.append(icon(k === "clone" ? "download" : "spark", "sm"), document.createTextNode(k === "clone" ? "Clone project" : "Create project"));
              return;
            }
            go.disabled = true;
            msg.className = "validate";
            clear(msg);
            msg.append(latticeLoader({ label: template === "blank" ? "Creating project…" : "Working… this can take a minute.", size: "sm", timer: true }).node);
            const p = await post(path, Object.assign({}, body, { confirm: true }));
            await chooseProject(p.name);
            m.close();
          } catch (e) { msg.className = "validate bad"; msg.textContent = e.message; go.disabled = false; }
        };
        (url || name).focus();
      }
    };
    show(kind || "link");
  }

  // ---------------------------------------------------------------- projects (Build mode)

  function projectLine(s) {
    const parts = [s.display, "branch " + s.branch, s.clean ? "clean" : "uncommitted changes"];
    parts.push(s.stack ? s.stack + (s.version ? " " + s.version : "") : "no known stack");
    return parts.join(" · ");
  }

  async function loadProjects() {
    try { app.projects = (app.state && app.state.configured) ? await get("/api/projects") : []; } catch (e) { app.projects = []; }
    const pick = $("project-picker");
    const want = pick.value || (function () { try { return localStorage.getItem("harness.project") || ""; } catch (e) { return ""; } })();
    clear(pick);
    if (!app.projects.length) pick.append(el("option", { value: "", text: "no projects yet" }));
    for (const p of app.projects) {
      const o = el("option", { value: p.name, text: p.name, title: p.error ? p.error : projectLine(p) });
      if (p.name === want) o.selected = true;
      pick.append(o);
    }
    syncComposer();
  }

  async function chooseProject(name) {
    try { localStorage.setItem("harness.project", name); } catch (e) { /* storage may be off */ }
    $("project-picker").value = "";
    await loadProjects();
    $("project-picker").value = name;
    if (app.mode !== "build") setMode("build");
    syncComposer();
    if (app.view === "home") renderHome();
  }

  // ---------------------------------------------------------------- LAN mode (the computer's banner)

  async function syncLan() {
    if (app.remote) return;
    let s;
    try { s = await get("/api/lan"); } catch (e) { return; }
    const b = $("lan-banner");
    const left = s.on ? (s.locked ? "locked after wrong codes: make a new one" : s.codeSecondsLeft > 0 ? Math.ceil(s.codeSecondsLeft / 60) + " min left" : "expired: make a new one") : "";
    const key = s.on ? [s.on, s.url, s.locked ? "locked" : s.code, left, s.devices].join("|") : "off";
    if (b.dataset.key === key) return;
    b.dataset.key = key;
    clear(b);
    b.hidden = !s.on;
    if (!s.on) return;
    const copyUrl = button("Copy URL", { class: "btn sm" }, "copy");
    copyUrl.addEventListener("click", () => copyText(s.url, copyUrl));
    const newCode = button("New code", { class: "btn sm" });
    newCode.addEventListener("click", async () => { await post("/api/lan/code", {}).catch(() => {}); syncLan(); });
    const stopIt = button("Stop sharing", { class: "btn sm danger" }, "stop");
    stopIt.addEventListener("click", async () => { await post("/api/lan/stop", {}).catch(() => {}); syncLan(); });
    b.append(icon("link", "sm"), el("strong", { text: "LAN mode is on." }), el("span", { text: "On a phone on this network open" }),
      el("span", { class: "mono", text: s.url }), el("span", { text: "and type" }), el("span", { class: "code", text: s.locked ? "——————" : s.code }),
      el("span", { class: "faint", text: "(" + left + ") · " + s.devices + " paired · trusted networks only" }), el("span", { class: "grow" }), copyUrl, newCode, stopIt);
  }

  // ---------------------------------------------------------------- settings

  function openSettings(tab) {
    if (tab) app.settingsTab = tab;
    showView("settings");
  }

  const TABS = [["models", "server", "Models"], ["runs", "sliders", "How runs work"], ["check", "shield", "Check setup"],
    ["appearance", "palette", "Appearance"], ["demo", "play", "Demo"], ["help", "q", "Help"]];
  const DOCS = "https://vb-harness.vandbruno.net";

  // Settings → Help: where to read more. Every link opens the documentation site in a new tab.
  function helpTab(body) {
    const link = (path, title, text) => el("a", { class: "card help-link", href: DOCS + path, target: "_blank", rel: "noopener noreferrer" },
      el("div", { class: "grow" }, el("div", { class: "name", text: title }), el("div", { class: "help", text })), icon("right", "sm"));
    const keys = el("div", { class: "card keys" },
      ...shortcuts().map(([k, what]) => el("div", { class: "key-row" }, el("span", { text: what }), el("kbd", { text: k }))));
    const docs = el("div", { class: "help-grid" });
    body.append(el("div", { class: "sec-title", text: "Keyboard shortcuts" }), keys,
      IS_MAC ? el("div", { class: "help", text: "On macOS, Option shortcuts work outside text boxes so typing accented characters stays intact." }) : null,
      el("div", { class: "sec-title", text: "Documentation · opens in a new tab" }), docs);
    docs.append(
      link("/start/build-a-website/", "Never coded? Build your own website", "From installing a model to previewing your site, step by step."),
      link("/start/the-app/", "Using the app", "Chat, Build, projects, Preview and reports."),
      link("/start/how-it-works/", "How it works", "What happens in a run, from plan to report."),
      link("/guides/phone/", "Use it from your phone (LAN mode)", "Start it with --lan, pair your phone with a code, and the precautions."),
      link("/guides/figma/", "Building from a Figma design", "Give a build your Figma file: the harness reads it with your Figma token."),
      link("/guides/troubleshooting/", "Troubleshooting", "What to do when a build will not start or a check fails."),
      link("/guides/configuration/", "Configuration", "Every setting in config.json, for Advanced configuration."),
      link("/", "All documentation", "The full site, with the cookbook and the design decisions."));
  }

  // How runs work → Advanced configuration: the whole config.json, for the settings the tabs above do not cover.
  // The server checks it with the harness's own config rules and writes nothing that is not valid.
  async function advancedConfig(body) {
    let savedText = "";
    try { savedText = (await get("/api/config")).text || ""; }
    catch (e) {
      body.append(el("details", { class: "adv" }, el("summary", { text: "Advanced configuration" }),
        el("div", { class: "error-text", text: "Could not load config.json: " + e.message })));
      return;
    }
    if (!savedText) return;
    const area = el("textarea", { class: "config-text", rows: "22", spellcheck: "false", "aria-label": "config.json" });
    area.value = savedText;
    const statusNote = el("div", { class: "help" });
    const save = button("Save configuration", { class: "btn primary sm" }, "check");
    const undo = button("Undo changes", { class: "btn ghost sm" });
    save.addEventListener("click", async () => {
      save.disabled = true;
      statusNote.className = "help";
      statusNote.textContent = "Checking…";
      try {
        const res = await post("/api/config", { text: area.value });
        if (res && Array.isArray(res.modes)) app.settingsModes = res.modes;
        savedText = area.value;
        await loadState();
        await loadProjects();
        statusNote.className = "help";
        statusNote.textContent = "Saved. The harness checked it and it is valid.";
      } catch (e) {
        statusNote.className = "error-text";
        statusNote.textContent = "Not saved: " + e.message;
      }
      save.disabled = false;
    });
    undo.addEventListener("click", () => { area.value = savedText; statusNote.className = "help"; statusNote.textContent = ""; });
    body.append(el("details", { class: "adv" }, el("summary", { text: "Advanced configuration" }),
      el("div", { class: "help", text: "Every setting in config.json: model profiles and limits, roles, stacks and their checks, review, commits and more. Nothing is saved unless it is valid. See Help → Configuration for what each setting does." }),
      area, el("div", { class: "row" }, save, undo), statusNote));
  }

  function renderSettings() {
    const s = $("settings");
    clear(s);
    if (app.remote) {
      s.append(el("div", { class: "settings" }, el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("sliders")),
        el("div", { class: "grow" }, el("div", { class: "name", text: "Settings live on the computer" }),
          el("div", { class: "url", text: "Models, projects, how runs work and the look are changed on the computer running the harness. From here you can chat, build, answer, steer, stop and resume." }))))));
      return;
    }
    const page = el("div", { class: "settings" });
    const tabs = el("div", { class: "tabs", role: "tablist" });
    wireRovingKeys(tabs, 'button[role="tab"]', "horizontal", false);
    tabs.addEventListener("keydown", (ev) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) app.focusSettingsTab = true;
    });
    let activeTab = null;
    for (const [id, ic, label] of TABS) {
      const on = app.settingsTab === id;
      const b = el("button", { class: "tab" + (on ? " on" : ""), type: "button", role: "tab", "aria-selected": String(on), tabindex: on ? "0" : "-1" }, icon(ic, "sm"), document.createTextNode(label));
      b.addEventListener("click", () => { discardPreview(); app.settingsTab = id; renderSettings(); });
      if (on) activeTab = b;
      tabs.append(b);
    }
    const body = el("div", { class: "steps" });
    page.append(tabs, body);
    s.append(page);
    if (app.focusSettingsTab && activeTab) { app.focusSettingsTab = false; activeTab.focus(); }
    const runs = async (b) => { await runsTab(b); await advancedConfig(b); };
    const render = { models: modelsTab, runs, check: checkTab, appearance: appearanceTab, demo: demoTab, help: helpTab }[app.settingsTab] || modelsTab;
    render(body);
  }

  function output(card, text) {
    let pre = card.querySelector("pre");
    if (!pre) { pre = el("pre"); card.append(pre); }
    pre.textContent = text;
  }

  function providerState(p) {
    if (p.up && p.models.length) return { text: "Running · " + p.models.length + " model" + (p.models.length === 1 ? "" : "s"), cls: "ok" };
    if (p.up) return { text: p.error || "Running, no model", cls: "plain" };
    if (p.cli) return { text: "Server stopped", cls: "plain" };
    return { text: "Not installed", cls: "plain" };
  }

  async function modelsTab(body) {
    body.append(el("div", { class: "card prov" }, latticeLoader({ label: "Looking for model servers on this computer…", size: "sm" }).node));
    let found = [], s = { configured: false };
    try { [found, s] = await Promise.all([get("/api/providers"), get("/api/settings")]); }
    catch (e) { clear(body); body.append(el("div", { class: "error-text", text: e.message })); return; }
    clear(body);
    body.append(el("div", { class: "sec-title", text: "In use" }));
    if (s.configured) {
      const first = s.profiles.find((p) => p.profile === s.first) || s.profiles[0];
      const card = el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon ok" }, icon("check")),
        el("div", { class: "grow" }, el("div", { class: "name", text: first ? first.model : "model" }),
          el("div", { class: "url", text: (first ? first.profile + " · " + first.baseUrl : "") + (s.second ? " · writes the code" : " · used for every step") })),
        el("span", { class: "badge ok", text: "Set up" })));
      if (app.probed && app.probed.status === "probing") {
        card.append(latticeLoader({ label: "Checking what " + app.probed.model + " can do…", size: "sm", timer: true }).node);
      } else if (app.probed && app.probed.status === "error") {
        card.append(el("div", { class: "error-text", text: "Could not check " + (app.probed.model || "the model") + ": " + (app.probed.error || "unreachable") }));
      } else if (app.probed && app.probed.summary) {
        // "16K context, JSON mode: yes, tools: no, thinking can be turned off" as chips
        card.append(el("div", { class: "help", text: (app.probed.second ? "Planning and review now use " : "Checked ") + app.probed.model + ":" }),
          el("div", { class: "row" }, ...app.probed.summary.split(", ").map((part) => el("span", { class: "cap" + (/: no|cannot/.test(part) ? "" : " ok"), text: part }))));
      }
      const pick = el("select", { class: "select", "aria-label": "Model for planning and review" });
      pick.append(el("option", { value: "", text: "the same model" }));
      for (const p of s.profiles) if (p.profile !== s.first) pick.append(el("option", { value: p.profile, text: p.profile + " · " + p.model }));
      pick.value = s.second || "";
      pick.addEventListener("change", () => saveSettings(card, { second: pick.value || null }));
      card.append(el("div", { class: "field-row" }, el("span", { class: "muted", text: "Planning and review use" }), pick,
        el("span", { class: "help", text: "A bigger model often plans and reviews better. Add one with Plan & review below." })));
      body.append(card);
    } else {
      body.append(el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("server")),
        el("div", { class: "grow" }, el("div", { class: "name", text: "No model set up yet" }), el("div", { class: "url", text: "Choose Use on a model below. The harness checks what it can do and tells you in plain words." })))));
    }
    const scan = button("Scan again", { class: "btn ghost sm" }, "spark");
    scan.addEventListener("click", () => renderSettings());
    body.append(el("div", { class: "sec-head" }, el("div", { class: "sec-title", text: "Found on this computer" }), scan));
    for (const p of found) body.append(providerCard(p, s.configured));
    if (!found.some((p) => p.up || p.cli)) {
      body.append(el("div", { class: "card prov" }, el("div", { class: "name", text: "Nothing found on this computer" }),
        el("div", { class: "help", text: "Install one of these, start it, then click Scan again: it shows up here by itself." }),
        el("div", { class: "row" }, el("a", { href: "https://lmstudio.ai/", target: "_blank", rel: "noopener noreferrer", text: "LM Studio (lmstudio.ai)" }),
          el("a", { href: "https://ollama.com/download", target: "_blank", rel: "noopener noreferrer", text: "Ollama (ollama.com)" })),
        el("div", { class: "help", text: "New to this? Easiest path: install LM Studio, download a coding model in its Discover tab (the models come from Hugging Face; pick one that fits your computer's memory), then start its server in the Developer tab. The videos show every step: pick either." }),
        el("div", { class: "row" }, el("a", { href: "https://www.youtube.com/watch?v=396Xg5ZSL80", target: "_blank", rel: "noopener noreferrer", text: "Video: quick LM Studio setup" }),
          el("a", { href: "https://www.youtube.com/watch?v=UngVdAsQEiU", target: "_blank", rel: "noopener noreferrer", text: "Video: Web Dev Simplified on local AI" }),
          el("a", { href: "https://huggingface.co/models?library=gguf&sort=trending", target: "_blank", rel: "noopener noreferrer", text: "Browse models on Hugging Face" }))));
    }
    body.append(customCard(s.configured));
    if (s.figma) {
      const ok = !!s.figma.set;
      body.append(el("div", { class: "sec-title", text: "Design links" }),
        el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" + (ok ? " ok" : "") }, icon(ok ? "check" : "link")),
          el("div", { class: "grow" }, el("div", { class: "name", text: "Figma" }),
            el("div", { class: "url", text: ok ? "Reading pasted Figma frame links using " + s.figma.env + "." : "Set the " + s.figma.env + " environment variable to a read-only Figma token before starting VB Harness, then paste any frame link in Chat or Build." })),
          el("span", { class: "badge " + (ok ? "ok" : "plain"), text: ok ? "Connected" : "Not set" }))));
    }
  }

  function modelButtons(kind, model, card, extra, configured) {
    const group = el("span", { class: "row" });
    const use = button("Use", { class: "btn sm primary", title: "Use " + model + " for everything" });
    use.addEventListener("click", () => useModel(kind, model, card, extra, false, use));
    group.append(use);
    if (configured) {
      const second = button("Plan & review", { class: "btn sm ghost", title: "Use " + model + " for the planner and reviewers" });
      second.addEventListener("click", () => useModel(kind, model, card, extra, true, second));
      group.append(second);
    }
    return group;
  }

  async function useModel(kind, model, card, extra, second, b) {
    b.disabled = true;
    try {
      const r = await post("/api/providers/use", Object.assign({ kind, model, async: true }, extra || {}, second ? { as: "second" } : {}));
      app.probed = r;
      if (r.status === "probing") pollProbe();
      await loadState();
      await loadProjects();
      if (app.view === "settings") renderSettings();
    } catch (e) { output(card, e.message); }
    b.disabled = false;
  }

  function actionButton(p, action, label, card, model, after, opts) {
    const b = button(label, { class: "btn sm" });
    b.addEventListener("click", async () => {
      b.disabled = true;
      const prev = card.querySelector(".ll-status");
      if (prev) prev.remove();
      const ll = latticeLoader({ label: label + "…", size: "sm", timer: true, cls: "ll-status" });
      card.append(ll.node);
      try {
        const r = await post("/api/providers/action", { kind: p.kind, action, model });
        ll.setStatus(r.ok ? "done" : "error", r.ok ? "Done" : "Failed");
        if (!r.ok || !(opts && opts.quietOnOk)) output(card, (r.ok ? "Done" : "Failed") + "\n" + r.output);
        if (after) after(r);
      } catch (e) {
        ll.setStatus("error", "Failed");
        output(card, e.message);
      }
      b.disabled = false;
    });
    return b;
  }

  const PROVIDER_LINKS = {
    lmstudio: ["https://lmstudio.ai/", "Download LM Studio (lmstudio.ai)"],
    ollama: ["https://ollama.com/download", "Download Ollama (ollama.com)"],
  };

  function providerCard(p, configured) {
    const st = providerState(p);
    const card = el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("server")),
      el("div", { class: "grow" }, el("div", { class: "name", text: p.label }), el("div", { class: "url", text: p.baseUrl })),
      el("span", { class: "badge " + st.cls, text: st.text })));
    for (const m of p.models) card.append(el("div", { class: "model-row" }, el("span", { class: "grow" }, el("strong", { text: m })), modelButtons(p.kind, m, card, null, configured)));
    if (p.kind === "lmstudio" && p.cli) {
      const tools = el("div", { class: "row" });
      if (!p.up) tools.append(actionButton(p, "server_start", "Start LM Studio's server", card, null, () => renderSettings()));
      if (p.up) tools.append(actionButton(p, "unload_all", "Unload all (free RAM)", card, null, () => renderSettings()));
      tools.append(actionButton(p, "ls", "Show downloaded models", card, null, (r) => {
        const old = card.querySelector(".dl-models");
        if (old) old.remove();
        const list = el("div", { class: "dl-models" });
        const keys = r.models || [];
        if (!keys.length) {
          list.append(el("div", { class: "help", text: "No downloaded chat models found in LM Studio yet. Download one in LM Studio's Discover tab, then click Show downloaded models again." }));
        } else {
          for (const key of keys) {
            const loadBtn = button("Load", { class: "btn sm", title: "Unload other models to save RAM, then load " + key });
            loadBtn.addEventListener("click", async () => {
              loadBtn.disabled = true;
              const prev = card.querySelector(".ll-status");
              if (prev) prev.remove();
              const ll = latticeLoader({ label: "Unloading other models…", size: "sm", timer: true, cls: "ll-status" });
              card.append(ll.node);
              try {
                await post("/api/providers/action", { kind: "lmstudio", action: "unload_all" }).catch(() => {});
                ll.setLabel("Loading " + key + "…");
                const ld = await post("/api/providers/action", { kind: "lmstudio", action: "load", model: key });
                ll.setStatus(ld.ok ? "done" : "error", ld.ok ? "Loaded " + key : "Failed");
                if (!ld.ok) output(card, ld.output);
                else renderSettings();
              } catch (e) { ll.setStatus("error", "Failed"); output(card, e.message); }
              loadBtn.disabled = false;
            });
            list.append(el("div", { class: "model-row" }, el("span", { class: "grow" }, el("strong", { text: key })), loadBtn));
          }
        }
        card.append(list);
      }, { quietOnOk: true }));
      card.append(tools);
    }
    if (p.kind === "ollama" && p.cli) {
      const name = el("input", { class: "input", type: "text", placeholder: "model to pull, e.g. name:tag", spellcheck: "false", "aria-label": "Model to pull" });
      const pull = button("Pull", { class: "btn sm" }, "download");
      const runPull = async () => {
        pull.disabled = true;
        output(card, "Pulling " + name.value + "… this can take a while.");
        try {
          const r = await post("/api/providers/action", { kind: "ollama", action: "pull", model: name.value.trim() });
          output(card, (r.ok ? "Done" : "Failed") + "\n" + r.output);
          renderSettings();
        } catch (e) { output(card, e.message); }
        pull.disabled = false;
      };
      pull.addEventListener("click", runPull);
      name.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); if (!pull.disabled) runPull(); }
      });
      card.append(el("div", { class: "field-row" }, name, pull));
    }
    if (!p.up && !p.cli) {
      const link = PROVIDER_LINKS[p.kind];
      card.append(el("div", { class: "row" },
        el("span", { class: "help", text: "Install it, start it, then click Scan again." }),
        link ? el("a", { href: link[0], target: "_blank", rel: "noopener noreferrer", text: link[1] }) : null));
    }
    return card;
  }

  function customCard(configured) {
    const card = el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("link")),
      el("div", { class: "grow" }, el("div", { class: "name", text: "Another server" }), el("div", { class: "url", text: "Any OpenAI-compatible server, on this computer or hosted" }))));
    const url = el("input", { class: "input mono", type: "text", placeholder: "http://127.0.0.1:8080/v1", spellcheck: "false", "aria-label": "Server URL" });
    const key = el("input", { class: "input", type: "text", placeholder: "Key: name of an env var (optional)", spellcheck: "false", "aria-label": "Name of the environment variable with the key" });
    const probe = button("Find models", { class: "btn sm" });
    const check8080 = button("Check localhost:8080", { class: "btn ghost sm" }, "link");
    const models = el("div", { class: "steps" });
    const runProbe = async () => {
      clear(models);
      output(card, "Asking the server for its models…");
      try {
        const p = await post("/api/providers/custom", { baseUrl: url.value.trim(), keyEnv: key.value.trim() });
        output(card, p.up ? p.models.length + " model(s) found" : p.error);
        for (const m of p.models) models.append(el("div", { class: "model-row" }, el("span", { class: "grow" }, el("strong", { text: m })),
          modelButtons("custom", m, card, { baseUrl: url.value.trim(), keyEnv: key.value.trim() }, configured)));
      } catch (e) { output(card, e.message); }
    };
    const submitCustom = (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); runProbe(); } };
    url.addEventListener("keydown", submitCustom);
    key.addEventListener("keydown", submitCustom);
    probe.addEventListener("click", runProbe);
    check8080.addEventListener("click", () => { url.value = "http://127.0.0.1:8080/v1"; runProbe(); });
    card.append(el("div", { class: "field-row" }, url, key, probe, check8080), models,
      el("div", { class: "help", text: "Never paste a key here, only the name of the environment variable that holds it." }));
    return card;
  }

  async function runsTab(body) {
    let s;
    try { s = await get("/api/settings"); } catch (e) { body.append(el("div", { class: "error-text", text: e.message })); return; }
    if (s && Array.isArray(s.modes)) app.settingsModes = s.modes;
    if (!s.configured) {
      const go = button("Go to Models", { class: "btn primary sm" }, "server");
      go.addEventListener("click", () => openSettings("models"));
      body.append(el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("sliders")),
        el("div", { class: "grow" }, el("div", { class: "name", text: "Set up a model first" }),
          el("div", { class: "url", text: "Once a local or custom model is connected, you can choose how careful builds are and switch between Pipeline and Agent mode here." })), go)));
      return;
    }
    const holder = el("div", { class: "steps" });
    body.append(el("div", { class: "sec-title", text: "How careful" }));
    const modes = el("div", { class: "radio-cards", role: "radiogroup", "aria-label": "How careful" });
    wireRovingKeys(modes, 'button[role="radio"]', "both", false);
    for (const m of s.modes) {
      const on = s.mode === m.id;
      const card = el("button", { class: "rc" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on) },
        el("span", { class: "h" }, el("span", { class: "radio" }), document.createTextNode(m.label), m.id === "balanced" ? el("span", { class: "badge run", text: "Recommended" }) : null),
        el("span", { class: "d", text: m.text.charAt(0).toUpperCase() + m.text.slice(1) + "." }));
      card.addEventListener("click", () => saveSettings(holder, { mode: m.id }));
      modes.append(card);
    }
    body.append(modes);
    if (!s.modes.some((m) => m.id === s.mode)) body.append(el("div", { class: "help", text: "Custom settings (review " + s.review + "): choosing one of these replaces them." }));
    body.append(el("div", { class: "sec-title", text: "Way of working" }));
    const ways = el("div", { class: "radio-cards", role: "radiogroup", "aria-label": "Way of working" });
    wireRovingKeys(ways, 'button[role="radio"]', "both", false);
    for (const [id, name, text] of [["pipeline", "Pipeline", "One structured answer per step. Fast, and the safest choice for small models."],
      ["agent", "Agent", "An agent reads, edits and runs the checks itself; the harness checks its work. Slower, more thorough, and you can send it notes."]]) {
      const on = s.runMode === id;
      const card = el("button", { class: "rc" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on) },
        el("span", { class: "h" }, el("span", { class: "radio" }), document.createTextNode(name)), el("span", { class: "d", text }));
      card.addEventListener("click", () => saveSettings(holder, { runMode: id }));
      ways.append(card);
    }
    body.append(ways, holder);
    body.append(el("div", { class: "sec-title", text: "Sending messages" }));
    const sendKey = el("div", { class: "radio-cards", role: "radiogroup", "aria-label": "Sending messages" });
    wireRovingKeys(sendKey, 'button[role="radio"]', "both", false);
    for (const [onVal, name, text] of [[true, "Enter sends", "Press Enter to send, Shift+Enter for a new line. " + MOD_KEY + "+Enter always works too."],
      [false, MOD_KEY + "+Enter sends", "Press Enter for a new line and " + MOD_KEY + "+Enter to send."]]) {
      const on = enterToSend() === onVal;
      const card = el("button", { class: "rc" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on) },
        el("span", { class: "h" }, el("span", { class: "radio" }), document.createTextNode(name)), el("span", { class: "d", text }));
      card.addEventListener("click", () => { setEnterToSend(onVal); renderSettings(); });
      sendKey.append(card);
    }
    body.append(sendKey);
    if (!app.remote) {
      const prevList = el("div");
      const refreshPrev = button("Refresh", { class: "btn ghost sm" }, "refresh");
      refreshPrev.addEventListener("click", () => renderRunningPreviews(prevList));
      body.append(el("div", { class: "sec-head" }, el("div", { class: "sec-title", text: "Running previews" }), refreshPrev),
        el("div", { class: "card prov" }, prevList));
      await renderRunningPreviews(prevList);
    }
    await lanCard(body);
  }

  // Phone (LAN mode): start or stop sharing on this computer's private Wi-Fi address without restarting from the CLI.
  async function lanCard(body) {
    if (app.remote) return;
    let s = { on: false };
    try { s = await get("/api/lan"); } catch (e) { return; }
    body.append(el("div", { class: "sec-title", text: "Phone (LAN mode)" }));
    const card = el("div", { class: "card prov" });
    const msg = el("div", { class: "help" });
    if (s.on) {
      const copyUrl = button("Copy URL", { class: "btn sm" }, "copy");
      copyUrl.addEventListener("click", () => copyText(s.url, copyUrl));
      const newCode = button("New code", { class: "btn sm" });
      newCode.addEventListener("click", async () => { await post("/api/lan/code", {}).catch(() => {}); await syncLan(); renderSettings(); });
      const stopBtn = button("Stop sharing", { class: "btn sm danger" }, "stop");
      stopBtn.addEventListener("click", async () => { await post("/api/lan/stop", {}).catch(() => {}); await syncLan(); renderSettings(); });
      card.append(
        el("div", { class: "head" }, el("div", { class: "b-icon ok" }, icon("link")),
          el("div", { class: "grow" }, el("div", { class: "name", text: "Sharing on local Wi-Fi" }),
            el("div", { class: "url", text: "Open " + s.url + " on your phone and enter code " + (s.locked ? "——————" : s.code) + " (" + s.devices + " paired)." })),
          el("span", { class: "badge ok", text: "On" })),
        el("div", { class: "row" }, copyUrl, newCode, stopBtn));
    } else {
      let ipPick = null;
      if (Array.isArray(s.interfaces) && s.interfaces.length > 0) {
        ipPick = el("select", { class: "select lan-ip-select", "aria-label": "Network address" });
        for (const iface of s.interfaces) {
          const ipVal = typeof iface === "string" ? iface : iface.ip;
          const ipLabel = typeof iface === "string" ? iface : (iface.label || iface.ip);
          if (ipVal) ipPick.append(el("option", { value: ipVal, text: ipLabel }));
        }
      }
      const startBtn = button("Share on local Wi-Fi", { class: "btn sm primary" }, "link");
      startBtn.addEventListener("click", async () => {
        startBtn.disabled = true;
        msg.className = "help";
        msg.textContent = "Starting LAN mode…";
        try {
          const payload = ipPick && ipPick.value ? { ip: ipPick.value } : {};
          await post("/api/lan/start", payload);
          await syncLan();
          renderSettings();
        } catch (e) {
          msg.className = "error-text";
          msg.textContent = e.message;
          startBtn.disabled = false;
        }
      });
      card.append(
        el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("link")),
          el("div", { class: "grow" }, el("div", { class: "name", text: "Use from your phone" }),
            el("div", { class: "url", text: "Listen on your computer's private Wi-Fi address with a 6-digit pairing code. Only on a trusted home network; never saved." })),
          ipPick, startBtn),
        msg);
    }
    body.append(card);
  }

  async function saveSettings(box, change) {
    try {
      const res = await post("/api/settings", change);
      if (res && Array.isArray(res.modes)) app.settingsModes = res.modes;
      await loadState();
      renderSettings();
    } catch (e) { output(box, e.message); }
  }

  function checkTab(body) {
    const card = el("div", { class: "card prov" });
    const list = el("div");
    const run = button("Check setup", { class: "btn primary sm" }, "shield");
    const go = async () => {
      run.disabled = true;
      clear(list);
      list.append(latticeLoader({ label: "Checking setup…", size: "sm" }).node);
      try {
        const p = $("project-picker").value || "";
        const r = await get("/api/doctor" + (p ? "?project=" + encodeURIComponent(p) : ""));
        clear(list);
        for (const c of r.checks) {
          list.append(el("div", { class: "check-row" }, el("span", { class: c.ok ? "ok" : "no", text: c.ok ? "✓" : "✕" }),
            el("span", {}, el("strong", { text: c.area + " " }), document.createTextNode(c.detail)), !c.ok && c.fix ? el("span", { class: "fix", text: "→ " + c.fix }) : null));
        }
        const problems = r.checks.filter((c) => !c.ok).length;
        list.append(el("div", { class: "help", text: r.ready
          ? "Ready" + (r.project ? " to build in " + r.project : "; pick a project in Build to check it too") + "."
          : "Not ready: " + problems + " problem" + (problems === 1 ? "" : "s") + " to fix." }));
      } catch (e) { clear(list); list.append(el("div", { class: "error-text", text: e.message })); }
      run.disabled = false;
    };
    run.addEventListener("click", go);
    card.append(el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("shield")), el("div", { class: "grow" },
      el("div", { class: "name", text: "Every reason a build would not start" }),
      el("div", { class: "url", text: "Ruby, git, the config, each model server and, for the project picked in Build, the repository, its dependencies and its checks. Nothing is changed and no model writes anything." })), run), list);
    body.append(card);
    go();
  }

  function demoTab(body) {
    const go = button("Try the demo", { class: "btn primary sm" }, "play");
    go.addEventListener("click", () => runDemo(go));
    body.append(el("div", { class: "card prov" }, el("div", { class: "head" }, el("div", { class: "b-icon" }, icon("play")),
      el("div", { class: "grow" }, el("div", { class: "name", text: "Watch a whole build in 20 seconds" }),
        el("div", { class: "url", text: "A scripted model plans two tasks on a tiny sample project, its first edit fails the project's check, the fix passes, and the review runs. No model, nothing installed; it lives in demo/ next to the config." })), go)));
  }

  // Try the demo: a whole build of a bundled project by a scripted model, shown in a chat like any build.
  async function runDemo(b) {
    if (b) {
      b.disabled = true;
      const oldErr = b.parentNode && b.parentNode.querySelector(".demo-err");
      if (oldErr) oldErr.remove();
    }
    let createdChatId = null;
    try {
      app.chat = null;
      const chat = await ensureChat();
      createdChatId = chat.id;
      await post("/api/demo", { chat: chat.id });
      app.chat = await get("/api/chats/" + chat.id);
      showView("chat");
      renderTranscript();
      await refreshChats();
    } catch (e) {
      if (createdChatId) {
        await post("/api/chats/" + createdChatId + "/delete", {}).catch(() => {});
        if (app.chat && app.chat.id === createdChatId) app.chat = null;
        await refreshChats().catch(() => {});
        showView("home");
      }
      if (b) {
        b.disabled = false;
        if (b.parentNode) {
          const oldErr = b.parentNode.querySelector(".demo-err");
          if (oldErr) oldErr.remove();
          b.parentNode.append(el("div", { class: "error-text demo-err", text: e.message }));
        }
      }
    }
  }

  // ---------------------------------------------------------------- appearance (colours only)

  const COLORS = [["bg", "Background"], ["surface", "Cards"], ["text", "Text"], ["accent", "Accent"], ["success", "Done"], ["warn", "Needs you"], ["danger", "Problem"]];
  const PRESETS = {
    dark: [
      ["Dusk", { bg: "#16151c", surface: "#1d1c25", text: "#e8e6f0", accent: "#9a8cf2", success: "#86c9a8", warn: "#e3bb73", danger: "#e5939b" }],
      ["Midnight", { bg: "#121620", surface: "#182030", text: "#e4e9f2", accent: "#7fb0f0", success: "#7cc9b0", warn: "#e0b870", danger: "#e98f9a" }],
      ["Forest", { bg: "#131a17", surface: "#19221e", text: "#e3ebe6", accent: "#79c2b0", success: "#9bd1a0", warn: "#dcc07a", danger: "#e3968f" }],
      ["Ember", { bg: "#1b1614", surface: "#231d1a", text: "#efe7e2", accent: "#e8a27c", success: "#9cc9a0", warn: "#e6c06e", danger: "#ea8f8f" }],
    ],
    light: [
      ["Daylight", { bg: "#f6f5fa", surface: "#ffffff", text: "#25222e", accent: "#6553d6", success: "#286f50", warn: "#8c5a0c", danger: "#b84050" }],
      ["Paper", { bg: "#f7f3ec", surface: "#fffdf8", text: "#2b2620", accent: "#8a5a2b", success: "#3d6b3f", warn: "#86560c", danger: "#a8423a" }],
      ["Mist", { bg: "#f2f6f8", surface: "#ffffff", text: "#1f2a30", accent: "#2f6f9f", success: "#2a6e55", warn: "#86600f", danger: "#b0443f" }],
    ],
  };

  // The look on screen: dark or light.
  function shownLook() {
    const mode = document.documentElement.dataset.mode;
    if (mode === "dark" || mode === "light") return mode;
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }

  function luminance(hex) {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrast(a, b) {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  function onAccent(hex) {
    return contrast(hex, "#16151c") >= contrast(hex, "#ffffff") ? "#16151c" : "#ffffff";
  }

  // Live preview: the colours being edited go on <html> through the CSSOM (allowed by the CSP); saving or leaving
  // the tab removes them again, and /theme.css carries what was saved.
  function previewColors(colors) {
    const root = document.documentElement;
    for (const [k] of COLORS) root.style.setProperty("--" + k, colors[k]);
    root.style.setProperty("--on-accent", onAccent(colors.accent));
    app.preview = true;
  }
  function discardPreview() {
    if (!app.preview) return;
    const root = document.documentElement;
    for (const [k] of COLORS) root.style.removeProperty("--" + k);
    root.style.removeProperty("--on-accent");
    app.preview = null;
  }
  function reloadTheme() {
    return new Promise((resolve) => {
      const link = $("theme-css");
      const next = el("link", { rel: "stylesheet", href: "/theme.css?v=" + Date.now(), id: "theme-css" });
      next.addEventListener("load", () => resolve());
      next.addEventListener("error", () => resolve());
      link.replaceWith(next);
    });
  }

  async function saveAppearance(look) {
    app.appearance = await post("/api/appearance", look);
    document.documentElement.dataset.mode = app.appearance.mode;
    try { localStorage.setItem("harness.mode", app.appearance.mode); } catch (e) { /* storage may be off */ }
    await reloadTheme();
    discardPreview();
  }

  function appearanceTab(body) {
    const look = shownLook();
    const saved = app.appearance;
    const defaults = PRESETS[look][0][1];
    const current = Object.assign({}, defaults, saved[look] || {});
    let working = Object.assign({}, current);

    body.append(el("div", { class: "sec-title", text: "Mode" }));
    const modes = el("div", { class: "radio-cards", role: "radiogroup", "aria-label": "Mode" });
    wireRovingKeys(modes, 'button[role="radio"]', "both", false);
    for (const [id, ic, name, text] of [["system", "monitor", "System", "Follows your computer's light or dark setting."],
      ["dark", "moon", "Dark", "Always the dark look."], ["light", "sun", "Light", "Always the light look."]]) {
      const on = saved.mode === id;
      const card = el("button", { class: "rc" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on) },
        el("span", { class: "h" }, el("span", { class: "radio" }), icon(ic, "sm"), document.createTextNode(name)), el("span", { class: "d", text }));
      card.addEventListener("click", async () => {
        discardPreview();
        try { await saveAppearance(Object.assign({}, app.appearance, { mode: id })); } catch (e) { msg.textContent = e.message; }
        renderSettings();
      });
      modes.append(card);
    }
    body.append(modes);

    body.append(el("div", { class: "sec-title", text: "Colours of the " + look + " look" }));
    body.append(el("div", { class: "help", text: "You are editing the look on screen now. Switch the mode to " + (look === "dark" ? "Light" : "Dark") + " to change the other one. Only colours change; the font and the layout stay the same." }));
    const swatches = el("div", { class: "swatches", role: "radiogroup", "aria-label": "Presets" });
    wireRovingKeys(swatches, 'button[role="radio"]', "both", false);
    const fields = el("div", { class: "color-grid" });
    const check = el("div", { class: "contrast" });
    const msg = el("span", { class: "help", text: "Changes are saved as you make them." });
    const same = (a, b) => COLORS.every(([k]) => a[k] === b[k]);
    const save = () => saveColors(look, working, defaults, msg);
    const paint = (shouldPreview) => {
      if (shouldPreview !== false) previewColors(working);
      clear(swatches);
      for (const [name, colors] of PRESETS[look]) {
        const on = same(colors, working);
        const chips = el("span", { class: "chips" });
        for (const k of ["bg", "surface", "accent", "success", "warn", "danger"]) {
          const c = el("span");
          c.style.background = colors[k];
          chips.append(c);
        }
        const b = el("button", { class: "swatch" + (on ? " on" : ""), type: "button", role: "radio", "aria-checked": String(on) }, chips, el("span", { text: name + (name === PRESETS[look][0][0] ? " (default)" : "") }));
        b.addEventListener("click", () => { working = Object.assign({}, colors); paint(); save(); });
        swatches.append(b);
      }
      clear(fields);
      for (const [k, label] of COLORS) {
        const input = el("input", { type: "color", value: working[k], "aria-label": label });
        const hex = el("span", { class: "hex", text: working[k] });
        input.addEventListener("input", () => { working[k] = input.value.toLowerCase(); hex.textContent = working[k]; previewColors(working); syncCheck(); markSwatches(); });
        input.addEventListener("change", save);
        fields.append(el("label", { class: "color-field" }, input, el("span", { text: label }), hex));
      }
      syncCheck();
    };
    const markSwatches = () => {
      [...swatches.children].forEach((b, i) => { const on = same(PRESETS[look][i][1], working); b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); });
    };
    const syncCheck = () => {
      const r = contrast(working.text, working.bg);
      const rs = contrast(working.text, working.surface);
      const low = Math.min(r, rs);
      clear(check);
      check.className = "contrast " + (low >= 4.5 ? "ok" : "bad");
      check.append(icon(low >= 4.5 ? "check" : "x", "sm"), document.createTextNode("Text contrast " + low.toFixed(1) + ":1 " +
        (low >= 7 ? "(very easy to read)" : low >= 4.5 ? "(easy to read)" : "(hard to read: aim for at least 4.5:1)")));
    };
    const resetBtn = button("Back to default", { class: "btn ghost sm" });
    resetBtn.addEventListener("click", () => { working = Object.assign({}, defaults); paint(); save(); });
    body.append(swatches, fields, check, el("div", { class: "row" }, resetBtn, msg));
    paint(false);
  }

  // Appearance saves as you go: a preset, a reset, or a colour picker once it is let go.
  async function saveColors(look, working, defaults, msg) {
    const same = Object.keys(defaults).every((k) => defaults[k] === working[k]);
    try {
      await saveAppearance(Object.assign({}, app.appearance, { [look]: same ? {} : Object.assign({}, working) }));
      msg.textContent = "Saved.";
    } catch (e) { msg.textContent = e.message; }
  }

  // ---------------------------------------------------------------- drafts, wiring

  const draftKey = () => "harness.draft." + (app.chat ? app.chat.id : "new");
  function saveDraft() {
    try { localStorage.setItem(draftKey(), $("input").value); } catch (e) { /* storage may be off */ }
  }
  function loadDraft() {
    try { return localStorage.getItem(draftKey()) || ""; } catch (e) { return ""; }
  }

  function wire() {
    hydrateIcons(document);
    $("new-chat").addEventListener("click", newChat);
    document.addEventListener("keydown", shortcut);
    $("open-settings").addEventListener("click", () => (app.view === "settings" ? (app.chat ? showView("chat") : showView("home")) : openSettings()));
    $("model-status").addEventListener("click", () => openSettings("models"));
    $("send").addEventListener("click", () => { if (app.mode === "chat" && app.streamId) stop(); else send(); });
    $("stop").addEventListener("click", stop);
    $("composer").addEventListener("click", (ev) => {
      if (ev.target.closest("button, select, label, input, a")) return;
      if (!$("input").disabled) $("input").focus();
    });
    $("input").addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey || (enterToSend() && !ev.shiftKey && !ev.altKey))) {
        ev.preventDefault();
        send();
      }
    });
    $("input").addEventListener("input", () => { saveDraft(); autosize(); syncComposer(); });
    $("input").addEventListener("paste", (ev) => {
      const files = [...(ev.clipboardData ? ev.clipboardData.files : [])].filter((f) => f.type.startsWith("image/"));
      if (!files.length || !canSee()) return;
      ev.preventDefault();
      addPictures(files);
    });
    $("reads-picker").addEventListener("change", syncComposer);
    $("picture-add").addEventListener("click", () => {
      if (!canSee() || pictures.length >= PICTURES) return;
      $("picture-file").click();
    });
    $("picture-file").addEventListener("change", (ev) => { addPictures([...ev.target.files]); ev.target.value = ""; });
    $("file-add").addEventListener("click", () => $("doc-file").click());
    $("doc-file").addEventListener("change", (ev) => { addDocFiles([...ev.target.files]); ev.target.value = ""; });
    for (const b of document.querySelectorAll(".seg button")) b.addEventListener("click", () => setMode(b.dataset.mode));
    const segGroup = document.querySelector(".seg");
    if (segGroup) wireRovingKeys(segGroup, "button[data-mode]", "both", true);

    // Drag-and-drop images and .csv/.xlsx/.pdf files onto the composer.
    const composer = $("composer");
    let dragDepth = 0;
    const hasFiles = (ev) => ev.dataTransfer && [...(ev.dataTransfer.types || [])].includes("Files");
    composer.addEventListener("dragenter", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      dragDepth += 1;
      if (app.state && app.state.configured && app.mode !== "build") composer.classList.add("is-dragover");
    });
    composer.addEventListener("dragover", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = (app.state && app.state.configured && app.mode !== "build") ? "copy" : "none";
    });
    composer.addEventListener("dragleave", (ev) => {
      if (!hasFiles(ev)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) composer.classList.remove("is-dragover");
    });
    composer.addEventListener("drop", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      dragDepth = 0;
      composer.classList.remove("is-dragover");
      if (!(app.state && app.state.configured)) { note("Set up a model first before attaching files.", "server", false, true); return; }
      if (app.mode === "build") { note("Switch to Chat mode to attach images or files.", "chat", false, true); return; }
      const dropped = [...(ev.dataTransfer.files || [])];
      const imgFiles = dropped.filter((f) => /^image\/(png|jpeg|webp)$/i.test(f.type) || /\.(png|jpe?g|webp)$/i.test(f.name));
      const docFiles = dropped.filter((f) => /\.(csv|xlsx|pdf)$/i.test(f.name));
      if (!imgFiles.length && !docFiles.length) {
        note("Drop PNG/JPEG/WebP images or .csv, .xlsx, .pdf files.", "x", true, true);
        return;
      }
      if (imgFiles.length) {
        if (canSee()) addPictures(imgFiles);
        else note("This model cannot see pictures. Switch to a vision-capable model first.", "x", true, true);
      }
      if (docFiles.length) addDocFiles(docFiles);
    });

    $("model-picker").addEventListener("change", async () => {
      const m = currentModel();
      if (!m) return;
      if (!app.chat) {
        renderPicker();
        syncStatus();
        fetchContextMeter(true);
        return;
      }
      const prevModel = app.chat.model;
      try {
        app.chat = await post("/api/chats/" + app.chat.id + "/model", { profile: m.profile, model: m.model });
        renderPicker();
        syncStatus();
        renderTranscript();
        fetchContextMeter(true);
      } catch (e) {
        app.chat.model = prevModel;
        renderPicker();
        syncStatus();
        note("Could not switch model: " + e.message, "x", true, true);
      }
    });
    const chatMenuList = $("chat-menu-list");
    wireRovingKeys(chatMenuList, 'button[role="menuitem"]', "vertical", false);
    $("chat-menu").addEventListener("click", (ev) => {
      ev.stopPropagation();
      const opening = chatMenuList.hidden;
      chatMenuList.hidden = !opening;
      $("chat-menu").setAttribute("aria-expanded", String(opening));
      if (opening) {
        const first = chatMenuList.querySelector('button[role="menuitem"]:not(:disabled)');
        if (first) first.focus();
      }
    });
    $("effort-btn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      const menu = $("effort-menu");
      const opening = menu.hidden;
      if (opening) {
        renderEffortMenu();
        menu.hidden = false;
        $("effort-btn").setAttribute("aria-expanded", "true");
        $("effort-btn").setAttribute("data-on", "true");
        const slider = menu.querySelector(".pb-effort-track");
        if (slider) slider.focus();
      } else {
        closeEffortMenu();
      }
    });
    document.addEventListener("click", (ev) => {
      if (!$("chat-menu-list").contains(ev.target)) closeMenu();
      if (!$("effort-menu").contains(ev.target) && !$("effort-btn").contains(ev.target)) closeEffortMenu();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || modalStack.length) return;
      const inMenu = $("chat-menu-list").contains(document.activeElement);
      const inEffort = $("effort-menu").contains(document.activeElement);
      closeMenu(inMenu);
      closeEffortMenu(inEffort);
      if (!$("drawer").hidden) closeDrawer();
    });
    $("compact-chat").addEventListener("click", compactChat);
    $("clear-chat").addEventListener("click", clearChat);
    $("ctx-meter").addEventListener("click", compactChat);
    $("rename-chat").addEventListener("click", async () => {
      closeMenu();
      if (!app.chat) return;
      const title = await promptModal("Rename chat", "Title", app.chat.title);
      if (!title) return;
      try {
        app.chat = await post("/api/chats/" + app.chat.id + "/rename", { title });
        syncTop(false);
        await refreshChats();
      } catch (e) {
        note("Could not rename chat: " + e.message, "x", true, true);
      }
    });
    $("delete-chat").addEventListener("click", async () => {
      closeMenu();
      if (!app.chat) return;
      const c = (app.state.chats || []).find((x) => x.id === app.chat.id) || app.chat;
      await deleteChat(c);
    });
    $("project-picker").addEventListener("change", () => {
      try { localStorage.setItem("harness.project", $("project-picker").value); } catch (e) { /* storage may be off */ }
      syncComposer();
    });
    $("project-add").addEventListener("click", () => addProjectModal("link"));
    $("project-preview").addEventListener("click", () => { const p = project(); if (p) openPreview({ project: p.name }, p.name); });
    syncLan();
    setInterval(() => { if (!document.hidden) syncLan(); }, 15000);
    $("side-toggle").addEventListener("click", () => setSide(!$("app").classList.contains("side-open")));
    const setDesktopSide = (collapsed) => {
      $("app").classList.toggle("side-collapsed", collapsed);
      if ($("side-collapse")) $("side-collapse").setAttribute("aria-expanded", String(!collapsed));
      try { localStorage.setItem("harness.sideCollapsed", collapsed ? "1" : "0"); } catch (e) { /* storage may be off */ }
    };
    if ($("side-collapse")) {
      try { if (localStorage.getItem("harness.sideCollapsed") === "1") setDesktopSide(true); } catch (e) { /* storage may be off */ }
      $("side-collapse").addEventListener("click", () => setDesktopSide(!$("app").classList.contains("side-collapsed")));
    }
    $("side-scrim").addEventListener("click", () => setSide(false));
    $("chat-list").addEventListener("click", () => setSide(false));
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !modalStack.length) setSide(false); });
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => { if (app.view === "settings" && app.settingsTab === "appearance") renderSettings(); });
    const refreshActiveCards = () => {
      for (const card of app.builds.values()) if (card.es && document.contains(card.node)) card.render();
    };
    // Running cards: "updated … ago" and the elapsed time move on (skipped while tab is hidden).
    setInterval(() => { if (!document.hidden) refreshActiveCards(); }, 10000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) { syncLan(); refreshActiveCards(); }
    });
    setMode("chat");
  }

  wire();
  loadState()
    .then(async () => {
      await loadProjects();
      if (app.state.configured && app.state.chats.length) return openChat(app.state.chats[0].id);
      showView("home");
      return null;
    })
    .catch((e) => { $("status-text").textContent = e.message; $("status-dot").className = "dot bad"; });

  // Keyboard shortcuts (Settings → Help lists them). Ctrl+Shift+N belongs to the browser (a private window), so
  // new chat is Alt+N (Option+N on macOS).
  function shortcuts() {
    const alt = IS_MAC ? "Option" : "Alt";
    return [
      ["Ctrl+Shift+Space", "Switch to another chat"],
      [alt + "+N", "New chat"],
      [alt + "+M", "Chat or Build"],
      [alt + "+S", "Settings"],
      ["/", "Go to the text box"],
      [enterToSend() ? "Enter" : MOD_KEY + "+Enter", "Send message"],
      [enterToSend() ? "Shift+Enter" : "Enter", "New line"],
      ["/compact", "Compact the open chat"],
      ["/clear", "Clear the open chat"],
      ["Esc", "Close a dialog or the report"],
    ];
  }

  function shortcut(ev) {
    const typing = ev.target && (ev.target.tagName === "TEXTAREA" || ev.target.tagName === "INPUT" || ev.target.isContentEditable);
    const key = ev.key.toLowerCase();
    if (ev.ctrlKey && ev.shiftKey && (ev.code === "Space" || key === " ")) { ev.preventDefault(); chatSwitcher(); return; }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !(IS_MAC && typing)) {
      if (ev.code === "KeyN") { ev.preventDefault(); $("new-chat").click(); return; }
      if (ev.code === "KeyS") { ev.preventDefault(); $("open-settings").click(); return; }
      if (ev.code === "KeyM") {
        ev.preventDefault();
        const other = document.querySelector('.seg button[data-mode]:not(.on):not(:disabled)');
        if (other) other.click();
        return;
      }
    }
    if (!typing && key === "/" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) { ev.preventDefault(); $("input").focus(); }
  }

  // Ctrl+Shift+Space: type to filter the chats, ArrowUp/ArrowDown to move, Enter (or a click) opens one.
  function chatSwitcher() {
    if ($("modal-root").childElementCount) return;
    const chats = (app.state && app.state.chats) || [];
    const filter = el("input", { type: "text", class: "switch-filter", placeholder: "Type to find a chat…", "aria-label": "Find a chat",
      role: "combobox", "aria-autocomplete": "list", "aria-expanded": "true", "aria-controls": "switch-listbox" });
    const list = el("div", { class: "switch-list", id: "switch-listbox", role: "listbox" });
    let m = null;
    let hits = [];
    let activeIdx = 0;
    const open = (c) => { m.close(); openChat(c.id); };
    const syncActive = () => {
      const buttons = [...list.querySelectorAll('button[role="option"]')];
      buttons.forEach((b, i) => {
        const on = i === activeIdx;
        b.classList.toggle("first", on);
        b.setAttribute("aria-selected", String(on));
        if (on) {
          filter.setAttribute("aria-activedescendant", b.id);
          b.scrollIntoView({ block: "nearest" });
        }
      });
      if (!buttons.length) filter.removeAttribute("aria-activedescendant");
    };
    const paint = () => {
      clear(list);
      const q = filter.value.trim().toLowerCase();
      hits = chats.filter((c) => !q || c.title.toLowerCase().includes(q)).slice(0, 12);
      activeIdx = 0;
      if (!hits.length) {
        list.append(el("div", { class: "help", text: "No chat matches." }));
        filter.removeAttribute("aria-activedescendant");
        return;
      }
      hits.forEach((c, i) => {
        const b = el("button", { type: "button", id: "switch-opt-" + i, class: "chat-item" + (i === 0 ? " first" : ""), role: "option", "aria-selected": String(i === 0) },
          el("span", { class: "ic" }, icon(c.run ? "build" : "chat", "sm")), el("span", { class: "t", text: c.title }));
        b.addEventListener("mousemove", () => { if (activeIdx !== i) { activeIdx = i; syncActive(); } });
        b.addEventListener("click", () => open(c));
        list.append(b);
      });
      syncActive();
    };
    filter.addEventListener("input", paint);
    filter.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "ArrowDown") {
        if (!hits.length) return;
        ev.preventDefault();
        activeIdx = (activeIdx + 1) % hits.length;
        syncActive();
      } else if (ev.key === "ArrowUp") {
        if (!hits.length) return;
        ev.preventDefault();
        activeIdx = (activeIdx - 1 + hits.length) % hits.length;
        syncActive();
      } else if (ev.key === "Home") {
        if (!hits.length) return;
        ev.preventDefault();
        activeIdx = 0;
        syncActive();
      } else if (ev.key === "End") {
        if (!hits.length) return;
        ev.preventDefault();
        activeIdx = hits.length - 1;
        syncActive();
      } else if (ev.key === "Enter") {
        if (hits[activeIdx]) { ev.preventDefault(); open(hits[activeIdx]); }
      }
    });
    paint();
    m = openModal("Switch chat", el("div", { class: "switcher" }, filter, list), [], true, { initialFocus: filter });
  }
})();
