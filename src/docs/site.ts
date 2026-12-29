// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { isDir, isFile, join, slash } from "../fsx.ts";
import type { Book, Books } from "./book.ts";
import { lookCss, lookOf } from "./looks.ts";
import { printPage } from "./print.ts";
import { TEMPLATE, sitePackage } from "./tools.ts";

// Turns a book into the folder that Astro makes a site from. Everything a model wrote goes in as a Markdown page or as data in quotes.

/** Set by the first words of the pages: search and the reader's hyphens depend on it. */
export function languageOf(text: string): { code: string; label: string } {
  const count = (words: string): number => (text.toLowerCase().match(new RegExp(`(?<!\\p{L})(?:${words})(?!\\p{L})`, "gu")) ?? []).length;
  const all: [code: string, label: string, n: number][] = [["en", "English", count("the|and|you|with|this|is")], ["de", "Deutsch", count("der|die|und|nicht|mit|das|ist")], ["fr", "Français", count("les|des|vous|pour|une|est|dans")],
    ["es", "Español", count("los|las|para|una|con|que|es")], ["pt", "Português", count("você|para|uma|com|não|os")], ["it", "Italiano", count("gli|della|per|una|con|che|non")], ["nl", "Nederlands", count("het|een|van|voor|niet|met")],
    ["ru", "Русский", count("и|в|не|на|что|для")]];
  const [code, label] = all.reduce((best, now) => (now[2] > best[2] ? now : best));
  return { code, label };
}

const START: Readonly<Record<string, string>> = { en: "Start reading", de: "Los geht’s", fr: "Commencer", es: "Empezar", pt: "Começar", it: "Inizia", nl: "Begin", ru: "Начать" };
const matter = (data: Record<string, unknown>): string => `---\n${Object.entries(data).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n")}\n---\n`;
/** Text inside a card, as text. */
const plain = (s: string): string => s.replace(/([\\`*_[\]<>:!|#])/g, "\\$1");

/** Write the site of a book into a folder. Only finished pages are in it. */
export function writeSite(books: Books, book: Book, site: string): void {
  for (const part of ["src/content/docs", "src/pictures", "public", "dist"]) fs.rmSync(join(site, part), { recursive: true, force: true });
  fs.mkdirSync(join(site, "src", "content", "docs"), { recursive: true });
  fs.mkdirSync(join(site, "public", "pictures"), { recursive: true });
  fs.cpSync(TEMPLATE, site, { recursive: true, filter: (from) => !/^\/book(?:\/|$)|package(?:-lock)?\.json$|\/node_modules/.test(slash(from).slice(TEMPLATE.length)) });
  const pages = book.pages.filter((p) => p.state === "done");
  const language = languageOf(pages.map((p) => books.page(book, p.name)).join("\n").slice(0, 60_000));
  const logo = book.logo === null ? undefined : book.pictures[book.logo];
  for (const { file, dark } of Object.values(book.pictures)) for (const f of [file, dark]) if (f !== undefined && isFile(books.pictureFile(book, f))) fs.copyFileSync(books.pictureFile(book, f), join(site, "public", "pictures", f));
  if (logo !== undefined) {
    fs.mkdirSync(join(site, "src", "pictures"), { recursive: true });
    fs.copyFileSync(books.pictureFile(book, logo.file), join(site, "src", "pictures", logo.file));
  }
  fs.writeFileSync(join(site, "public", "favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="${Math.min(12, lookOf(book.look).corner)}" fill="${book.accent ?? lookOf(book.look).accent.light}"/><path d="M9 8h9a5 5 0 0 1 5 5v11H14a5 5 0 0 1-5-5z" fill="#fff"/></svg>`);
  fs.writeFileSync(join(site, "package.json"), sitePackage());
  fs.writeFileSync(join(site, "src", "look.css"), lookCss(lookOf(book.look), book.accent ?? undefined));
  fs.writeFileSync(join(site, "book.json"), JSON.stringify({
    title: book.title, promise: book.promise, language, logo: logo?.file ?? null, icon: logo === undefined ? "favicon.svg" : `pictures/${logo.file}`,
    pages: Object.fromEntries([["index", 1], ...pages.map((p) => [p.name, 1])]), pictures: book.pictures, sidebar: pages.map((p) => ({ label: p.title, slug: p.name })),
  }));
  const first = pages[0];
  fs.writeFileSync(join(site, "src", "content", "docs", "index.md"), `${matter({ title: book.title, description: book.promise, template: "splash", tableOfContents: false,
    hero: { tagline: book.promise, ...(logo === undefined ? {} : { image: { html: `<img src="/pictures/${logo.file}" alt="">` } }), ...(first === undefined ? {} : { actions: [{ text: START[language.code], link: `/${first.name}/`, icon: "right-arrow" }] }) } })}
:::cards
${pages.map((p) => `- **[${plain(p.title)}](${p.name})** ${plain(p.about.replace(/^\p{Ll}/u, (c) => c.toUpperCase()))}`).join("\n")}
:::
${book.closing === "" ? "" : `\n:::big\n${plain(book.closing)}\n:::\n`}`);
  for (const p of pages) fs.writeFileSync(join(site, "src", "content", "docs", `${p.name}.md`), `${matter({ title: p.title, description: p.about })}\n${books.page(book, p.name)}`);
}

/** Put the page for printing next to the finished site. @returns its address in the site */
export function writePrint(book: Book, site: string): string {
  const dist = join(site, "dist");
  if (!isDir(dist)) throw new Error("the site is not made yet");
  const pages = book.pages.filter((p) => p.state === "done").flatMap((p) => {
    const file = join(dist, p.name, "index.html");
    return isFile(file) ? [{ name: p.name, title: p.title, html: fs.readFileSync(file, "utf8") }] : [];
  });
  const styles = /<head>[^]*?<\/head>/.exec(pages[0]?.html ?? "")?.[0].match(/<link[^>]+rel="stylesheet"[^>]*>|<style[^>]*>[^]*?<\/style>/g) ?? [];
  fs.writeFileSync(join(dist, "print.html"), printPage({ title: book.title, promise: book.promise, closing: book.closing, logo: book.logo === null ? null : `/pictures/${book.pictures[book.logo]?.file}`, styles, pages, date: book.updatedAt.slice(0, 10) }));
  return "print.html";
}
