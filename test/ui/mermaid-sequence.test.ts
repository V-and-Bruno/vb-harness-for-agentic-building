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
      if (item instanceof FakeSvg) this.children.push(item);
      else this.children.push(String(item));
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

test("Sequence diagram return arrows (-->> and -->) do not create phantom participants ending in '-'", async () => {
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  (globalThis as Record<string, unknown>)["document"] = {
    createElementNS: (_ns: string, tag: string) => new FakeSvg(tag),
    createTextNode: (t: string) => String(t),
  };
  try {
    // @ts-expect-error browser ES module has no .d.ts declaration file
    const mod = await import("../../src/ui/public/js/mermaid-render.js") as {
      renderMermaidSvg: (code: string, opts?: Record<string, unknown>) => { svg?: FakeSvg; error?: string };
    };
    const code = [
      "sequenceDiagram",
      "  participant Client",
      "  participant API",
      "  participant Auth",
      "  Client->>API: POST /login",
      "  API->>Auth: Verify credentials",
      "  Auth-->>API: Signed token",
      "  API-->>Client: 200 OK",
      "  web-app-->>api-gw: health",
    ].join("\n");
    const res = mod.renderMermaidSvg(code);
    assert.equal(res.error, undefined);
    assert.ok(res.svg instanceof FakeSvg);
    const texts = collectTexts(res.svg);
    const phantoms = texts.filter((t) => t === "Auth-" || t === "API-" || t === "web-app-" || t.endsWith("-"));
    assert.deepEqual(phantoms, [], `unexpected phantom participants: ${JSON.stringify(phantoms)}`);
    assert.ok(texts.includes("web-app"), "hyphenated participant web-app should be preserved");
    assert.ok(texts.includes("api-gw"), "hyphenated participant api-gw should be preserved");
    const dashedLines = res.svg.children.filter((c): c is FakeSvg => c instanceof FakeSvg && c.tag === "line" && c.attrs["stroke-dasharray"] === "6 4");
    assert.equal(dashedLines.length, 3, `expected 3 dashed return arrows, got ${dashedLines.length}`);
  } finally {
    (globalThis as Record<string, unknown>)["document"] = prevDoc;
  }
});
