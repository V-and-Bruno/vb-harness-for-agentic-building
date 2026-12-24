// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import { RepoMap } from "../../src/repo/map.ts";
import { withDir, writeFiles } from "../support/helpers.ts";
import { MAP_FILES, MAP_PROTECTED, writeMap } from "../support/map-fixture.ts";

const withMap = (body: (map: RepoMap, root: string, again: () => RepoMap, cache: string) => void | Promise<void>) => withDir((tmp) => {
  const root = writeMap(tmp);
  const cache = join(tmp, "cache");
  const again = () => new RepoMap(root, { cacheDir: cache, protectedPaths: MAP_PROTECTED });
  return body(again(), root, again, cache);
});

test("the map holds source files, their imports and the graph", () => withMap((map) => {
  assert.deepEqual(map.paths, ["lib/util.rb", "src/components/Price.astro", "src/content.config.ts", "src/lib/format.ts", "src/lib/price.ts", "src/lib/tax.ts",
    "src/pages/_draft.astro", "src/pages/blog/[slug].astro", "src/pages/index.astro"]);
  assert.equal(map.signature(".env"), null, "protected files are never described");
  assert.deepEqual(map.get("src/lib/price.ts")?.imports, ["src/lib/tax.ts"]);
  assert.deepEqual(map.get("src/lib/format.ts")?.imports, ["src/lib/price.ts"], "./price.js names price.ts; packages are dropped");
  assert.deepEqual(map.get("src/components/Price.astro")?.imports, ["src/lib/format.ts"], "~/ is src/");
  assert.deepEqual(map.importers("src/lib/price.ts"), ["src/lib/format.ts"]);
  assert.deepEqual(map.related("src/lib/price.ts", 1), ["src/lib/format.ts", "src/lib/tax.ts"]);
  assert.deepEqual(map.related("src/lib/price.ts", 2), ["src/lib/format.ts", "src/lib/tax.ts", "src/components/Price.astro"], "nearest first");
  assert.deepEqual(map.related("src/pages/index.astro", 4), ["src/components/Price.astro", "src/lib/format.ts", "src/lib/price.ts", "src/lib/tax.ts"]);
  assert.deepEqual([map.findSymbol("rate"), map.findSymbol("cost"), map.findSymbol("missing")], [["src/lib/tax.ts"], ["src/lib/format.ts"], []]);
}));

test("signatures show the surface, not the body", () => withMap((map) => {
  const sig = map.signature("src/lib/price.ts") ?? "";
  for (const part of ["imports: src/lib/tax.ts", "exports: price, ZERO", "export function price(n: number): number {"]) assert.ok(sig.includes(part), part);
  assert.ok(!sig.includes("return n"));
  assert.ok(map.signature("src/lib/format.ts")?.includes("exports: default, format, cost, z"));
  assert.ok(map.signature("src/components/Price.astro")?.includes("interface Props {\n  amount: number;\n  label?: { text: string };\n}"));
  assert.ok(map.signature("lib/util.rb")?.includes("def self.round(x) = x.round"));
}));

test("routes and collections are recognised", () => withMap((map) => {
  assert.deepEqual(["src/pages/index.astro", "src/pages/blog/[slug].astro", "src/pages/_draft.astro", "src/lib/price.ts"].map((p) => map.get(p)?.route), ["/", "/blog/[slug]", null, null]);
  assert.ok(map.get("src/pages/blog/[slug].astro")?.staticPaths);
  assert.deepEqual({ ...map.collections() }, { blog: "src/content.config.ts" });
}));

test("other frameworks, aliases and languages", () => withMap((_, root, again) => {
  writeFiles(root, {
    "pages/faq.astro": "---\n---\n<p>faq</p>\n", "app/(shop)/items/page.tsx": "export default function Page() {}\n", "src/routes/about/+page.svelte": "<h1>About</h1>\n",
    "tsconfig.json": '{\n  // comment\n  "compilerOptions": { "baseUrl": ".", "paths": { "#lib/*": ["src/lib/*"] } }\n}\n',
    "src/lib/reexport.ts": 'export {\n  type Foo,\n  bar as baz,\n} from "#lib/tax";\nexport * from "./price.js";\n',
    "src/lib/card.astro": "---\ninterface Props {\n  title: \"a { b }\";\n  /* } */\n  count: number;\n}\nconst blog = getCollection('blog');\n---\n<script>\nimport { rate } from './tax';\n</script>\n",
    "src/lib/mod.rb": "class Foo\n  attr_reader :name\n  def Foo.make; end\n  def name=(v); end\nend\nPoint = Data.define(:x, :y)\n",
    "src/lib/index.html": '<script src="./price.ts"></script><link href="./style.css">\n', "src/lib/style.css": '@import url("./theme.css");\n', "src/lib/theme.css": "body {}\n",
    "src/content.config.ts": "export const collections = {\n  posts: defineCollection({}),\n};\n",
  });
  const m = again();
  assert.deepEqual(["pages/faq.astro", "app/(shop)/items/page.tsx", "src/routes/about/+page.svelte"].map((p) => m.get(p)?.route), ["/faq", "/items", "/about"]);
  assert.deepEqual([m.get("src/lib/reexport.ts")?.imports, m.get("src/lib/reexport.ts")?.exports], [["src/lib/tax.ts", "src/lib/price.ts"], ["Foo", "baz"]]);
  assert.deepEqual(m.get("src/lib/card.astro")?.imports, ["src/lib/tax.ts"]);
  assert.ok(m.get("src/lib/card.astro")?.props?.includes("count: number;"));
  assert.deepEqual(m.get("src/lib/mod.rb")?.exports, ["Foo", "name", "make", "name=", "Point"]);
  assert.deepEqual(m.get("src/lib/index.html")?.imports, ["src/lib/price.ts", "src/lib/style.css"]);
  assert.deepEqual(m.get("src/lib/style.css")?.imports, ["src/lib/theme.css"]);
  assert.deepEqual({ ...m.collections() }, { posts: "src/content.config.ts" });
}));

test("a rescan parses only what changed", () => withMap((_, root, again, cache) => {
  const files = () => fs.readdirSync(join(cache, "map")).filter((f) => f.endsWith(".json")).map((f) => join(cache, "map", f));
  assert.equal(files().length, 9);
  const tax = files().find((f) => fs.readFileSync(f, "utf8").includes('"Rate"'))!;
  fs.writeFileSync(tax, fs.readFileSync(tax, "utf8").replace('"Rate"', '"fromCache"'));
  writeFiles(root, { "src/lib/price.ts": "export const price = 1;\n" });
  const fresh = again();
  assert.ok(fresh.get("src/lib/tax.ts")?.exports.includes("fromCache"), "unchanged files come from the cache");
  assert.deepEqual(fresh.get("src/lib/price.ts")?.imports, []);
  assert.equal(files().length, 10);
}));

test("summaries are made once per content, and a failure is not retried in the same run", () => withMap(async (map, _root, again) => {
  const calls: string[] = [];
  const make = async (path: string) => (calls.push(path), `Computes ${path}.`);
  assert.equal(await map.summary("src/lib/tax.ts", make), "Computes src/lib/tax.ts.");
  assert.equal(await again().summary("src/lib/tax.ts", make), "Computes src/lib/tax.ts.");
  assert.equal(calls.length, 1);
  assert.deepEqual([await map.summary("src/lib/price.ts"), await map.summary(".env", make)], [null, null]);
  let tries = 0;
  for (let i = 0; i < 2; i += 1) assert.equal(await map.summary("src/lib/price.ts", async () => ((tries += 1), null)), null);
  assert.equal(tries, 1);
  assert.equal(await map.summary("src/lib/format.ts", async () => "Only a preamble:"), null);
  assert.equal(await map.summary("src/content.config.ts", async () => "Here is a summary:\nDefines the blog."), "Defines the blog.");
  assert.ok(MAP_FILES["src/lib/tax.ts"]);
}));
