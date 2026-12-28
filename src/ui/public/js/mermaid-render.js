// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Pure-DOM / SVG Mermaid diagram renderer (zero external deps, DOM nodes only, CSP-safe presentation attributes).
// Supports flowchart/graph, sequenceDiagram, stateDiagram, erDiagram, mindmap, and timeline.

const NS = "http://www.w3.org/2000/svg";
const FONT = "Inter, system-ui, -apple-system, sans-serif";

const THEMES = {
  auto: {
    dark: { bg: "#14161b", node: "#1d2029", stroke: "#3b4256", accent: "#7c9cff", accentSoft: "#252c44", text: "#f2f4f8", muted: "#9aa3b2", edge: "#6c7693", group: "#181b23", labelBg: "#14161b" },
    light: { bg: "#fafbfc", node: "#ffffff", stroke: "#cbd5e1", accent: "#2563eb", accentSoft: "#eff6ff", text: "#0f172a", muted: "#64748b", edge: "#64748b", group: "#f1f5f9", labelBg: "#fafbfc" },
  },
  ocean: {
    dark: { bg: "#0d1622", node: "#132236", stroke: "#285078", accent: "#38bdf8", accentSoft: "#15324e", text: "#f0f9ff", muted: "#8bb4d4", edge: "#4a86b4", group: "#101c2c", labelBg: "#0d1622" },
    light: { bg: "#f4f9fd", node: "#ffffff", stroke: "#93c5fd", accent: "#0284c7", accentSoft: "#e0f2fe", text: "#0c2540", muted: "#4d7090", edge: "#3b82f6", group: "#eaf4fc", labelBg: "#f4f9fd" },
  },
  warm: {
    dark: { bg: "#1b1613", node: "#28201b", stroke: "#5c4637", accent: "#f59e0b", accentSoft: "#3a291a", text: "#fef6ee", muted: "#bda592", edge: "#a47a56", group: "#221b17", labelBg: "#1b1613" },
    light: { bg: "#fcf9f4", node: "#ffffff", stroke: "#e5cfb8", accent: "#d97706", accentSoft: "#fef3c7", text: "#2c1e14", muted: "#786250", edge: "#b47b47", group: "#f5ede1", labelBg: "#fcf9f4" },
  },
  forest: {
    dark: { bg: "#111915", node: "#192620", stroke: "#2f5745", accent: "#34d399", accentSoft: "#19382b", text: "#ecfdf5", muted: "#8db8a4", edge: "#4a8d6f", group: "#141f1a", labelBg: "#111915" },
    light: { bg: "#f4faf7", node: "#ffffff", stroke: "#a7f3d0", accent: "#059669", accentSoft: "#d1fae5", text: "#0c2b20", muted: "#4b7a68", edge: "#10b981", group: "#e9f6ef", labelBg: "#f4faf7" },
  },
  mono: {
    dark: { bg: "#141416", node: "#1f1f23", stroke: "#484852", accent: "#e4e4e7", accentSoft: "#2b2b31", text: "#fafafa", muted: "#a1a1aa", edge: "#71717a", group: "#18181b", labelBg: "#141416" },
    light: { bg: "#fafafa", node: "#ffffff", stroke: "#d4d4d8", accent: "#18181b", accentSoft: "#f4f4f5", text: "#18181b", muted: "#71717a", edge: "#52525b", group: "#f4f4f5", labelBg: "#fafafa" },
  },
};

function paletteFor(theme, dark) {
  const entry = THEMES[theme] ?? THEMES.auto;
  return dark ? entry.dark : entry.light;
}

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}

function measureText(str, maxChars = 28) {
  const paragraphs = String(str ?? "").split(/<br\s*\/?>|\\n|\n/i);
  const lines = [];
  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    let cur = "";
    for (const w of words) {
      if (cur && cur.length + 1 + w.length > maxChars) {
        lines.push(cur);
        cur = w;
      } else {
        cur = cur ? `${cur} ${w}` : w;
      }
    }
    if (cur) lines.push(cur);
  }
  if (lines.length === 0) lines.push("");
  const longest = Math.max(...lines.map((l) => l.length));
  return { lines, w: Math.max(104, Math.min(260, longest * 7.8 + 36)), h: Math.max(44, lines.length * 19 + 22) };
}

function appendTextLines(parent, lines, cx, cy, attrs) {
  const lineH = 18;
  const startY = cy - ((lines.length - 1) * lineH) / 2;
  for (let i = 0; i < lines.length; i += 1) {
    parent.append(svgEl("text", {
      x: cx,
      y: startY + i * lineH,
      "text-anchor": "middle",
      "dominant-baseline": "central",
      "font-family": FONT,
      ...attrs,
    }, lines[i]));
  }
}

function addMarkers(svg, pal) {
  const defs = svgEl("defs");
  const marker = (id, color) => {
    const m = svgEl("marker", { id, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" });
    m.append(svgEl("path", { d: "M 0 1.2 L 9.2 5 L 0 8.8 z", fill: color }));
    return m;
  };
  defs.append(marker("vb-arrow", pal.edge), marker("vb-arrow-accent", pal.accent));
  svg.append(defs);
}

// --- Flowchart / Graph ---

function parseNodeToken(raw) {
  const t = raw.trim();
  const patterns = [
    { re: /^([A-Za-z_][\w-]*)\(\[(.*?)\]\)$/, shape: "pill" },
    { re: /^([A-Za-z_][\w-]*)\[\((.*?)\)\]$/, shape: "database" },
    { re: /^([A-Za-z_][\w-]*)\(\((.*?)\)\)$/, shape: "circle" },
    { re: /^([A-Za-z_][\w-]*)\[\[(.*?)\]\]$/, shape: "subroutine" },
    { re: /^([A-Za-z_][\w-]*)\{\{(.*?)\}\}$/, shape: "hexagon" },
    { re: /^([A-Za-z_][\w-]*)\{(.*?)\}$/, shape: "diamond" },
    { re: /^([A-Za-z_][\w-]*)\((.*?)\)$/, shape: "rounded" },
    { re: /^([A-Za-z_][\w-]*)\[(.*?)\]$/, shape: "box" },
  ];
  for (const { re, shape } of patterns) {
    const m = re.exec(t);
    if (m) {
      const label = m[2].trim().replace(/^"(.*)"$/, "$1");
      return { id: m[1], label: label || m[1], shape };
    }
  }
  const plain = /^([A-Za-z_][\w-]*)$/.exec(t);
  if (plain) return { id: plain[1], label: plain[1], shape: "box", implicit: true };
  return null;
}

function parseFlowchart(lines) {
  const head = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(lines[0]);
  const dir = (head?.[1] ?? "TD").toUpperCase();
  const nodes = new Map();
  const edges = [];
  const groups = [];
  const groupStack = [];

  const ensureNode = (tok) => {
    const parsed = parseNodeToken(tok);
    if (!parsed) return null;
    const prev = nodes.get(parsed.id);
    if (!prev || (prev.implicit && !parsed.implicit)) {
      nodes.set(parsed.id, { ...parsed, group: groupStack.at(-1)?.id ?? prev?.group ?? null });
    } else if (groupStack.length > 0 && !prev.group) {
      prev.group = groupStack.at(-1).id;
    }
    return parsed.id;
  };

  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%") || /^(?:classDef|class|style|linkStyle|click)\b/i.test(line)) continue;
    const sg = /^subgraph\s+([A-Za-z_][\w-]*)(?:\s*\["?([^"\]]+)"?\])?(?:\s+"([^"]+)")?/i.exec(line);
    if (sg) {
      const g = { id: sg[1], title: sg[2] || sg[3] || sg[1] };
      groups.push(g);
      groupStack.push(g);
      continue;
    }
    if (line === "end") {
      groupStack.pop();
      continue;
    }
    // Edge formats (supports chained edges like A --> B --> C): A -->|label| B, A -- label --> B, A -.-> B, A ==> B, A --- B
    const connRe = /\s*(?:(-->|-\.->|==>|---)\s*(?:\|([^|]+)\|)?|--\s+(.+?)\s+(-->|-\.->|==>))\s*/g;
    const matches = [...line.matchAll(connRe)];
    if (matches.length > 0) {
      let prevEnd = 0;
      const parts = [];
      for (const m of matches) {
        parts.push({ node: line.slice(prevEnd, m.index).trim(), arrow: m[1] || m[4] || "-->", label: (m[2] || m[3] || "").trim().replace(/^"(.*)"$/, "$1") });
        prevEnd = m.index + m[0].length;
      }
      parts.push({ node: line.slice(prevEnd).trim(), arrow: null, label: "" });
      for (let i = 0; i < parts.length - 1; i += 1) {
        const fromId = ensureNode(parts[i].node);
        const toId = ensureNode(parts[i + 1].node);
        if (fromId && toId) edges.push({ from: fromId, to: toId, label: parts[i].label, arrow: parts[i].arrow });
      }
      continue;
    }
    ensureNode(line);
  }
  return { dir, nodes: [...nodes.values()], edges, groups };
}

function drawFlowchart(data, pal, transparent = false) {
  const { dir, nodes, edges, groups } = data;
  if (nodes.length === 0) return { error: "No flowchart nodes found." };
  const horiz = dir === "LR" || dir === "RL";
  const reverse = dir === "RL" || dir === "BT";

  // Measure nodes
  const sized = new Map();
  for (const n of nodes) {
    const m = measureText(n.label, n.shape === "diamond" ? 18 : 26);
    const w = n.shape === "diamond" ? Math.max(m.w + 32, 134) : n.shape === "hexagon" ? Math.max(m.w + 26, 128) : n.shape === "circle" ? Math.max(m.w, 64) : m.w;
    const h = n.shape === "diamond" ? Math.max(m.h + 26, 70) : n.shape === "circle" ? Math.max(m.h, 64) : n.shape === "database" ? m.h + 14 : m.h;
    sized.set(n.id, { ...n, ...m, w, h, layer: 0, order: 0, x: 0, y: 0 });
  }

  // Assign layers (longest path from roots, cycle-safe)
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (sized.has(e.from) && sized.has(e.to) && e.from !== e.to) {
      adj.get(e.from).push(e.to);
      incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
    }
  }
  const roots = nodes.filter((n) => (incoming.get(n.id) ?? 0) === 0).map((n) => n.id);
  const queue = roots.length > 0 ? [...roots] : [nodes[0].id];
  const visited = new Set(queue);
  for (let qi = 0; qi < queue.length; qi += 1) {
    const u = queue[qi];
    const ul = sized.get(u).layer;
    for (const v of adj.get(u) ?? []) {
      const vn = sized.get(v);
      if (vn.layer < ul + 1 && ul + 1 < nodes.length) vn.layer = ul + 1;
      if (!visited.has(v)) {
        visited.add(v);
        queue.push(v);
      }
    }
  }
  for (const n of nodes) {
    if (!visited.has(n.id)) sized.get(n.id).layer = 0;
  }

  const maxLayer = Math.max(...[...sized.values()].map((n) => n.layer));
  if (reverse) {
    for (const n of sized.values()) n.layer = maxLayer - n.layer;
  }

  const byLayer = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of sized.values()) byLayer[n.layer].push(n);

  const maxLabelW = edges.reduce((m, e) => (!e.label ? m : Math.max(m, e.label.length * 6.8 + 16)), 0);
  const gapMain = horiz ? Math.max(124, Math.ceil(maxLabelW + 28)) : 78;
  const gapCross = horiz ? 44 : 46;
  const pad = 44;

  // Compute coordinates
  const layerSpan = byLayer.map((arr) => Math.max(...arr.map((n) => (horiz ? n.w : n.h)), 48));
  const crossTotals = byLayer.map((arr) => arr.reduce((sum, n) => sum + (horiz ? n.h : n.w), 0) + Math.max(0, arr.length - 1) * gapCross);
  const maxCross = Math.max(...crossTotals, 120);

  let mainPos = pad;
  for (let li = 0; li < byLayer.length; li += 1) {
    const arr = byLayer[li];
    const span = layerSpan[li];
    let crossPos = pad + (maxCross - crossTotals[li]) / 2;
    for (const n of arr) {
      if (horiz) {
        n.x = mainPos + (span - n.w) / 2;
        n.y = crossPos;
        crossPos += n.h + gapCross;
      } else {
        n.x = crossPos;
        n.y = mainPos + (span - n.h) / 2;
        crossPos += n.w + gapCross;
      }
    }
    mainPos += span + gapMain;
  }

  const totalW = (horiz ? mainPos - gapMain + pad : maxCross + pad * 2);
  let totalH = (horiz ? maxCross + pad * 2 : mainPos - gapMain + pad);
  let outW = totalW;
  const svg = svgEl("svg", { xmlns: NS, viewBox: `0 0 ${Math.ceil(outW)} ${Math.ceil(totalH)}`, width: Math.ceil(outW), height: Math.ceil(totalH), role: "img", "aria-label": "Flowchart diagram" });
  addMarkers(svg, pal);
  const bgRect = !transparent ? svgEl("rect", { x: 0, y: 0, width: outW, height: totalH, rx: 12, fill: pal.bg }) : null;
  if (bgRect) svg.append(bgRect);

  // Subgraph boxes
  for (const g of groups) {
    const members = [...sized.values()].filter((n) => n.group === g.id);
    if (members.length === 0) continue;
    const minX = Math.min(...members.map((m) => m.x)) - 18;
    const minY = Math.min(...members.map((m) => m.y)) - 32;
    const maxX = Math.max(...members.map((m) => m.x + m.w)) + 18;
    const maxY = Math.max(...members.map((m) => m.y + m.h)) + 16;
    svg.append(svgEl("rect", { x: minX, y: minY, width: maxX - minX, height: maxY - minY, rx: 12, fill: pal.group, stroke: pal.stroke, "stroke-dasharray": "5 4", "stroke-width": 1.25 }));
    svg.append(svgEl("text", { x: minX + 12, y: minY + 18, "font-family": FONT, "font-size": 11.5, "font-weight": 700, fill: pal.muted }, g.title));
  }

  // Edges (lines first; curve skip-layer edges around intermediate layers so boxes are never crossed)
  const labelLayer = svgEl("g");
  const midY = pad + maxCross / 2;
  let extraTop = 0;
  for (const e of edges) {
    const a = sized.get(e.from);
    const b = sized.get(e.to);
    if (!a || !b) continue;
    let x1, y1, x2, y2, d, lx, ly;
    const skips = Math.abs(b.layer - a.layer) > 1;
    if (horiz) {
      const forward = a.x <= b.x;
      x1 = forward ? a.x + a.w : a.x;
      y1 = a.y + a.h / 2;
      x2 = forward ? b.x : b.x + b.w;
      y2 = b.y + b.h / 2;
      if (skips) {
        const minL = Math.min(a.layer, b.layer);
        const maxL = Math.max(a.layer, b.layer);
        const between = [...sized.values()].filter((n) => n.layer > minL && n.layer < maxL);
        const goBelow = ((y1 + y2) / 2) >= midY;
        const edgeY = goBelow
          ? Math.max(y1, y2, ...between.map((n) => n.y + n.h)) + 34
          : Math.min(y1, y2, ...between.map((n) => n.y)) - 34;
        const arcY = (edgeY - 0.125 * (y1 + y2)) / 0.75;
        d = `M ${x1} ${y1} C ${x1 + (forward ? 28 : -28)} ${arcY}, ${x2 - (forward ? 28 : -28)} ${arcY}, ${x2} ${y2}`;
        lx = (x1 + x2) / 2;
        ly = edgeY;
        if (edgeY + 26 > totalH) totalH = edgeY + 26;
        if (edgeY - 26 < -extraTop) extraTop = 26 - edgeY;
      } else {
        const dx = Math.max(36, Math.abs(x2 - x1) * 0.45) * (forward ? 1 : -1);
        d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        lx = (x1 + x2) / 2;
        ly = (y1 + y2) / 2 - 10;
      }
    } else {
      const forward = a.y <= b.y;
      x1 = a.x + a.w / 2;
      y1 = forward ? a.y + a.h : a.y;
      x2 = b.x + b.w / 2;
      y2 = forward ? b.y : b.y + b.h;
      if (skips) {
        const minL = Math.min(a.layer, b.layer);
        const maxL = Math.max(a.layer, b.layer);
        const between = [...sized.values()].filter((n) => n.layer > minL && n.layer < maxL);
        const edgeX = Math.max(x1, x2, ...between.map((n) => n.x + n.w)) + 44;
        const arcX = (edgeX - 0.125 * (x1 + x2)) / 0.75;
        d = `M ${x1} ${y1} C ${arcX} ${y1 + (forward ? 24 : -24)}, ${arcX} ${y2 - (forward ? 24 : -24)}, ${x2} ${y2}`;
        lx = edgeX;
        ly = (y1 + y2) / 2;
        const labelPad = e.label ? (e.label.length * 6.8 + 16) / 2 + 12 : 44;
        if (Math.max(edgeX + 24, lx + labelPad) > outW) outW = Math.max(edgeX + 24, lx + labelPad);
      } else {
        const dy = Math.max(30, Math.abs(y2 - y1) * 0.45) * (forward ? 1 : -1);
        d = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
        lx = (x1 + x2) / 2;
        ly = (y1 + y2) / 2;
      }
    }
    const dashed = e.arrow === "-.->";
    const thick = e.arrow === "==>";
    const noHead = e.arrow === "---";
    svg.append(svgEl("path", {
      d,
      fill: "none",
      stroke: thick ? pal.accent : pal.edge,
      "stroke-width": thick ? 2.5 : 1.75,
      ...(dashed ? { "stroke-dasharray": "6 4" } : {}),
      ...(noHead ? {} : { "marker-end": thick ? "url(#vb-arrow-accent)" : "url(#vb-arrow)" }),
    }));
    if (e.label) {
      const lw = e.label.length * 6.8 + 16;
      labelLayer.append(svgEl("rect", { x: lx - lw / 2, y: ly - 10, width: lw, height: 20, rx: 6, fill: pal.labelBg, stroke: pal.stroke, "stroke-width": 1 }));
      labelLayer.append(svgEl("text", { x: lx, y: ly, "text-anchor": "middle", "dominant-baseline": "central", "font-family": FONT, "font-size": 11.5, "font-weight": 600, fill: pal.muted }, e.label));
    }
  }

  // Nodes
  for (const n of sized.values()) {
    const cx = n.x + n.w / 2;
    const cy = n.y + n.h / 2;
    const g = svgEl("g");
    const isHighlight = n.shape === "pill" || n.shape === "diamond" || n.shape === "hexagon";
    const fill = isHighlight ? pal.accentSoft : pal.node;
    const stroke = isHighlight ? pal.accent : pal.stroke;
    if (n.shape === "diamond") {
      g.append(svgEl("polygon", { points: `${cx},${n.y} ${n.x + n.w},${cy} ${cx},${n.y + n.h} ${n.x},${cy}`, fill, stroke, "stroke-width": 1.6 }));
    } else if (n.shape === "hexagon") {
      const inset = 14;
      g.append(svgEl("polygon", { points: `${n.x + inset},${n.y} ${n.x + n.w - inset},${n.y} ${n.x + n.w},${cy} ${n.x + n.w - inset},${n.y + n.h} ${n.x + inset},${n.y + n.h} ${n.x},${cy}`, fill, stroke, "stroke-width": 1.6 }));
    } else if (n.shape === "pill") {
      g.append(svgEl("rect", { x: n.x, y: n.y, width: n.w, height: n.h, rx: n.h / 2, fill, stroke, "stroke-width": 1.75 }));
    } else if (n.shape === "circle") {
      g.append(svgEl("ellipse", { cx, cy, rx: n.w / 2, ry: n.h / 2, fill, stroke, "stroke-width": 1.6 }));
    } else if (n.shape === "database") {
      const ry = 8;
      g.append(svgEl("path", { d: `M ${n.x} ${n.y + ry} L ${n.x} ${n.y + n.h - ry} A ${n.w / 2} ${ry} 0 0 0 ${n.x + n.w} ${n.y + n.h - ry} L ${n.x + n.w} ${n.y + ry} Z`, fill, stroke, "stroke-width": 1.6 }));
      g.append(svgEl("ellipse", { cx, cy: n.y + ry, rx: n.w / 2, ry, fill: pal.accentSoft, stroke, "stroke-width": 1.6 }));
    } else if (n.shape === "subroutine") {
      g.append(svgEl("rect", { x: n.x, y: n.y, width: n.w, height: n.h, rx: 6, fill, stroke, "stroke-width": 1.6 }));
      g.append(svgEl("line", { x1: n.x + 10, y1: n.y, x2: n.x + 10, y2: n.y + n.h, stroke, "stroke-width": 1.4 }));
      g.append(svgEl("line", { x1: n.x + n.w - 10, y1: n.y, x2: n.x + n.w - 10, y2: n.y + n.h, stroke, "stroke-width": 1.4 }));
    } else {
      g.append(svgEl("rect", { x: n.x, y: n.y, width: n.w, height: n.h, rx: n.shape === "rounded" ? 12 : 8, fill, stroke, "stroke-width": 1.6 }));
    }
    appendTextLines(g, n.lines, cx, n.shape === "database" ? cy + 4 : cy, { "font-size": 13, "font-weight": 600, fill: pal.text });
    svg.append(g);
  }
  if (extraTop > 0 || outW !== totalW || totalH !== (horiz ? maxCross + pad * 2 : mainPos - gapMain + pad)) {
    const vbY = -Math.ceil(extraTop);
    const vbH = Math.ceil(totalH + extraTop);
    const vbW = Math.ceil(outW);
    svg.setAttribute("viewBox", `0 ${vbY} ${vbW} ${vbH}`);
    svg.setAttribute("width", String(vbW));
    svg.setAttribute("height", String(vbH));
    if (bgRect) {
      bgRect.setAttribute("y", String(vbY));
      bgRect.setAttribute("width", String(vbW));
      bgRect.setAttribute("height", String(vbH));
    }
  }
  svg.append(labelLayer);
  return { svg };
}

// --- Sequence Diagram ---

function drawSequence(lines, pal, transparent = false) {
  const participants = [];
  const pMap = new Map();
  const events = [];
  const ensure = (id, label = null) => {
    if (!pMap.has(id)) {
      const p = { id, label: label || id };
      pMap.set(id, p);
      participants.push(p);
    } else if (label) {
      pMap.get(id).label = label;
    }
  };

  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const pm = /^(?:participant|actor)\s+([A-Za-z_][\w-]*)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pm) {
      ensure(pm[1], pm[2]?.trim());
      continue;
    }
    const nm = /^Note\s+(?:over|left of|right of)\s+([^:]+):\s*(.+)$/i.exec(line);
    if (nm) {
      events.push({ kind: "note", targets: nm[1].split(",").map((s) => s.trim()), text: nm[2].trim() });
      continue;
    }
    const mm = /^([A-Za-z_][\w-]*?)\s*(-->>|->>|-->|->)\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (mm) {
      ensure(mm[1]);
      ensure(mm[3]);
      events.push({ kind: "msg", from: mm[1], to: mm[3], arrow: mm[2], text: mm[4].trim() });
    }
  }
  if (participants.length === 0) return { error: "No sequence participants found." };

  const colW = 165;
  const padX = 48;
  const topY = 28;
  const boxH = 38;
  const rowH = 50;
  const totalW = padX * 2 + Math.max(1, participants.length - 1) * colW + 120;
  const bodyH = Math.max(1, events.length) * rowH + 34;
  const totalH = topY + boxH + bodyH + boxH + 28;

  const svg = svgEl("svg", { xmlns: NS, viewBox: `0 0 ${totalW} ${totalH}`, width: totalW, height: totalH, role: "img", "aria-label": "Sequence diagram" });
  addMarkers(svg, pal);
  if (!transparent) svg.append(svgEl("rect", { x: 0, y: 0, width: totalW, height: totalH, rx: 12, fill: pal.bg }));

  const xOf = (id) => {
    const i = participants.findIndex((p) => p.id === id);
    return padX + 60 + Math.max(0, i) * colW;
  };

  for (const p of participants) {
    const cx = xOf(p.id);
    svg.append(svgEl("line", { x1: cx, y1: topY + boxH, x2: cx, y2: topY + boxH + bodyH, stroke: pal.stroke, "stroke-dasharray": "5 5", "stroke-width": 1.4 }));
    for (const y of [topY, topY + boxH + bodyH]) {
      svg.append(svgEl("rect", { x: cx - 58, y, width: 116, height: boxH, rx: 8, fill: pal.accentSoft, stroke: pal.accent, "stroke-width": 1.6 }));
      svg.append(svgEl("text", { x: cx, y: y + boxH / 2, "text-anchor": "middle", "dominant-baseline": "central", "font-family": FONT, "font-size": 13, "font-weight": 700, fill: pal.text }, p.label));
    }
  }

  let y = topY + boxH + 36;
  for (const ev of events) {
    if (ev.kind === "note") {
      const xs = ev.targets.map(xOf);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const w = Math.max(140, ev.text.length * 7.2 + 24);
      svg.append(svgEl("rect", { x: cx - w / 2, y: y - 16, width: w, height: 32, rx: 6, fill: pal.group, stroke: pal.stroke, "stroke-width": 1.25 }));
      svg.append(svgEl("text", { x: cx, y, "text-anchor": "middle", "dominant-baseline": "central", "font-family": FONT, "font-size": 12, fill: pal.muted }, ev.text));
    } else {
      const x1 = xOf(ev.from);
      const x2 = xOf(ev.to);
      const dashed = ev.arrow.startsWith("--");
      if (x1 === x2) {
        svg.append(svgEl("path", { d: `M ${x1} ${y - 8} C ${x1 + 48} ${y - 8}, ${x1 + 48} ${y + 14}, ${x1} ${y + 14}`, fill: "none", stroke: pal.accent, "stroke-width": 1.75, "marker-end": "url(#vb-arrow-accent)" }));
        svg.append(svgEl("text", { x: x1 + 54, y: y + 3, "font-family": FONT, "font-size": 12, "font-weight": 600, fill: pal.text }, ev.text));
      } else {
        svg.append(svgEl("line", { x1, y1: y, x2, y2: y, stroke: dashed ? pal.edge : pal.accent, "stroke-width": 1.75, ...(dashed ? { "stroke-dasharray": "6 4" } : {}), "marker-end": dashed ? "url(#vb-arrow)" : "url(#vb-arrow-accent)" }));
        svg.append(svgEl("text", { x: (x1 + x2) / 2, y: y - 10, "text-anchor": "middle", "font-family": FONT, "font-size": 12, "font-weight": 600, fill: pal.text }, ev.text));
      }
    }
    y += rowH;
  }
  return { svg };
}

// --- State Diagram (reuses flowchart layout cleanly) ---

function drawState(lines, pal, transparent = false) {
  const flowLines = ["flowchart TD"];
  let endIdx = 0;
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const m = /^(\[\*\]|[A-Za-z_][\w-]*)\s*-->\s*(\[\*\]|[A-Za-z_][\w-]*)(?:\s*:\s*(.+))?$/.exec(line);
    if (!m) continue;
    const from = m[1] === "[*]" ? '__start(("Start"))' : `${m[1]}("${m[1]}")`;
    const to = m[2] === "[*]" ? `__end${++endIdx}(("End"))` : `${m[2]}("${m[2]}")`;
    const label = m[3]?.trim() ?? "";
    flowLines.push(label ? `${from} -->|${label}| ${to}` : `${from} --> ${to}`);
  }
  return drawFlowchart(parseFlowchart(flowLines), pal, transparent);
}

// --- ER Diagram (reuses flowchart layout with entity cards) ---

function erCard(op) {
  const [l, r] = op.split("--");
  const side = (s) => (s.includes("{") || s.includes("}") ? (s.includes("o") ? "0..*" : "1..*") : s.includes("o") ? "0..1" : "1");
  return `${side(l)}:${side(r)}`;
}

function drawEr(lines, pal, transparent = false) {
  const flowLines = ["flowchart LR"];
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const m = /^([A-Za-z_][\w-]*)\s+([|o}{]+--[|o}{]+)\s+([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(line);
    if (!m) continue;
    flowLines.push(`${m[1]}[["${m[1]}"]] -->|${m[4].trim()} (${erCard(m[2])})| ${m[3]}[["${m[3]}"]]`);
  }
  return drawFlowchart(parseFlowchart(flowLines), pal, transparent);
}

// --- Mindmap ---

function drawMindmap(lines, pal, transparent = false) {
  const items = [];
  for (const raw of lines.slice(1)) {
    if (!raw.trim() || raw.trim().startsWith("%%")) continue;
    const indent = raw.search(/\S/);
    const trimmed = raw.trim();
    const m = /^(?:[A-Za-z_][\w-]*)?(?:\(\((.*)\)\)|\(\[(.*)\]\)|\[(.*)\]|\((.*)\))$/.exec(trimmed);
    const label = (m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "") : trimmed).trim();
    items.push({ indent, label, id: `m${items.length}` });
  }
  if (items.length === 0) return { error: "No mindmap nodes found." };
  const flowLines = ["flowchart LR"];
  const stack = [];
  for (const it of items) {
    while (stack.length > 0 && stack.at(-1).indent >= it.indent) stack.pop();
    const shape = stack.length === 0 ? `(["${it.label}"])` : `("${it.label}")`;
    if (stack.length === 0) flowLines.push(`${it.id}${shape}`);
    else flowLines.push(`${stack.at(-1).id} --> ${it.id}${shape}`);
    stack.push(it);
  }
  return drawFlowchart(parseFlowchart(flowLines), pal, transparent);
}

// --- Timeline ---

function drawTimeline(lines, pal, transparent = false) {
  let title = "";
  const items = [];
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^title\s+/i.test(line)) {
      title = line.replace(/^title\s+/i, "").trim();
      continue;
    }
    const [period, ...rest] = line.split(":");
    if (period?.trim()) items.push({ period: period.trim(), detail: rest.join(":").trim() });
  }
  if (items.length === 0) return { error: "No timeline entries found." };
  const cardW = 160;
  const gap = 24;
  const pad = 32;
  const top = title ? 68 : 34;
  const totalW = pad * 2 + items.length * cardW + Math.max(0, items.length - 1) * gap;
  const totalH = top + 124;
  const svg = svgEl("svg", { xmlns: NS, viewBox: `0 0 ${totalW} ${totalH}`, width: totalW, height: totalH, role: "img", "aria-label": "Timeline diagram" });
  if (!transparent) svg.append(svgEl("rect", { x: 0, y: 0, width: totalW, height: totalH, rx: 12, fill: pal.bg }));
  if (title) {
    svg.append(svgEl("text", { x: pad, y: 36, "font-family": FONT, "font-size": 16, "font-weight": 800, fill: pal.text }, title));
  }
  const railY = top + 16;
  svg.append(svgEl("line", { x1: pad + cardW / 2, y1: railY, x2: totalW - pad - cardW / 2, y2: railY, stroke: pal.accent, "stroke-width": 2.5 }));
  items.forEach((it, idx) => {
    const x = pad + idx * (cardW + gap);
    const cx = x + cardW / 2;
    svg.append(svgEl("circle", { cx, cy: railY, r: 7, fill: pal.accent, stroke: pal.bg, "stroke-width": 2.5 }));
    svg.append(svgEl("rect", { x, y: railY + 20, width: cardW, height: 72, rx: 10, fill: pal.node, stroke: pal.stroke, "stroke-width": 1.5 }));
    svg.append(svgEl("text", { x: cx, y: railY + 42, "text-anchor": "middle", "font-family": FONT, "font-size": 12.5, "font-weight": 700, fill: pal.accent }, it.period));
    const { lines: det } = measureText(it.detail || "", 20);
    appendTextLines(svg, det.slice(0, 2), cx, railY + 68, { "font-size": 12, fill: pal.text });
  });
  return { svg };
}

/** Render Mermaid source into a pure SVG element. @returns {{ svg?: SVGSVGElement, error?: string }} */
export function renderMermaidSvg(code, { theme = "auto", dark = true, transparent = false } = {}) {
  const clean = String(code ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return { error: "Enter Mermaid syntax or pick a template." };
  const rawLines = clean.split("\n");
  const lines = rawLines.map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("%%"));
  const first = lines[0] ?? "";
  const pal = paletteFor(theme, dark);

  if (/^(?:flowchart|graph)\b/i.test(first)) return drawFlowchart(parseFlowchart(lines), pal, transparent);
  if (/^sequenceDiagram\b/i.test(first)) return drawSequence(lines, pal, transparent);
  if (/^stateDiagram(?:-v2)?\b/i.test(first)) return drawState(lines, pal, transparent);
  if (/^erDiagram\b/i.test(first)) return drawEr(lines, pal, transparent);
  if (/^mindmap\b/i.test(first)) return drawMindmap(rawLines.filter((l) => l.trim() !== ""), pal, transparent);
  if (/^timeline\b/i.test(first)) return drawTimeline(lines, pal, transparent);
  return { error: `Unsupported diagram header "${first.slice(0, 48)}". Try flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram, mindmap, or timeline.` };
}
