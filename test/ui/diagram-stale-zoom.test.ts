// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {
  readonly tag: string;
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, ((ev?: unknown) => void)[]> = {};
  readonly classList = { add: () => {}, remove: () => {}, contains: () => false };
  readonly style: Record<string, unknown> = { setProperty: () => {} };
  readonly dataset: Record<string, string> = {};
  children: (FakeNode | string)[] = [];
  textContent = "";
  hidden = false;
  value = "";
  isConnected = true;
  nextElementSibling: FakeNode | null = null;
  clientWidth = 300;
  clientHeight = 200;

  constructor(tag: string) { this.tag = tag; }
  closest(): FakeNode | null { return null; }
  after(): void {}
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  addEventListener(name: string, fn: (ev?: unknown) => void): void {
    (this.listeners[name] ??= []).push(fn);
  }
  dispatch(name: string): void {
    for (const fn of this.listeners[name] ?? []) fn({ target: this });
  }
  append(...items: unknown[]): void {
    for (const item of items) {
      if (item === undefined) continue;
      this.children.push(item instanceof FakeNode ? item : String(item));
    }
  }
  replaceChildren(...items: unknown[]): void {
    this.children = [];
    for (const item of items) {
      this.children.push(item instanceof FakeNode ? item : String(item));
    }
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }
  remove(): void {}
}

function findAll(node: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (pred(node)) out.push(node);
  for (const ch of node.children) if (ch instanceof FakeNode) findAll(ch, pred, out);
  return out;
}

function labelOf(node: FakeNode): string {
  const parts: string[] = [];
  if (node.textContent) parts.push(node.textContent);
  for (const ch of node.children) {
    if (typeof ch === "string") parts.push(ch);
    else parts.push(labelOf(ch));
  }
  return parts.join("").trim();
}

test("Diagram toolbar updates zoom percentage back to 100% when source becomes invalid or empty", async () => {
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
    const [root] = mod.renderDiagram({
      chatId: "stale-zoom-test",
      diagram: {
        title: "Wide",
        code: "flowchart LR\n  A[One] --> B[Two] --> C[Three] --> D[Four] --> E[Five]",
      },
    });
    const bar = root!.children.find((c): c is FakeNode => c instanceof FakeNode && c.attrs["class"] === "dg-bar")!;
    const editor = root!.children.find((c): c is FakeNode => c instanceof FakeNode && c.attrs["class"] === "dg-editor")!;
    const textarea = findAll(editor, (n) => n.tag === "textarea")[0]!;
    const zoomLabel = () => findAll(bar, (n) => n.tag === "button" && /^\d+%$/.test(labelOf(n))).map(labelOf)[0];

    const initialZoom = zoomLabel();
    assert.ok(initialZoom && initialZoom !== "100%", `expected zoomed-out initial fit label, got ${initialZoom}`);

    // Invalid Mermaid resets viewport scale to 1; toolbar must reflect 100%.
    textarea.value = "pie title unsupported\n  \"A\" : 1";
    textarea.dispatch("input");
    assert.equal(zoomLabel(), "100%", `expected 100% after invalid syntax, got ${zoomLabel()}`);

    // Restore valid (zooms back out), then clear to empty: toolbar must reflect 100%.
    textarea.value = "flowchart LR\n  A[One] --> B[Two] --> C[Three] --> D[Four] --> E[Five]";
    textarea.dispatch("input");
    const refit = findAll(bar, (n) => n.tag === "button" && /^\d+%$/.test(labelOf(n)))[0]!;
    refit.dispatch("click");
    assert.ok(zoomLabel() !== "100%", `expected zoomed-out fit before empty test, got ${zoomLabel()}`);
    textarea.value = "";
    textarea.dispatch("input");
    assert.equal(zoomLabel(), "100%", `expected 100% after clearing code, got ${zoomLabel()}`);
  } finally {
    (globalThis as Record<string, unknown>)["document"] = prevDoc;
    (globalThis as Record<string, unknown>)["window"] = prevWin;
    (globalThis as Record<string, unknown>)["location"] = prevLoc;
    (globalThis as Record<string, unknown>)["localStorage"] = prevLS;
    (globalThis as Record<string, unknown>)["requestAnimationFrame"] = prevRAF;
  }
});
