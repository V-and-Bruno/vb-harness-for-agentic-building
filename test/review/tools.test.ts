// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { LocalDocs, sectionize } from "../../src/evidence/local-docs.ts";
import { Retriever } from "../../src/evidence/retrieve.ts";
import { tokenize } from "../../src/evidence/text-index.ts";
import { type Framework, detectFramework, frameworkLine, lockedVersion, majorOfRange } from "../../src/evidence/version.ts";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { RepoMap } from "../../src/repo/map.ts";
import { FetchTools, research } from "../../src/review/tools.ts";
import { type Reply, ok, textOf, withLlm } from "../support/fake-llm.ts";
import { testClient, withDir, writeFiles } from "../support/helpers.ts";
import { MAP_PROTECTED, writeMap } from "../support/map-fixture.ts";
import { toolReply } from "../support/run-fixture.ts";

const FENCED = /^<untrusted-data id="[0-9a-f]+">\n.*\n<\/untrusted-data id="[0-9a-f]+">$/s;
const withTools = (body: (t: { root: string; tmp: string; tools: FetchTools }) => void | Promise<void>) => withDir((tmp) => {
  const root = writeMap(tmp);
  return body({ root, tmp, tools: new FetchTools({ root, protectedPaths: MAP_PROTECTED, map: new RepoMap(root, { cacheDir: null, protectedPaths: MAP_PROTECTED }), retriever: null }) });
});

test("read_file is numbered, fenced and remembered", () => withTools(({ root, tools }) => {
  const out = tools.call("read_file", { path: "src/lib/price.ts", start_line: 3, end_line: 4 });
  assert.match(out, FENCED);
  assert.ok(out.includes("src/lib/price.ts lines 3-4 of 6:\n    3  export function price(n: number): number {"));
  const seen = [...tools.seen.values()].join();
  assert.ok(seen.includes("return n * (1 + rate);") && !seen.includes("import { rate }"), "only the fetched lines count as seen");
  writeFiles(root, { "huge.txt": "x".repeat(2 * 1024 * 1024 + 1) });
  assert.match(tools.call("read_file", { path: "huge.txt", start_line: 1, end_line: 5 }), /error: huge\.txt is 2048 KB/);
}));

test("protected and outside paths are refused", () => withTools(({ tools }) => {
  for (const path of [".env", "tools/check.ts", "../outside.txt", "/etc/passwd", ".git/config", ".git./config"]) {
    const out = tools.call("read_file", { path, start_line: 1, end_line: 5 });
    assert.ok(out.includes("error: ") && !out.includes("SECRET"), path);
  }
  assert.equal(tools.seen.size, 0);
}));

test("find_symbol shows declarations, and unknown tools get an error", () => withTools(({ tools }) => {
  const out = tools.call("find_symbol", { name: "rate" });
  assert.ok(out.includes("src/lib/tax.ts (ts") && out.includes("export const rate = 0.2;"));
  assert.match(tools.call("find_symbol", { name: "nothing" }), /not exported by any file/);
  assert.match(tools.call("find_symbol", { name: "a b; rm" }), /no symbol name/);
  assert.match(tools.call("run_shell", { cmd: "ls" }), /unknown tool "run_shell"/);
  assert.deepEqual(tools.definitions().map((d) => (d["function"] as Json)["name"]), ["read_file", "find_symbol"], "no docs tool without docs");
}));

const investigate = (chat: (i: number) => Reply, o: { native: boolean; maxCalls: number }, check: (r: Awaited<ReturnType<typeof research>>, tools: FetchTools, bodies: Json[]) => void) =>
  withTools(({ tmp, tools }) => withLlm({ chat: (_, i) => chat(i) }, async (llm) => {
    const client = testClient(llm.baseUrl, tmp, { caps: { toolCalls: o.native ? "native" : "none" } });
    check(await research({ client, role: "verifier", system: "s untrusted", user: "u", label: "t", tools, maxCalls: o.maxCalls }), tools, llm.chats);
  }));

test("lookups run until the limit, without a wasted call after it", () => investigate(() => toolReply("find_symbol", { name: "rate" }), { native: true, maxCalls: 2 }, (history, tools, bodies) => {
  assert.deepEqual([tools.calls, bodies.length, bodies.every((b) => "tools" in b)], [2, 2, true]);
  const results = history.filter((m) => m.role === "tool");
  assert.ok(results.length === 2 && results.every((m) => FENCED.test(textOf(m))));
}));

test("broken arguments get an error back", () => investigate((i) => (i === 0 ? ok("", { tool_calls: [{ id: "b1", type: "function", function: { name: "read_file", arguments: "{bad" } }] }) : ok("DONE")),
  { native: true, maxCalls: 2 }, (history) => assert.ok(textOf(history.find((m) => m.role === "tool")).includes("error: invalid JSON in tool arguments"))));

test("a model without tool calls asks by JSON", () => {
  const replies = [{ lookup: { tool: "read_file", args: { path: "src/lib/tax.ts", start_line: 1, end_line: 1 } } }, { done: true }];
  return investigate((i) => ok(JSON.stringify(replies[Math.min(i, 1)])), { native: false, maxCalls: 6 }, (history, tools, bodies) => {
    assert.deepEqual([history.at(-1)?.role, tools.calls, bodies.some((b) => "tools" in b)], ["assistant", 1, false]);
    const messages = (b: Json | undefined) => b?.["messages"] as { content: string }[];
    assert.ok(messages(bodies[0])[0]?.content.includes('{"lookup": {"tool": "<name>"'));
    assert.ok(messages(bodies.at(-1)).at(-1)?.content.includes("Tool result:\n<untrusted-data"));
  });
});

// --- evidence from the official docs ---

const SINCE = "import Since from '~/components/Since.astro';";
const COMPONENTS = `---
title: Components
---
${SINCE}

## HTML Components

Astro supports importing and using \`.html\` files as components.

A \`<slot />\` element inside an HTML component will work as it would in an Astro component. In order to use the HTML Web Component Slot element instead, add \`is:inline\` to your \`<slot>\` element.

\`\`\`html
## not a heading inside a code fence
\`\`\`
`;
const DIRECTIVES = `---
title: Template directives reference
---

### \`client:only\`

<Since v="7.3.0" />

\`client:only={string}\` skips HTML server rendering, and renders only on the client. You must pass the component's correct framework as a value.

<Since v="13.6.0" pkg="@astrojs/cloudflare" />
`;
const withDocs = (body: (docs: LocalDocs, tmp: string) => void) => withDir((tmp) => {
  const en = "docs/src/content/docs/en";
  writeFiles(tmp, { [`${en}/basics/astro-components.mdx`]: COMPONENTS, [`${en}/reference/directives-reference.mdx`]: DIRECTIVES,
    [`${en}/guides/upgrade-to/v7.mdx`]: "---\ntitle: Upgrade to v7\n---\n\n## Breaking changes\n\nSome text about upgrading to Astro 7 here.\n" });
  body(LocalDocs.load(join(tmp, "docs"), join(tmp, "cache"))!, tmp);
});
const astro = (major: number | null): Framework => ({ known: major !== null, name: "Astro", package: "astro", declared: `^${major}`, installed: null, major, source: "package.json (range)", notes: [] });

test("docs are split by heading, and their version is read from the docs", () => withDocs((docs, tmp) => {
  const [section, ...more] = sectionize("en/basics/astro-components.mdx", COMPONENTS);
  assert.deepEqual([section?.heading, more], ["HTML Components", []], "headings inside code fences are ignored");
  assert.ok((section?.lineStart ?? 0) >= 6);
  assert.deepEqual([docs.documentsUpTo, docs.major], ["7.3.0", 7], "integration versions (pkg=...) are ignored");
  assert.equal(docs.search("slot html component is:inline", 1)[0]?.doc.slug, "basics/astro-components");
  assert.deepEqual(tokenize("is:inline Astro.props the"), ["is:inline", "inline", "astro.props", "astro", "props"]);
  writeFiles(tmp, { "docs/.git/HEAD": `${"a".repeat(40)}\n` });
  LocalDocs.load(join(tmp, "docs"), join(tmp, "c2"));
  assert.ok(fs.existsSync(join(tmp, "c2/docs-local-aaaaaaaaaaaa.json")), "cached per docs commit");
}));

test("the framework's version: the lockfile wins, and a range counts only when it names one major", () => withDir((repo) => {
  assert.equal(lockedVersion("package-lock.json", JSON.stringify({ packages: { "node_modules/astro": { version: "7.3.2" } } }), "astro"), "7.3.2");
  assert.equal(lockedVersion("yarn.lock", 'astro@^6.1.0:\n  version "6.4.8"\n', "astro"), "6.4.8");
  assert.deepEqual(["^7.3.2", ">=6.0.0 <7.0.0", "*", "6 || 7"].map(majorOfRange), [7, 6, null, null]);
  writeFiles(repo, { "package.json": JSON.stringify({ dependencies: { astro: "*" } }) });
  assert.match(frameworkLine(detectFramework(repo, "Astro", "astro")), /version UNKNOWN/);
  writeFiles(repo, { "package-lock.json": JSON.stringify({ packages: { "node_modules/astro": { version: "7.1.0" } } }) });
  const found = detectFramework(repo, "Astro", "astro");
  assert.deepEqual([found.known, found.major, frameworkLine(found)], [true, 7, "Framework: Astro 7.1.0 (from package-lock.json, declared *)"]);
}));

test("evidence is labelled by version, and says what is missing", () => withDocs((docs) => {
  const query = "slot inside HTML component is:inline";
  const now = new Retriever(astro(7), docs);
  const [e] = now.lookup(query).evidence;
  assert.deepEqual([e?.versionMatched, e?.id, now.get("E1") === e], [true, "E1", true]);
  assert.match(e?.ref ?? "", /basics\/astro-components\.mdx#L\d+-L\d+/);
  assert.ok(e?.excerpt.includes("add `is:inline` to your `<slot>` element"));
  const old = new Retriever(astro(6), docs).lookup(query);
  assert.ok(old.evidence.length > 0 && old.evidence.every((x) => !x.versionMatched) && old.notes.some((n) => n.includes("not evidence for 6")));
  const unknown = new Retriever(astro(null), docs);
  assert.ok(unknown.lookup("client:only framework value").notes.some((n) => n.includes("version unknown")));
  const none = unknown.lookup("kubernetes helm chart ingress");
  assert.ok(none.evidence.length === 0 && none.notes.includes("no relevant evidence found"));
  assert.match(unknown.lookup("https://evil.example/x").notes.join(), /rejected query/);
}));
