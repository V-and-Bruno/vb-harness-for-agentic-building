// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "../../src/errors.ts";
import { openProjectFolder } from "../../src/projects.ts";
import { DIAGRAM_TEMPLATES, composeDiagramPatch, diagramManual, validateMermaid } from "../../src/ui/diagram-manual.ts";
import { Workbench } from "../../src/ui/workbench.ts";

test("diagramManual returns a compact low-token menu and focused Q/A topics", () => {
  const menu = diagramManual();
  assert.ok(menu.length < 1100, `menu should stay low-token, got ${menu.length} chars`);
  assert.match(menu, /flowchart, sequence, state, er, mindmap, timeline/);
  for (const tpl of DIAGRAM_TEMPLATES) assert.ok(menu.includes(tpl.id), `menu lists template ${tpl.id}`);
  assert.match(diagramManual("qa-quoting"), /double quotes/i);
  assert.match(diagramManual("sequence"), /sequenceDiagram/);
  assert.match(diagramManual("unknown-topic"), /Unknown topic/);
});

test("validateMermaid checks headers and subgraph balance with helpful hints", () => {
  for (const tpl of DIAGRAM_TEMPLATES) {
    const res = validateMermaid(tpl.code);
    assert.equal(res.ok, true, `template ${tpl.id} must validate`);
  }
  const badHeader = validateMermaid("notADiagram\n  A --> B");
  assert.equal(badHeader.ok, false);
  assert.match(badHeader.hint, /diagram_manual/);

  const unclosed = validateMermaid("flowchart LR\n  subgraph Box\n  A --> B");
  assert.equal(unclosed.ok, false);
  assert.match(unclosed.error, /closing `end`/);
});

test("composeDiagramPatch supports starter templates and incremental addNode/addEdge", () => {
  const fromTpl = composeDiagramPatch({ template: "api-auth", theme: "ocean" }, null);
  assert.equal(fromTpl.ok, true);
  assert.equal(fromTpl.patch["theme"], "ocean");
  assert.match(String(fromTpl.patch["code"]), /sequenceDiagram/);

  const step1 = composeDiagramPatch({ addNode: { id: "Web", label: "Web App", shape: "pill" } }, null);
  assert.equal(step1.ok, true);
  const step2 = composeDiagramPatch({ addNode: { id: "DB", label: "Postgres", shape: "database" }, addEdge: { from: "Web", to: "DB", label: "SQL" } }, step1.code);
  assert.equal(step2.ok, true);
  assert.match(step2.code, /Web\(\["Web App"\]\)/);
  assert.match(step2.code, /DB\[\("Postgres"\)\]/);
  assert.match(step2.code, /Web -->\|SQL\| DB/);
});

test("Workbench diagram_manual and update_diagram tools work end to end and emit diagram events", async () => {
  const emitted: [string, unknown][] = [];
  const bench = new Workbench({
    reading: null,
    mcp: [],
    helpers: [],
    skills: { store: null, on: [] },
    diagramCanvas: true,
    events: { closed: false, event: (name, data) => { emitted.push([name, data]); } },
  });
  assert.ok(bench.definitions.some((d) => d.function.name === "diagram_manual"));
  assert.ok(bench.definitions.some((d) => d.function.name === "update_diagram"));

  const [manualOut] = await bench.run([{ name: "diagram_manual", arguments: {} }]);
  assert.match(manualOut ?? "", /low-token assisted catalog/);

  const [updateOut] = await bench.run([{ name: "update_diagram", arguments: { template: "ci-pipeline", note: "Loaded CI pipeline" } }]);
  assert.match(updateOut ?? "", /Updated the live Diagram canvas/);
  const ev = emitted.find(([name]) => name === "diagram");
  assert.ok(ev);
  assert.equal((ev[1] as Record<string, unknown>)["title"], "CI/CD Pipeline");
});

test("openProjectFolder refuses non-existent folders before spawning anything", async () => {
  await assert.rejects(() => openProjectFolder("/definitely/not/a/real/folder/xyz-9999", {}), ConfigError);
});
