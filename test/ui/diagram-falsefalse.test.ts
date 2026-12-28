// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";

// Minimal DOM shim matching browser Element.prototype.replaceChildren coercion of non-Node values via String(x).
class FakeNode {
  readonly tag: string;
  readonly attrs: Record<string, string> = {};
  readonly classList = {
    add: () => {},
    remove: () => {},
    contains: () => false,
  };
  readonly style: Record<string, unknown> = { setProperty: () => {} };
  readonly dataset: Record<string, string> = {};
  children: (FakeNode | string)[] = [];
  textContent = "";
  hidden = false;
  value = "";
  isConnected = true;
  clientWidth = 640;
  clientHeight = 420;

  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  addEventListener(): void {}
  append(...items: unknown[]): void {
    for (const item of items) {
      if (item === undefined) continue;
      this.children.push(item instanceof FakeNode ? item : String(item));
    }
  }
  replaceChildren(...items: unknown[]): void {
    this.children = [];
    for (const item of items) {
      // Browser DOM spec converts non-Node arguments (including boolean false) to text nodes via String(item).
      this.children.push(item instanceof FakeNode ? item : String(item));
    }
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 640, height: 420 };
  }
  remove(): void {}
}

test("Diagram toolbar does not render literal 'false' text nodes on a blank diagram", async () => {
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  const prevWin = (globalThis as Record<string, unknown>)["window"];
  const prevLoc = (globalThis as Record<string, unknown>)["location"];
  const prevLS = (globalThis as Record<string, unknown>)["localStorage"];
  const prevRAF = (globalThis as Record<string, unknown>)["requestAnimationFrame"];

  const store = new Map<string, string>();
  const doc = {
    documentElement: { dataset: { mode: "dark" } },
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    createTextNode: (t: string) => String(t),
    querySelector: () => null,
    getElementById: () => null,
  };
  (globalThis as Record<string, unknown>)["document"] = doc;
  (globalThis as Record<string, unknown>)["window"] = { matchMedia: () => ({ matches: true }), innerWidth: 1280, innerHeight: 800 };
  (globalThis as Record<string, unknown>)["location"] = { hostname: "127.0.0.1", pathname: "/", search: "", hash: "" };
  (globalThis as Record<string, unknown>)["localStorage"] = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  (globalThis as Record<string, unknown>)["requestAnimationFrame"] = (fn: () => void) => { fn(); return 0; };

  try {
    // @ts-expect-error browser ES module has no .d.ts declaration file
    const mod = await import("../../src/ui/public/js/diagram.js") as { renderDiagram: (opts?: Record<string, unknown>) => FakeNode[] };
    const [root] = mod.renderDiagram({ chatId: null });
    assert.ok(root instanceof FakeNode, "renderDiagram returns root element");
    const bar = root.children.find((c): c is FakeNode => c instanceof FakeNode && c.attrs["class"] === "dg-bar");
    assert.ok(bar, "diagram toolbar .dg-bar exists");
    const strayTexts = bar.children.filter((c): c is string => typeof c === "string");
    assert.deepEqual(strayTexts, [], `toolbar should not contain coerced text nodes like "false", got: ${JSON.stringify(strayTexts)}`);
  } finally {
    (globalThis as Record<string, unknown>)["document"] = prevDoc;
    (globalThis as Record<string, unknown>)["window"] = prevWin;
    (globalThis as Record<string, unknown>)["location"] = prevLoc;
    (globalThis as Record<string, unknown>)["localStorage"] = prevLS;
    (globalThis as Record<string, unknown>)["requestAnimationFrame"] = prevRAF;
  }
});
