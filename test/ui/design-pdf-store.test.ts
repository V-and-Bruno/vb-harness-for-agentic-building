// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { test } from "node:test";
import { ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { buildDesignPdf, parseDesignPdfInput, saveDesignPdf } from "../../src/ui/design-pdf.ts";
import { DesignStore } from "../../src/ui/design-store.ts";
import { Workbench } from "../../src/ui/workbench.ts";

function withTmp(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), "vbh-design-pdf-"));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("parseDesignPdfInput and buildDesignPdf produce a valid PDF 1.4 buffer", () => {
  assert.throws(() => parseDesignPdfInput({}), ParseError);
  const input = parseDesignPdfInput({
    title: "Q1 SEO Growth Plan",
    brand: "Acme Bakery",
    heading: "Q1 SEO & Content Roadmap",
    subhead: "Prioritized technical fixes and local landing pages for 90 days.",
    accent: "#1f8f5f",
    metrics: [
      { label: "Target traffic", value: "+45%" },
      { label: "Landing pages", value: "12" },
    ],
    sections: [
      { title: "Technical SEO", summary: "Fix crawl and Core Web Vitals.", items: ["Add XML sitemap", "Compress hero images"] },
      { title: "Local Pages", summary: "Launch neighborhood pages.", items: ["Downtown delivery", "Weekend catering"] },
    ],
  });
  const buf = buildDesignPdf(input);
  const text = buf.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4\n"));
  assert.ok(text.includes("%%EOF"));
  assert.ok(text.includes("Q1 SEO & Content Roadmap"));
  assert.ok(text.includes("Add XML sitemap"));
});

test("saveDesignPdf writes to outDir and deduplicates filenames", withTmp((dir) => {
  const input = parseDesignPdfInput({ title: "Growth Plan", subhead: "Summary", sections: [{ title: "Step 1", summary: "Do it", items: [] }] });
  const first = saveDesignPdf(input, {}, dir);
  assert.equal(first.filename, "growth-plan.pdf");
  assert.ok(fs.existsSync(first.path));
  assert.ok(first.bytes > 200);

  const second = saveDesignPdf(input, {}, dir);
  assert.equal(second.filename, "growth-plan-2.pdf");
  assert.ok(fs.existsSync(second.path));
}));

test("DesignStore persists per-chat designs and gates cross-session access on user permission", withTmp((dir) => {
  const store = new DesignStore(dir);
  const d1 = store.save({ chatId: "chat-a", title: "SEO Plan", mood: "crisp", accent: "#2563eb", sections: [{ title: "Audit", summary: "Check vitals", items: ["LCP < 2s"] }] });
  const d2 = store.save({ chatId: "chat-a", title: "Landing Hero", mood: "night", accent: "#7c3aed" });
  const d3 = store.save({ chatId: "chat-b", title: "Pricing Page", mood: "cosy", accent: "#d9483b" });

  const listA = store.listFor("chat-a");
  assert.equal(listA.current.length, 2);
  assert.equal(listA.others.length, 1);
  assert.equal(listA.others[0]?.permitted, false);

  // Before permission, chat-a model only sees its own designs and d3 is listed under availableToRequest.
  const before = store.accessibleTo("chat-a");
  assert.deepEqual(before.own.map((d) => d.id).sort(), [d1.id, d2.id].sort());
  assert.equal(before.shared.length, 0);
  assert.equal(before.availableToRequest[0]?.id, d3.id);

  // Grant permission for chat-a to read d3.
  store.setPermission("chat-a", d3.id, true);
  const after = store.accessibleTo("chat-a");
  assert.equal(after.shared.length, 1);
  assert.equal(after.shared[0]?.id, d3.id);
  assert.equal(after.availableToRequest.length, 0);

  // Removing d3 cleans up share grants too.
  assert.equal(store.remove(d3.id), true);
  assert.equal(store.accessibleTo("chat-a").shared.length, 0);
}));

test("Workbench read_session_designs and update_design with sections/metrics work together", withTmp(async (dir) => {
  const store = new DesignStore(dir);
  const emitted: [string, unknown][] = [];
  const bench = new Workbench({
    reading: null,
    mcp: [],
    helpers: [],
    skills: { store: null, on: [] },
    designCanvas: true,
    designStore: {
      read: () => store.accessibleTo("chat-1") as unknown as Record<string, unknown>,
      save: (patch) => { store.save({ chatId: "chat-1", ...patch }); },
    },
    events: { closed: false, event: (name, data) => { emitted.push([name, data]); } },
  });
  assert.ok(bench.definitions.some((d) => d.function.name === "read_session_designs"));

  const [upd] = await bench.run([{
    name: "update_design",
    arguments: {
      title: "Growth Brief",
      heading: "90-Day Growth Plan",
      metrics: [{ label: "Conversion", value: "4.2%" }],
      sections: [{ title: "Acquisition", summary: "Organic + referrals", items: ["Publish 4 guides"] }],
    },
  }]);
  assert.match(upd ?? "", /Updated the live Design canvas/);
  assert.equal(emitted.some(([n]) => n === "design"), true);

  const [readOut] = await bench.run([{ name: "read_session_designs", arguments: {} }]);
  assert.match(readOut ?? "", /Growth Brief/);
  assert.match(readOut ?? "", /Publish 4 guides/);
}));
