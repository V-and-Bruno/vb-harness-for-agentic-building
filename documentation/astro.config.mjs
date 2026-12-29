// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { readFileSync } from "node:fs";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { kit } from "./kit.mjs";

// The same for every documentation: what differs is data in book.json, which the harness writes. No model text is ever code here.
const book = JSON.parse(readFileSync(new URL("./book.json", import.meta.url), "utf8"));

export default defineConfig({
  ...(book.site ? { site: book.site } : {}),
  markdown: { remarkPlugins: [[kit, book]] },
  integrations: [starlight({
    title: book.title, description: book.promise, customCss: ["./src/kit.css", "./src/look.css"], sidebar: book.sidebar, lastUpdated: false, credits: false,
    ...(book.logo ? { logo: { src: `./src/pictures/${book.logo}`, alt: "" }, favicon: `/${book.icon ?? "favicon.svg"}` } : {}),
    locales: { root: { label: book.language.label, lang: book.language.code } }, pagination: true,
  })],
});
