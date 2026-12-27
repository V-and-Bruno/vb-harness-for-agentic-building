// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { type Json, isObject } from "../parse.ts";

// Low-token Q/A manual, starter templates, and syntax helper for Diagram Mode (Mermaid).
// Designed like vb-scoot's manual: tiny menu first, on-demand Q/A topics, and selectable starter templates/components.

export const DIAGRAM_THEMES = ["auto", "ocean", "warm", "forest", "mono"] as const;
export type DiagramTheme = (typeof DIAGRAM_THEMES)[number];

export interface DiagramTemplate {
  id: string;
  label: string;
  type: string;
  code: string;
}

export const DIAGRAM_TEMPLATES: readonly DiagramTemplate[] = [
  {
    id: "web-app",
    label: "Web App Architecture",
    type: "flowchart",
    code: `flowchart LR
  User(["User Browser"]) --> CDN["Edge CDN"]
  CDN --> Web["Web App"]
  Web --> API["API Server"]
  API --> DB[("Primary Database")]
  API --> Cache[("Redis Cache")]`,
  },
  {
    id: "api-auth",
    label: "API Auth Sequence",
    type: "sequence",
    code: `sequenceDiagram
  participant Client
  participant API
  participant Auth
  Client->>API: POST /login
  API->>Auth: Verify credentials
  Auth-->>API: Signed token
  API-->>Client: 200 OK + session cookie`,
  },
  {
    id: "ci-pipeline",
    label: "CI/CD Pipeline",
    type: "flowchart",
    code: `flowchart LR
  Push(["Git Push"]) --> Lint["Typecheck & Lint"]
  Lint --> Tests["Unit & E2E Tests"]
  Tests --> Gate{"All green?"}
  Gate -->|Yes| Build["Build Artifact"]
  Gate -->|No| Fix["Notify Author"]
  Build --> Deploy(["Deploy to Production"])`,
  },
  {
    id: "data-model",
    label: "Data Model (ER)",
    type: "er",
    code: `erDiagram
  USER ||--o{ ORDER : places
  ORDER ||--|{ LINE_ITEM : contains
  PRODUCT ||--o{ LINE_ITEM : referenced_by`,
  },
  {
    id: "state-machine",
    label: "Order State Machine",
    type: "state",
    code: `stateDiagram-v2
  [*] --> Draft
  Draft --> Pending : submit
  Pending --> Paid : payment_ok
  Pending --> Cancelled : timeout
  Paid --> Shipped : dispatch
  Shipped --> [*]`,
  },
  {
    id: "user-journey",
    label: "Onboarding Flow",
    type: "flowchart",
    code: `flowchart TD
  Start(["Landing Page"]) --> Signup["Create Account"]
  Signup --> Setup["Pick Starter Template"]
  Setup --> Preview["Live Preview"]
  Preview --> Happy{"Ready to publish?"}
  Happy -->|Yes| Live(["Site Live"])
  Happy -->|Tweak| Setup`,
  },
  {
    id: "microservices",
    label: "Event-Driven Services",
    type: "flowchart",
    code: `flowchart LR
  subgraph Edge ["Public Edge"]
    GW["API Gateway"]
  end
  subgraph Core ["Core Services"]
    Orders["Orders Service"]
    Billing["Billing Service"]
    Notify["Notifications"]
  end
  GW --> Orders
  Orders -.->|order.created| Billing
  Billing -.->|payment.ok| Notify`,
  },
  {
    id: "decision-tree",
    label: "Decision Tree",
    type: "flowchart",
    code: `flowchart TD
  Q1{"Need real-time sync?"}
  Q1 -->|Yes| WS["Use WebSockets / SSE"]
  Q1 -->|No| Q2{"Heavy compute?"}
  Q2 -->|Yes| Queue["Background Job Queue"]
  Q2 -->|No| REST["Simple HTTP Endpoint"]`,
  },
];

const MANUAL_TOPICS: Record<string, string> = {
  menu: [
    "Diagram Mode (Mermaid) - low-token assisted catalog:",
    "- Diagram types: flowchart, sequence, state, er, mindmap, timeline",
    `- Starter templates (pass template="..." to update_diagram): ${DIAGRAM_TEMPLATES.map((t) => t.id).join(", ")}`,
    "- Incremental flowchart building: pass addNode {id, label, shape} and/or addEdge {from, to, label, style} to update_diagram",
    "- Shapes: box [A], rounded (A), pill ([A]), diamond {A}, database [(A)], circle ((A)), subroutine [[A]]",
    `- Themes: ${DIAGRAM_THEMES.join(", ")}`,
    "- Q/A help topics (pass topic=\"...\" to diagram_manual): flowchart, sequence, state, er, mindmap, timeline, qa-quoting, qa-arrows, qa-subgraphs, qa-layout",
  ].join("\n"),

  flowchart: [
    "Q: How do I write a clean flowchart?",
    "A: Start with `flowchart TD` (top-down) or `flowchart LR` (left-right). Put labels with punctuation in double quotes.",
    "```mermaid",
    "flowchart LR",
    '  A(["Start"]) --> B["Process"]',
    '  B --> C{"Valid?"}',
    '  C -->|Yes| D[("Save")]',
    '  C -->|No| E["Show Error"]',
    "```",
  ].join("\n"),

  sequence: [
    "Q: How do I write a sequence diagram?",
    "A: Start with `sequenceDiagram`, declare `participant`s in order, use `->>` for requests and `-->>` for replies.",
    "```mermaid",
    "sequenceDiagram",
    "  participant User",
    "  participant App",
    "  User->>App: Click Save",
    "  App-->>User: Saved OK",
    "```",
  ].join("\n"),

  state: [
    "Q: How do I write a state machine?",
    "A: Start with `stateDiagram-v2`, use `[*]` for start/end, and `A --> B : trigger` for transitions.",
    "```mermaid",
    "stateDiagram-v2",
    "  [*] --> Idle",
    "  Idle --> Running : start",
    "  Running --> Done : finish",
    "  Done --> [*]",
    "```",
  ].join("\n"),

  er: [
    "Q: How do I write an ER diagram?",
    "A: Start with `erDiagram` and connect uppercase entities with `||--o{` (one-to-many) or `||--|{` (one-to-one+).",
    "```mermaid",
    "erDiagram",
    "  CUSTOMER ||--o{ INVOICE : has",
    "  INVOICE ||--|{ ITEM : contains",
    "```",
  ].join("\n"),

  mindmap: [
    "Q: How do I write a mindmap?",
    "A: Start with `mindmap`, put one root node on line 2, and indent children by 2 spaces.",
    "```mermaid",
    "mindmap",
    "  Product Launch",
    "    Design",
    "      Landing Page",
    "      Brand Kit",
    "    Engineering",
    "      API",
    "      Tests",
    "```",
  ].join("\n"),

  timeline: [
    "Q: How do I write a timeline?",
    "A: Start with `timeline`, optional `title ...`, then `Period : Milestone` lines.",
    "```mermaid",
    "timeline",
    "  title Release Roadmap",
    "  Week 1 : Prototype",
    "  Week 2 : Beta Testing",
    "  Week 3 : Public Launch",
    "```",
  ].join("\n"),

  "qa-quoting": [
    "Q: Why did my node label break Mermaid?",
    "A: Parentheses (), brackets [], colons :, or quotes inside labels must be wrapped in double quotes.",
    'Good: `A["API (v2): Auth"]`',
    "Bad:  `A[API (v2): Auth]`",
  ].join("\n"),

  "qa-arrows": [
    "Q: Which arrow styles are supported?",
    "A: Solid `-->`, dashed `-.->`, thick `==>`, plain line `---`. Add labels with `-->|label|` or `-- label -->`.",
  ].join("\n"),

  "qa-subgraphs": [
    "Q: How do I group nodes in subgraphs?",
    'A: Use `subgraph Id ["Group Title"]`, list nodes/edges inside, and close with `end` on its own line.',
  ].join("\n"),

  "qa-layout": [
    "Q: Should I use TD or LR?",
    "A: Use `flowchart LR` for pipelines/architectures (3 to 7 steps) and `flowchart TD` for decision trees or top-down hierarchies. Keep labels short (2 to 5 words).",
  ].join("\n"),
};

/** Return the compact menu or a focused Q/A topic for Diagram Mode. */
export function diagramManual(topic?: string): string {
  const key = (topic ?? "menu").trim().toLowerCase() || "menu";
  if (Object.hasOwn(MANUAL_TOPICS, key)) return MANUAL_TOPICS[key]!;
  return `Unknown topic "${key}".\n\n${MANUAL_TOPICS["menu"]!}`;
}

const VALID_HEADER = /^(?:flowchart\s+(?:TD|TB|LR|RL|BT)|graph\s+(?:TD|TB|LR|RL|BT)|sequenceDiagram|stateDiagram-v2|stateDiagram|erDiagram|mindmap|timeline)\b/;
const NODE_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,40}$/;
const MAX_CODE = 24_000;

export function validateMermaid(raw: string): { ok: true; code: string } | { ok: false; error: string; hint: string } {
  const code = raw.replace(/\r\n/g, "\n").trim();
  if (code === "") return { ok: false, error: "Diagram code is empty.", hint: "Pass template=\"web-app\" or call diagram_manual() to see options." };
  if (code.length > MAX_CODE) return { ok: false, error: "Diagram code is too large (max 24 KB).", hint: "Split into smaller focused diagrams." };
  const lines = code.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("%%"));
  const first = lines[0] ?? "";
  if (!VALID_HEADER.test(first)) {
    return {
      ok: false,
      error: `Unrecognized diagram header "${first.slice(0, 60)}".`,
      hint: "Start with flowchart TD, flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram, mindmap, or timeline. Call diagram_manual() for examples.",
    };
  }
  if (/^(?:flowchart|graph)\b/.test(first)) {
    let depth = 0;
    for (const line of lines) {
      if (/^subgraph\b/.test(line)) depth += 1;
      else if (line === "end") depth -= 1;
      if (depth < 0) return { ok: false, error: "Extra `end` with no matching `subgraph`.", hint: "Call diagram_manual({ topic: \"qa-subgraphs\" })." };
    }
    if (depth > 0) return { ok: false, error: `Missing ${depth} closing \`end\` for subgraph.`, hint: "Close every `subgraph` with `end` on its own line." };
  }
  return { ok: true, code };
}

function formatNode(id: string, label: string, shape: string): string {
  const safe = label.replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  switch (shape) {
    case "rounded": return `${id}("${safe}")`;
    case "pill": return `${id}(["${safe}"])`;
    case "diamond": return `${id}{"${safe}"}`;
    case "database": return `${id}[("${safe}")]`;
    case "circle": return `${id}(("${safe}"))`;
    case "subroutine": return `${id}[["${safe}"]]`;
    default: return `${id}["${safe}"]`;
  }
}

function formatEdge(from: string, to: string, label: string, style: string): string {
  const arrow = style === "dashed" ? "-.->" : style === "thick" ? "==>" : style === "line" ? "---" : "-->";
  const safe = label.replace(/[|\r\n]+/g, " ").trim().slice(0, 60);
  return safe === "" ? `${from} ${arrow} ${to}` : `${from} ${arrow}|${safe}| ${to}`;
}

const cleanStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\r\n]+/g, " ").trim().slice(0, max);
  return s === "" ? undefined : s;
};

/** Compose and validate an update_diagram tool call into a live diagram patch. */
export function composeDiagramPatch(
  args: Json,
  previousCode: string | null,
): { ok: true; patch: Json; code: string } | { ok: false; error: string } {
  const rawTheme = cleanStr(args["theme"], 20)?.toLowerCase();
  const theme: DiagramTheme = rawTheme && (DIAGRAM_THEMES as readonly string[]).includes(rawTheme) ? (rawTheme as DiagramTheme) : "auto";
  let title = cleanStr(args["title"], 80);
  const note = cleanStr(args["note"], 120);
  let code: string | null = null;

  const templateId = cleanStr(args["template"], 40)?.toLowerCase();
  if (templateId !== undefined) {
    const tpl = DIAGRAM_TEMPLATES.find((t) => t.id === templateId);
    if (tpl === undefined) {
      return { ok: false, error: `Unknown template "${templateId}". Available: ${DIAGRAM_TEMPLATES.map((t) => t.id).join(", ")}.` };
    }
    code = tpl.code;
    title ??= tpl.label;
  }

  if (typeof args["code"] === "string" && args["code"].trim() !== "") {
    code = args["code"];
  }

  const addNode = isObject(args["addNode"]) ? args["addNode"] : null;
  const addEdge = isObject(args["addEdge"]) ? args["addEdge"] : null;
  if (addNode !== null || addEdge !== null) {
    let base = (code ?? previousCode ?? "flowchart TD").trim();
    if (!/^(?:flowchart|graph)\b/.test(base)) base = "flowchart TD";
    const extra: string[] = [];
    if (addNode !== null) {
      const id = cleanStr(addNode["id"], 40) ?? "";
      const label = cleanStr(addNode["label"], 80) ?? id;
      const shape = cleanStr(addNode["shape"], 20)?.toLowerCase() ?? "box";
      if (!NODE_ID.test(id)) return { ok: false, error: "addNode.id must start with a letter and use letters, numbers, _ or -." };
      extra.push(`  ${formatNode(id, label, shape)}`);
    }
    if (addEdge !== null) {
      const from = cleanStr(addEdge["from"], 40) ?? "";
      const to = cleanStr(addEdge["to"], 40) ?? "";
      const label = cleanStr(addEdge["label"], 60) ?? "";
      const style = cleanStr(addEdge["style"], 20)?.toLowerCase() ?? "solid";
      if (!NODE_ID.test(from) || !NODE_ID.test(to)) return { ok: false, error: "addEdge.from and addEdge.to must be valid node IDs." };
      extra.push(`  ${formatEdge(from, to, label, style)}`);
    }
    code = `${base}\n${extra.join("\n")}`;
  }

  if (code === null) {
    return { ok: false, error: "Provide `code`, `template`, or `addNode`/`addEdge`. Call `diagram_manual()` to see available templates and syntax." };
  }

  const checked = validateMermaid(code);
  if (!checked.ok) return { ok: false, error: `${checked.error} ${checked.hint}` };

  return {
    ok: true,
    code: checked.code,
    patch: {
      title: title ?? "Diagram",
      code: checked.code,
      theme,
      ...(note === undefined ? {} : { note }),
    },
  };
}
