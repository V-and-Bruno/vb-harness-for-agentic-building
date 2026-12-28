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

function hasOuterBgRect(svg: FakeSvg): boolean {
  const w = svg.getAttribute("width");
  const h = svg.getAttribute("height");
  return svg.children.some((c) => c instanceof FakeSvg && c.tag === "rect" && c.getAttribute("x") === "0" && c.getAttribute("y") === "0" && c.getAttribute("width") === w && c.getAttribute("height") === h);
}

test("All 6 Mermaid diagram renderers honor transparent: true and transparent: false", async () => {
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
    const samples: [string, string][] = [
      ["flowchart", "flowchart LR\n  A[Start] --> B[End]"],
      ["sequence", "sequenceDiagram\n  A->>B: hello"],
      ["state", "stateDiagram-v2\n  [*] --> Active\n  Active --> [*]"],
      ["er", "erDiagram\n  USER ||--o{ ORDER : places"],
      ["mindmap", "mindmap\n  root((Idea))\n    Branch"],
      ["timeline", "timeline\n  2026 : Launch"],
    ];
    for (const [kind, code] of samples) {
      const tRes = mod.renderMermaidSvg(code, { transparent: true });
      assert.equal(tRes.error, undefined, `${kind} transparent=true error`);
      assert.ok(tRes.svg instanceof FakeSvg, `${kind} transparent=true svg`);
      assert.equal(hasOuterBgRect(tRes.svg), false, `${kind} should omit outer background rect when transparent=true`);

      const oRes = mod.renderMermaidSvg(code, { transparent: false });
      assert.equal(oRes.error, undefined, `${kind} transparent=false error`);
      assert.ok(oRes.svg instanceof FakeSvg, `${kind} transparent=false svg`);
      assert.equal(hasOuterBgRect(oRes.svg), true, `${kind} should include outer background rect when transparent=false`);
    }
  } finally {
    (globalThis as Record<string, unknown>)["document"] = prevDoc;
  }
});
