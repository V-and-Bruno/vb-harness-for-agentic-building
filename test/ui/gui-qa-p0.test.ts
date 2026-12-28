// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeSvg {
  readonly tag: string;
  readonly attrs: Record<string, string> = {};
  readonly children: (FakeSvg | string)[] = [];
  textContent = "";

  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  append(...items: unknown[]): void {
    for (const item of items) {
      if (item === undefined || item === null) continue;
      this.children.push(item instanceof FakeSvg ? item : String(item));
    }
  }
}

function collectTexts(node: FakeSvg | string, out: string[] = []): string[] {
  if (typeof node === "string") {
    if (node.trim()) out.push(node.trim());
    return out;
  }
  if (node.tag === "text" && node.textContent.trim()) out.push(node.textContent.trim());
  for (const ch of node.children) collectTexts(ch, out);
  return out;
}

function collectTags(node: FakeSvg | string, tag: string, out: FakeSvg[] = []): FakeSvg[] {
  if (typeof node === "string") return out;
  if (node.tag === tag) out.push(node);
  for (const ch of node.children) collectTags(ch, tag, out);
  return out;
}

function withFakeSvgDoc<T>(fn: () => Promise<T>): Promise<T> {
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  (globalThis as Record<string, unknown>)["document"] = {
    createElementNS: (_ns: string, tag: string) => new FakeSvg(tag),
    createTextNode: (t: string) => String(t),
  };
  return fn().finally(() => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else (globalThis as Record<string, unknown>)["document"] = prevDoc;
  });
}

test("ER diagram preserves cardinality labels and curves skip-layer edges outside middle layer", () =>
  withFakeSvgDoc(async () => {
    // @ts-expect-error browser ES module has no .d.ts declaration file
    const mod = await import("../../src/ui/public/js/mermaid-render.js") as {
      renderMermaidSvg: (code: string, opts?: Record<string, unknown>) => { svg?: FakeSvg; error?: string };
    };
    const code = [
      "erDiagram",
      "  USER ||--o{ ORDER : places",
      "  ORDER ||--|{ LINE_ITEM : contains",
      "  PRODUCT ||--o{ LINE_ITEM : referenced_by",
    ].join("\n");
    const res = mod.renderMermaidSvg(code);
    assert.equal(res.error, undefined);
    assert.ok(res.svg instanceof FakeSvg);
    const texts = collectTexts(res.svg);
    assert.ok(texts.some((t) => t.includes("places") && t.includes("1:0..*")), `expected cardinality on places, got ${JSON.stringify(texts)}`);
    assert.ok(texts.some((t) => t.includes("contains") && t.includes("1:1..*")), `expected cardinality on contains, got ${JSON.stringify(texts)}`);
    const labelRects = collectTags(res.svg, "text").filter((t) => t.textContent.includes("referenced_by"));
    const orderText = collectTags(res.svg, "text").find((t) => t.textContent === "ORDER");
    assert.ok(labelRects[0] && orderText, "expected both referenced_by and ORDER text nodes");
    const refY = Number(labelRects[0].getAttribute("y"));
    const orderY = Number(orderText.getAttribute("y"));
    assert.ok(Math.abs(refY - orderY) >= 40, `expected referenced_by label (${refY}) clear of ORDER (${orderY})`);
    // Check horizontal clearance on adjacent cardinality label ("contains (1:1..*)")
    const containsText = collectTags(res.svg, "text").find((t) => t.textContent.includes("contains"));
    assert.ok(containsText, "expected contains label");
    const containsRect = collectTags(res.svg, "rect").find((r) => Math.abs(Number(r.getAttribute("x")) + Number(r.getAttribute("width")) / 2 - Number(containsText.getAttribute("x"))) < 1);
    assert.ok(containsRect, "expected label backing rect for contains");
    const labelLeft = Number(containsRect.getAttribute("x"));
    const labelRight = labelLeft + Number(containsRect.getAttribute("width"));
    const nodeRects = collectTags(res.svg, "rect").filter((r) => Number(r.getAttribute("rx")) === 6 || (Number(r.getAttribute("height")) >= 30 && Number(r.getAttribute("x")) > 0));
    const overlapping = nodeRects.filter((r) => {
      const nx = Number(r.getAttribute("x"));
      const nw = Number(r.getAttribute("width"));
      return nx < labelRight && nx + nw > labelLeft && Number(r.getAttribute("height")) >= 30;
    });
    assert.equal(overlapping.length, 0, `expected contains label [${labelLeft}, ${labelRight}] clear of entity boxes`);
  }));

test("TD flowchart skip-layer Bezier midpoint clears rightmost box in multi-node middle layer", () =>
  withFakeSvgDoc(async () => {
    // @ts-expect-error browser ES module has no .d.ts declaration file
    const mod = await import("../../src/ui/public/js/mermaid-render.js") as {
      renderMermaidSvg: (code: string, opts?: Record<string, unknown>) => { svg?: FakeSvg; error?: string };
    };
    const code = [
      "flowchart TD",
      "  A --> B",
      "  A --> C",
      "  A --> D",
      "  A --> E",
      "  B --> F",
      "  C --> F",
      "  D --> F",
      "  E --> F",
      "  A --> F",
    ].join("\n");
    const res = mod.renderMermaidSvg(code);
    assert.equal(res.error, undefined);
    assert.ok(res.svg instanceof FakeSvg);
    const skipPath = collectTags(res.svg, "path").find((p) => {
      const m = /^M\s+([\d.-]+)\s+([\d.-]+)\s+C\s+([\d.-]+)\s+[\d.-]+,\s+([\d.-]+)\s+[\d.-]+,\s+([\d.-]+)\s+([\d.-]+)$/.exec(p.getAttribute("d") ?? "");
      return m && Math.abs(Number(m[6]) - Number(m[2])) > 160;
    });
    assert.ok(skipPath, "expected skip-layer cubic Bezier path");
    const m = /^M\s+([\d.-]+)\s+[\d.-]+\s+C\s+([\d.-]+)\s+[\d.-]+,\s+([\d.-]+)\s+[\d.-]+,\s+([\d.-]+)\s+[\d.-]+$/.exec(skipPath.getAttribute("d") ?? "")!;
    const midX = 0.125 * Number(m[1]) + 0.375 * Number(m[2]) + 0.375 * Number(m[3]) + 0.125 * Number(m[4]);
    const midLayerMaxRight = Math.max(...collectTags(res.svg, "rect")
      .filter((r) => Number(r.getAttribute("x")) > 0 && Number(r.getAttribute("height")) >= 30 && Number(r.getAttribute("height")) < 120)
      .map((r) => Number(r.getAttribute("x")) + Number(r.getAttribute("width"))));
    assert.ok(midX > midLayerMaxRight + 10, `expected skip midpoint x=${midX} right of middle layer max=${midLayerMaxRight}`);
  }));

test("Mindmap preserves plain labels with spaces before parentheses", () =>
  withFakeSvgDoc(async () => {
    // @ts-expect-error browser ES module has no .d.ts declaration file
    const mod = await import("../../src/ui/public/js/mermaid-render.js") as {
      renderMermaidSvg: (code: string, opts?: Record<string, unknown>) => { svg?: FakeSvg; error?: string };
    };
    const code = [
      "mindmap",
      "  root((Central Idea))",
      "    Budget (Q1)",
      "    Phase [2]",
    ].join("\n");
    const res = mod.renderMermaidSvg(code);
    assert.equal(res.error, undefined);
    assert.ok(res.svg instanceof FakeSvg);
    const texts = collectTexts(res.svg);
    assert.ok(texts.includes("Central Idea"), `got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Budget (Q1)"), `expected plain label preserved, got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Phase [2]"), `expected plain label preserved, got ${JSON.stringify(texts)}`);
  }));
