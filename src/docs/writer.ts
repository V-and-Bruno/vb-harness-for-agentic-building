// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { ChatMessage } from "../model/wire.ts";
import { renderPrompt } from "../prompts.ts";
import { type Audience, type Book, type BookPage, type Books, PAGE_NAME, freeName, line, nameFrom } from "./book.ts";
import { type Known, checkPage, tidyPage } from "./checks.ts";
import type { Facts } from "./facts.ts";
import { LOOKS, lookOf } from "./looks.ts";

// Writes a book in small jobs: the idea, then page after page. Each job has its facts ready and a clear end, so a small model can do it,
// and a large one has room for its taste. What a model leaves out, the harness fills in: a book always comes to its end.

export const AUDIENCE_WORDS: Readonly<Record<Audience, string>> = { users: "people who use it", builders: "people who build on it or change it", both: "people who use it, and people who build on it" };
const [MOST, MOST_FREE] = [8, 20];

export interface WriterOptions {
  books: Books;
  facts: Facts;
  /** the characters of facts that fit in one prompt */
  room: number;
  /** one answer of the model; onText gets it as it is written */
  ask: (messages: ChatMessage[], onText?: (text: string) => void) => Promise<string>;
  event: (name: string, data: unknown) => void;
  signal: AbortSignal;
  /** the user's own words about it, or "" */
  wish: string;
}

export interface Idea { title: string; promise: string; look: string; accent: string | null; pages: { title: string; about: string; files: string[] }[] }

/** Reads the form of docs_idea, with the small slips that models make. */
export function parseIdea(text: string): Idea {
  const clean = text.replace(/\*\*|__/g, "");
  const said = (key: string): string => line(new RegExp(`^[\\s#>-]*${key}\\s*:\\s*(.+)$`, "im").exec(clean)?.[1] ?? "", 160).replace(/^["“]|["”]$/g, "");
  const after = clean.slice(Math.max(0, clean.search(/^[\s#>-]*pages\s*:/im)));
  const pages = after.split("\n").flatMap((l) => {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(l);
    const [title = "", about = "", files = ""] = (m?.[1] ?? "").split("|").map((s) => s.trim());
    return title === "" || (about === "" && !l.includes("|")) ? [] : [{ title: line(title, 70), about: line(about, 180), files: files.split(/[,;]/).map((f) => f.trim()).filter(Boolean) }];
  });
  const [look, accent] = [said("look").toLowerCase(), said("accent")];
  return { title: said("title").slice(0, 80), promise: said("promise"), look: LOOKS.find((l) => look.startsWith(l.id))?.id ?? "", accent: /^#[0-9a-f]{6}$/i.test(accent) ? accent : null, pages };
}

const PLAIN: Idea["pages"] = [{ title: "Getting started", about: "Get it and use it for the first time.", files: [] }, { title: "How to use it", about: "Do the things it is made for.", files: [] }, { title: "How it is built", about: "Find your way in its files.", files: [] }];

/** Decide title, look and pages. */
export async function planBook(o: WriterOptions, book: Book): Promise<void> {
  const most = book.free ? MOST_FREE : MOST;
  const messages: ChatMessage[] = [{ role: "user", content: renderPrompt("docs_idea", { audience: AUDIENCE_WORDS[book.audience], free: book.free, most, looks: LOOKS.map((l) => `${l.id}: ${l.about}`), wish: o.wish, facts: o.facts.overview(o.room) }) }];
  let answer = await o.ask(messages);
  let idea = parseIdea(answer);
  if (idea.pages.length < 2 && !o.signal.aborted) {
    messages.push({ role: "assistant", content: answer || "(nothing)" }, { role: "user", content: "Good start. I need the pages in this form, one on each line, at least three:\nPages:\n- Page title | what the reader can do after it | file.js, other.js" });
    answer = await o.ask(messages);
    const again = parseIdea(answer);
    idea = { title: idea.title || again.title, promise: idea.promise || again.promise, look: idea.look || again.look, accent: idea.accent ?? again.accent, pages: again.pages.length >= 2 ? again.pages : PLAIN };
  }
  if (o.signal.aborted) return;
  if (idea.title !== "") book.title = idea.title;
  book.promise = idea.promise;
  book.look = lookOf(idea.look).id;
  if (book.free) book.accent = idea.accent;
  const pages: BookPage[] = [];
  for (const p of idea.pages.slice(0, most)) {
    const name = freeName(nameFrom(p.title), (n) => n === "index" || n === "print" || n === "pictures" || n === "pagefind" || pages.some((q) => q.name === n));
    if (PAGE_NAME.test(name)) pages.push({ name, title: p.title, about: p.about, files: o.facts.filesFor(p.files, `${p.title} ${p.about}`), state: "waiting", marks: [] });
  }
  book.pages = pages;
  o.books.save(book);
  o.event("idea", book);
}

/** Write one page, look it over, and let the writer mend it once. @param wish what the user wants changed on a page that is there already */
export async function writePage(o: WriterOptions, book: Book, page: BookPage, wish = o.wish): Promise<void> {
  const before = page.state === "done" ? o.books.page(book, page.name) : "";
  page.state = "writing";
  o.books.save(book);
  o.event("page", { name: page.name, state: "writing" });
  const facts = o.facts.about(page.files, o.room);
  const manifests = o.facts.files.filter((f) => /(?:^|\/)package\.json$/.test(f)).slice(0, 6).map((f) => o.facts.read(f)).join("\n");
  const known: Known = { pages: new Set(["index", ...book.pages.map((p) => p.name)]), pictures: new Set(Object.keys(book.pictures)), files: o.facts.files, shown: `${facts}\n${manifests}\n${wish}` };
  const messages: ChatMessage[] = [{ role: "user", content: renderPrompt("docs_page", {
    title: book.title, promise: book.promise, audience: AUDIENCE_WORDS[book.audience], page: page.title, about: page.about, free: book.free, wish, now: before, facts,
    others: book.pages.filter((p) => p !== page).map((p) => `[${p.title}](${p.name})`), pictures: Object.entries(book.pictures).map(([name, p]) => `![${p.alt}](${name})`),
  }) }];
  const write = async (): Promise<string> => {
    o.event("fresh", { name: page.name });
    return tidyPage(await o.ask(messages, (text) => o.event("text", { name: page.name, text })));
  };
  let text = await write();
  let check = checkPage(text, known);
  if (check.faults.length > 0 && !o.signal.aborted) {
    o.event("note", { name: page.name, good: check.good, faults: check.faults });
    messages.push({ role: "assistant", content: text || "(nothing)" }, { role: "user", content: `${check.good.length > 0 ? `Nice: ${check.good.join(", ")}. ` : ""}Please change only this, and send the whole page again:\n${check.faults.map((f) => `- ${f}`).join("\n")}` });
    const second = await write();
    const checked = checkPage(second, known);
    // The better of the two: a second try can also be worse.
    if (second.length > text.length / 2 && checked.faults.length <= check.faults.length) [text, check] = [second, checked];
  }
  if (o.signal.aborted || text === "") {
    if (before === "") page.state = "waiting";
    else page.state = "done";
    o.books.save(book);
    if (!o.signal.aborted) throw new Error(`The model wrote nothing for "${page.title}".`);
    return;
  }
  o.books.writePage(book, page.name, text);
  [page.state, page.marks] = ["done", check.unknown];
  o.books.save(book);
  o.event("page", { name: page.name, state: "done", good: check.good, marks: check.unknown });
}

/** All pages that are not written yet, then the writer's last line. */
export async function writeBook(o: WriterOptions, book: Book): Promise<void> {
  if (book.pages.length === 0) await planBook(o, book);
  for (const page of book.pages) {
    if (o.signal.aborted) return;
    if (page.state !== "done") await writePage(o, book, page);
  }
  if (o.signal.aborted || book.closing !== "") return;
  const last = await o.ask([{ role: "user", content: `You just finished the documentation of ${book.title}: "${book.promise}". Its pages: ${book.pages.map((p) => p.title).join(", ")}.\n\nIt turned out well. Send the reader on their way with one warm sentence of your own, at most 20 words, in the language of the promise. Only the sentence.` }]).catch(() => "");
  const words = line(last.replace(/^["“]|["”]$/g, ""), 200);
  if (words !== "" && !/[<>]/.test(words)) book.closing = words;
  o.books.save(book);
}
