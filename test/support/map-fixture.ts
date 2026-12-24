// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { join } from "../../src/fsx.ts";
import { writeFiles } from "./helpers.ts";

/** A small Astro-like tree for the context map and packing tests. */
export const MAP_FILES: Record<string, string> = {
  "src/lib/tax.ts": "export const rate = 0.2;\nexport type Rate = number;\n",
  "src/lib/price.ts": 'import { rate } from "./tax";\n\nexport function price(n: number): number {\n  return n * (1 + rate);\n}\nexport const ZERO = 0;\n',
  "src/lib/format.ts": 'import { price } from "./price.js";\nimport { z } from "zod";\n\nexport default function format(n: number): string {\n  return price(n).toFixed(2);\n}\nexport { price as cost, z };\n',
  "src/components/Price.astro": '---\nimport format from "~/lib/format";\ninterface Props {\n  amount: number;\n  label?: { text: string };\n}\nconst { amount } = Astro.props;\n---\n<span>{format(amount)}</span>\n',
  "src/pages/index.astro": '---\nimport Price from "../components/Price.astro";\n---\n<Price amount={1} />\n',
  "src/pages/blog/[slug].astro": "---\nexport async function getStaticPaths() { return []; }\n---\n<h1>post</h1>\n",
  "src/pages/_draft.astro": "<p>draft</p>\n",
  "src/content.config.ts": 'import { defineCollection, z } from "astro:content";\nconst blog = defineCollection({ schema: z.object({ title: z.string() }) });\nexport const collections = { blog };\n',
  "lib/util.rb": "module Util\n  def self.round(x) = x.round\nend\n",
  "dist/bundle.js": "built\n", "package-lock.json": "{}\n", "public/vendor.min.js": "min\n", "src/lib/wide.js": `${"x".repeat(2000)}\n`,
  ".env": "SECRET=placeholder\n", "tools/check.ts": "export const tool = 1;\n",
};
export const MAP_PROTECTED = [".env*", "tools/**"];

/** @returns the root, with MAP_FILES written */
export function writeMap(tmp: string): string {
  const root = join(tmp, "wt");
  writeFiles(root, MAP_FILES);
  return root;
}
