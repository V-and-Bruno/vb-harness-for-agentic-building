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

test("Mindmap strips leading node ID prefix from root((...)), node([...]), node[...], and node(...)", async () => {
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
      "mindmap",
      "  root((Central Idea))",
      "    branchA[Square Label]",
      "    branchB(Round Label)",
      "    branchC([Pill Label])",
      "    Plain Branch",
    ].join("\n");
    const res = mod.renderMermaidSvg(code);
    assert.equal(res.error, undefined);
    assert.ok(res.svg instanceof FakeSvg);
    const texts = collectTexts(res.svg);
    assert.ok(texts.includes("Central Idea"), `expected stripped 'Central Idea', got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Square Label"), `expected stripped 'Square Label', got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Round Label"), `expected stripped 'Round Label', got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Pill Label"), `expected stripped 'Pill Label', got ${JSON.stringify(texts)}`);
    assert.ok(texts.includes("Plain Branch"), `expected 'Plain Branch', got ${JSON.stringify(texts)}`);
    assert.equal(texts.some((t) => t.includes("root((")), false, `should not leave raw 'root((...))' in ${JSON.stringify(texts)}`);
  } finally {
    (globalThis as Record<string, unknown>)["document"] = prevDoc;
  }
});
