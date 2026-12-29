// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { AUDIENCES, type Book, Books, type Picture, SHIPPED, line } from "../docs/book.ts";
import { Facts } from "../docs/facts.ts";
import { LOOKS, coloursOf, lookOf } from "../docs/looks.ts";
import { mendBookmarks } from "../docs/print.ts";
import { writePrint, writeSite } from "../docs/site.ts";
import { DocsTools, INSTALL_WORDS, TEMPLATE } from "../docs/tools.ts";
import { type WriterOptions, writeBook, writePage } from "../docs/writer.ts";
import { ConfigError, ParseError, messageOf } from "../errors.ts";
import type { Env } from "../exec.ts";
import { basename, isDir, isFile, join } from "../fsx.ts";
import type { Json } from "../parse.ts";
import type { EventSink } from "./http.ts";
import { type DevServer, freePort } from "./previews.ts";
import { serveFolder } from "./static-files.ts";

/** Who writes: the chat's model. */
export interface Author { model: string; room: number; ask: WriterOptions["ask"] }
export interface DocumentationOptions {
  home: string;
  /** for children, without keys (I5) */
  env: Env;
  author: (chatId: string, signal: AbortSignal) => Promise<Author>;
  /** a copy of a project's last commit, without secrets */
  copy: (project: string) => Promise<string>;
  /** what was said in a chat, the newest last */
  talk: (chatId: string) => string;
  tools?: DocsTools;
}

interface Job { abort: AbortController; sent: { name: string; data: unknown }[]; ears: Set<() => void>; isOver: boolean }
const MAX_JOBS = 2;

/**
 * Documentation in the app: books that a model writes in the background while the user watches, or does something else. The project itself is
 * only read, from a copy (I11).
 */
export class Documentation {
  readonly #o: DocumentationOptions;
  readonly #books: Books;
  readonly #tools: DocsTools;
  readonly #jobs = new Map<string, Job>();
  #open: { id: string; port: number; server: DevServer } | null = null;
  #opening: Promise<unknown> = Promise.resolve();
  #building: Promise<unknown> = Promise.resolve();

  constructor(options: DocumentationOptions) {
    this.#o = options;
    this.#books = new Books(options.home);
    this.#tools = options.tools ?? new DocsTools(options.home, options.env);
    if (this.#books.ship(join(TEMPLATE, "book"))) fs.rmSync(this.#tools.siteOf(SHIPPED), { recursive: true, force: true });
    // What was being written when the app closed can go on.
    for (const book of this.#books.list()) if (book.state === "writing") this.#books.save(Object.assign(book, { state: "stopped" }));
  }

  /** All that the page needs to draw its shelf. */
  state(): Json {
    return { ready: this.#tools.isReady, installing: this.#tools.isInstalling, install: INSTALL_WORDS, pdf: this.#tools.browser !== null,
      looks: LOOKS.map((l) => ({ id: l.id, name: l.name, about: l.about, corner: l.corner, headings: l.headings, colours: coloursOf(l) })), books: this.#books.list().map((b) => this.#view(b)) };
  }

  get(id: string): Json { return this.#view(this.#books.get(id)); }

  #view(book: Book): Json { return { ...book, colours: coloursOf(lookOf(book.look), book.accent ?? undefined), hasSite: isFile(join(this.#tools.siteOf(book.id), "dist", "index.html")) }; }

  pageText(id: string, name: string): string { return this.#books.page(this.#books.get(id), name); }

  /** Begin a book. The parts that make the site are fetched meanwhile, after the user's yes. */
  async create(data: Json, chatId: string, project: string | null): Promise<Json> {
    if (!this.#tools.isReady && data["install"] !== true) throw new ParseError(`the parts for Documentation must be downloaded first: ${INSTALL_WORDS}`);
    this.#mayStart();
    const audience = AUDIENCES.find((a) => a === data["audience"]) ?? "both";
    const { model } = await this.#o.author(chatId, new AbortController().signal);
    const book = this.#books.create({ chatId, project, audience, free: data["free"] === true, model, title: project ?? "Documentation" });
    this.#start(book, String(data["wish"] ?? "").slice(0, 2000), (o) => writeBook(o, book), true);
    return this.#view(book);
  }

  /** Write on after a stop or a fault, or write one page anew with a wish. */
  goOn(id: string, data: Json): Json {
    const book = this.#idle(id);
    this.#mayStart();
    if (!this.#tools.isReady && data["install"] !== true) throw new ParseError(`the parts for Documentation must be downloaded first: ${INSTALL_WORDS}`);
    const wish = String(data["wish"] ?? "").trim().slice(0, 2000);
    const page = book.pages.find((p) => p.name === data["page"]);
    if (data["page"] !== undefined && (page === undefined || wish === "")) throw new ParseError("say which page, and what to change");
    this.#start(book, wish, page === undefined ? (o) => writeBook(o, book) : (o) => writePage(o, book, page, wish), false);
    return this.#view(book);
  }

  #mayStart(): void { if ([...this.#jobs.values()].filter((j) => !j.isOver).length >= MAX_JOBS) throw new ConfigError(`${MAX_JOBS} documentations are being written already: wait for one, or stop it`); }

  #idle(id: string): Book {
    if (this.#jobs.get(id)?.isOver === false) throw new ConfigError("this documentation is being written: wait for it, or stop it");
    return this.#books.get(id);
  }

  #start(book: Book, wish: string, write: (o: WriterOptions) => Promise<void>, isNew: boolean): void {
    const job: Job = { abort: new AbortController(), sent: [], ears: new Set(), isOver: false };
    this.#jobs.set(book.id, job);
    const event = (name: string, data: unknown): void => {
      job.sent.push({ name, data: structuredClone(name === "idea" ? this.#view(book) : data) });
      for (const ear of job.ears) ear();
    };
    this.#books.save(Object.assign(book, { state: "writing", why: null }));
    const { signal } = job.abort;
    void (async () => {
      const parts = this.#tools.install();
      parts.catch(() => undefined); // told below, once the pages are safe
      const author = await this.#o.author(book.chatId, signal);
      const facts = new Facts(book.project === null ? null : await this.#o.copy(book.project), this.#o.talk(book.chatId));
      if (isNew) this.#takePictures(book, facts);
      await write({ books: this.#books, facts, room: author.room, ask: author.ask, event, signal, wish });
      if (signal.aborted) return;
      if (this.#tools.isInstalling) event("step", { text: "Getting the parts for the site" });
      await parts;
      event("step", { text: "Making the site" });
      await this.#build(book, signal);
    })().then(() => {
      book.state = signal.aborted ? "stopped" : "done";
    }, (error: unknown) => {
      [book.state, book.why] = signal.aborted ? ["stopped", null] : ["failed", messageOf(error)];
    }).then(() => {
      if (isDir(this.#folder(book.id))) this.#books.save(book);
      event("over", this.#view(book));
      job.isOver = true;
      for (const ear of job.ears) ear();
    });
  }

  #folder(id: string): string { return join(this.#o.home, "documentation", "books", id); }

  // The project's own logo and pictures are there for the writer from the start.
  #takePictures(book: Book, facts: Facts): void {
    const all = facts.pictures.filter((f) => !/(?:^|\/)(?:test|tests|fixtures|node_modules)\//.test(f));
    // An app's icon comes in many sizes: one is enough, and it is the logo when nothing is called so.
    const isIcon = (f: string): boolean => /favicon|apple-touch|(?:^|[-_/])icon|^\w*[-_]?\d+(?:x\d+)?\.png$/i.test(basename(f));
    const sign = all.find((f) => /logo/i.test(basename(f))) ?? all.find((f) => isIcon(f) && /\.svg$/i.test(f)) ?? all.find((f) => /apple-touch|512|256|192/.test(basename(f)));
    for (const file of [...(sign === undefined ? [] : [sign]), ...all.filter((f) => f !== sign && !isIcon(f))].slice(0, 12)) {
      try {
        const name = this.#books.addPicture(book, { name: basename(file), bytes: facts.bytes(file) });
        if (file === sign) this.#books.restyle(book, { logo: name });
      } catch (error) {
        if (!(error instanceof ParseError)) throw error; // too large, or not a picture: left out
      }
    }
  }

  // One at a time: two builds must not write into the same folder.
  #build(book: Book, signal?: AbortSignal): Promise<void> {
    const next = this.#building.then(() => this.#buildNow(book, signal));
    this.#building = next.catch(() => undefined);
    return next;
  }

  async #buildNow(book: Book, signal?: AbortSignal): Promise<void> {
    const site = this.#tools.siteOf(book.id);
    writeSite(this.#books, book, site);
    await this.#tools.build(site, signal);
    writePrint(book, site);
  }

  /** Everything that happened in the writing so far, then what comes. */
  async events(id: string, sink: EventSink): Promise<void> {
    const job = this.#jobs.get(id);
    if (job === undefined) return sink.event("over", this.get(id));
    let next = 0;
    while (!sink.closed) {
      for (; next < job.sent.length; next += 1) sink.event(job.sent[next]!.name, job.sent[next]!.data);
      if (job.isOver) return;
      await new Promise<void>((done) => {
        const ear = (): void => {
          job.ears.delete(ear);
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(ear, 15_000);
        job.ears.add(ear);
      });
    }
  }

  stop(id: string): boolean {
    const job = this.#jobs.get(id);
    if (job === undefined || job.isOver) return false;
    job.abort.abort();
    return true;
  }

  /** A new look, title or logo; the site is made again. */
  async restyle(id: string, change: Json): Promise<Json> {
    const book = this.#idle(id);
    this.#books.restyle(book, change);
    await this.#remake(book);
    return this.#view(book);
  }

  async addPicture(id: string, data: Json): Promise<Json> {
    const book = this.#idle(id);
    const base64 = String(data["data"] ?? "").replace(/^data:[^,]*,/, "");
    const [width, height] = [Number(data["width"]) || 0, Number(data["height"]) || 0];
    const name = this.#books.addPicture(book, { name: String(data["name"] ?? "picture").slice(0, 120), bytes: Buffer.from(base64, "base64"), width, height, ...(typeof data["alt"] === "string" ? { alt: data["alt"] } : {}) });
    if (data["logo"] === true) this.#books.restyle(book, { logo: name });
    // On a page it goes to its end; the user can ask for another place.
    const page = book.pages.find((p) => p.name === data["page"] && p.state === "done");
    if (page !== undefined) this.#books.writePage(book, page.name, `${this.#books.page(book, page.name).trim()}\n\n![${book.pictures[name]!.alt.replace(/[[\]\\]/g, "")}](${name})`);
    if (data["logo"] === true || page !== undefined) await this.#remake(book);
    return { name, book: this.#view(book) };
  }

  async removePicture(id: string, name: string): Promise<Json> {
    const book = this.#idle(id);
    this.#books.removePicture(book, name);
    const mention = new RegExp(`!\\[[^\\]]*\\]\\(\\s*${name.replace(/[^a-z0-9-]/g, "")}(?:\\s+"[^"]*")?\\s*\\)`, "g");
    for (const p of book.pages) if (p.state === "done") this.#books.writePage(book, p.name, this.#books.page(book, p.name).replace(mention, ""));
    await this.#remake(book);
    return this.#view(book);
  }

  /** What the user says a picture shows. */
  describePicture(id: string, name: string, alt: unknown): Json {
    const book = this.#idle(id);
    const picture: Picture | undefined = Object.hasOwn(book.pictures, name) ? book.pictures[name] : undefined;
    if (picture === undefined) throw new ParseError("there is no such picture");
    picture.alt = line(String(alt ?? ""), 200);
    return this.#view(this.#books.save(book));
  }

  /** @returns a picture's bytes for the page, never as something that can run */
  picture(id: string, name: string): { type: string; bytes: Uint8Array } {
    const book = this.#books.get(id);
    const picture = Object.hasOwn(book.pictures, name) ? book.pictures[name] : undefined;
    if (picture === undefined) throw new ParseError("there is no such picture");
    const ext = picture.file.split(".").at(-1)!;
    return { type: ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`, bytes: fs.readFileSync(this.#books.pictureFile(book, picture.file)) };
  }

  /** The user wrote on a page. */
  async write(id: string, name: string, text: unknown): Promise<Json> {
    const book = this.#idle(id);
    const page = book.pages.find((p) => p.name === name);
    if (page === undefined || typeof text !== "string" || text.trim() === "" || text.length > 200_000) throw new ParseError("this page cannot be saved like this");
    this.#books.writePage(book, name, text);
    [page.state, page.marks] = ["done", []];
    await this.#remake(book);
    return this.#view(book);
  }

  async #remake(book: Book): Promise<void> {
    this.#books.save(book);
    if (this.#tools.isReady && book.pages.some((p) => p.state === "done")) await this.#build(book);
  }

  async delete(id: string): Promise<void> {
    const book = this.#books.get(id);
    this.stop(id);
    await this.#shut(book.id);
    this.#jobs.delete(id);
    this.#books.delete(id);
    fs.rmSync(this.#tools.siteOf(id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  /** Show a finished site on an address of its own on this computer; one at a time. */
  open(id: string, mayInstall = false): Promise<{ url: string }> {
    const next = this.#opening.then(async () => {
      const book = this.#books.get(id);
      const dist = join(this.#tools.siteOf(id), "dist");
      if (!isFile(join(dist, "index.html"))) {
        if (this.#jobs.get(id)?.isOver === false) throw new ConfigError("it is still being written");
        if (!this.#tools.isReady && !mayInstall) throw new ConfigError(`the parts for Documentation must be downloaded first: ${INSTALL_WORDS}`);
        await this.#tools.install();
        await this.#build(book);
      }
      if (this.#open?.id !== id || !this.#open.server.alive) {
        await this.#shut();
        const port = await freePort();
        this.#open = { id, port, server: await serveFolder(dist, port) };
      }
      return { url: `http://127.0.0.1:${this.#open.port}/` };
    });
    this.#opening = next.catch(() => undefined);
    return next;
  }

  async #shut(id?: string): Promise<void> {
    if (this.#open === null || (id !== undefined && this.#open.id !== id)) return;
    const { server } = this.#open;
    this.#open = null;
    await server.stop();
  }

  /** @returns the whole book as a PDF, its links still working */
  async pdf(id: string): Promise<{ name: string; bytes: Uint8Array }> {
    const { url } = await this.open(id);
    const book = this.#books.get(id);
    const site = this.#tools.siteOf(id);
    writePrint(book, site);
    const file = join(site, "book.pdf");
    fs.rmSync(file, { force: true });
    await this.#tools.pdf(`${url}print.html`, file);
    return { name: `${line(book.title, 60).replace(/[^\p{L}\p{N} ._-]+/gu, "").trim() || "documentation"}.pdf`, bytes: mendBookmarks(fs.readFileSync(file), [book.title, ...book.pages.map((p) => p.title)]) };
  }

  /** The folder with the finished website, to put on any host. */
  folder(id: string): string {
    const dist = join(this.#tools.siteOf(this.#books.get(id).id), "dist");
    if (!isDir(dist)) throw new ConfigError("the site is not made yet");
    return dist;
  }

  async stopAll(): Promise<void> {
    for (const id of this.#jobs.keys()) this.stop(id);
    await this.#shut();
  }
}

