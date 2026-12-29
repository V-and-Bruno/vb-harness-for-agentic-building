// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { dirname, isDir, isFile, join, readJson, readTextOrNull, slash, writeAtomic, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";
import { LOOKS } from "./looks.ts";
import { cleanSvg } from "./svg.ts";

// Documentation as the harness keeps it: a book of plain Markdown pages and pictures. Each belongs to one chat. The site is made from it and
// can be made again at any time.

export const AUDIENCES = ["both", "users", "builders"] as const;
export type Audience = (typeof AUDIENCES)[number];
export type BookState = "writing" | "done" | "stopped" | "failed";
export interface BookPage {
  /** its address in the site: small letters, digits and dashes */
  name: string;
  title: string;
  /** what the reader has after it */
  about: string;
  /** the project's files it is about */
  files: string[];
  state: "waiting" | "writing" | "done";
  /** what the page names that is not in the project, for the user to check */
  marks: string[];
}
export interface Picture { file: string; dark?: string; alt: string; width?: number; height?: number; /** dark lines on nothing: gets a light card in dark */ card?: boolean }
export interface Book {
  id: string;
  chatId: string;
  project: string | null;
  title: string;
  /** one line: what it is and for whom */
  promise: string;
  look: string;
  accent: string | null;
  audience: Audience;
  /** the model plans and writes its own way */
  free: boolean;
  state: BookState;
  why: string | null;
  pages: BookPage[];
  pictures: Record<string, Picture>;
  logo: string | null;
  /** the writer's last line, in its own voice */
  closing: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

const ID = /^[0-9a-f]{12}$/;
export const PAGE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const [MAX_BOOKS_OF_CHAT, MAX_PICTURES, MAX_PICTURE_BYTES, MAX_ALL_BYTES] = [12, 60, 5 * 1024 * 1024, 40 * 1024 * 1024];
const HEX = /^#[0-9a-f]{6}$/i;
/** By their first bytes, never by their name. */
const KINDS: readonly [ext: string, is: (b: Uint8Array) => boolean][] = [
  ["png", (b) => at(b, 0, "\x89PNG")], ["jpg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], ["gif", (b) => at(b, 0, "GIF8")], ["webp", (b) => at(b, 0, "RIFF") && at(b, 8, "WEBP")],
  ["avif", (b) => at(b, 4, "ftypavif") || at(b, 4, "ftypavis")]];
const at = (b: Uint8Array, from: number, text: string): boolean => [...text].every((c, i) => b[from + i] === c.charCodeAt(0));

/** @returns an address made from words, or "page" */
export const nameFrom = (words: string): string => words.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "page";
/** @returns the first of name, name-2, name-3 … that is free */
export const freeName = (name: string, taken: (n: string) => boolean): string => {
  let out = name;
  for (let n = 2; taken(out); n += 1) out = `${name}-${n}`;
  return out;
};

/** The id of the harness's own book, "documentation/book" in this repository. */
export const SHIPPED = "0b0000000001";

/** What a book's folder holds, as one short text; line ends do not count, as git may change them. @returns "" without a folder */
function digest(dir: string): string {
  if (!isDir(dir)) return "";
  const hash = createHash("sha256");
  for (const file of (fs.readdirSync(dir, { recursive: true }) as string[]).map(slash).sort()) {
    if (isDir(join(dir, file))) continue;
    const bytes = fs.readFileSync(join(dir, file));
    hash.update(`${file}\n`).update(/\.(?:md|json|svg)$/.test(file) ? bytes.toString("utf8").replaceAll("\r\n", "\n") : bytes);
  }
  return hash.digest("hex");
}

export class Books {
  readonly #dir: string;

  /** @param home the harness's folder */
  constructor(home: string) { this.#dir = join(home, "documentation", "books"); }

  /**
   * Put the harness's own book on the shelf, so that nobody starts with an empty one. It is the user's copy: a newer version takes its place
   * only while it is as it came, and once deleted it stays away. @returns true when a book was put there
   */
  ship(from: string): boolean {
    const mark = join(dirname(this.#dir), "shipped.json");
    const was = isFile(mark) ? readJson(mark) : null;
    const old = isObject(was) && typeof was["book"] === "string" ? was["book"] : null;
    const next = digest(from);
    if (old === next || (old !== null && digest(this.#at(SHIPPED)) !== old)) return false;
    fs.rmSync(this.#at(SHIPPED), { recursive: true, force: true });
    fs.mkdirSync(this.#dir, { recursive: true });
    fs.cpSync(from, this.#at(SHIPPED), { recursive: true });
    writeJson(mark, { book: next });
    return true;
  }

  #at(id: string): string {
    if (!ID.test(id)) throw new ParseError("there is no such documentation");
    return join(this.#dir, id);
  }

  create(o: Pick<Book, "chatId" | "project" | "audience" | "free" | "model"> & { title: string }): Book {
    if (this.list().filter((b) => b.chatId === o.chatId).length >= MAX_BOOKS_OF_CHAT) throw new ParseError(`a chat keeps at most ${MAX_BOOKS_OF_CHAT} documentations: delete one first`);
    const now = new Date().toISOString();
    const book: Book = { id: randomBytes(6).toString("hex"), promise: "", look: LOOKS[0]!.id, accent: null, state: "writing", why: null, pages: [], pictures: {}, logo: null, closing: "", createdAt: now, updatedAt: now, ...o };
    this.save(book);
    return book;
  }

  /** @throws ParseError when there is none */
  get(id: string): Book {
    const file = join(this.#at(id), "book.json");
    const raw = isFile(file) ? readJson(file) : null;
    if (!isObject(raw)) throw new ParseError("there is no such documentation");
    return raw as unknown as Book;
  }

  /** The newest first. */
  list(): Book[] {
    if (!isDir(this.#dir)) return [];
    return fs.readdirSync(this.#dir).filter((id) => ID.test(id)).flatMap((id) => {
      try {
        return [this.get(id)];
      } catch {
        return []; // half written, or damaged by hand
      }
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  save(book: Book): Book {
    book.updatedAt = new Date().toISOString();
    fs.mkdirSync(join(this.#at(book.id), "pages"), { recursive: true });
    writeJson(join(this.#at(book.id), "book.json"), book as unknown as Json);
    return book;
  }

  delete(id: string): void { fs.rmSync(this.#at(id), { recursive: true, force: true }); }

  page(book: Book, name: string): string { return PAGE_NAME.test(name) ? readTextOrNull(join(this.#at(book.id), "pages", `${name}.md`)) ?? "" : ""; }

  writePage(book: Book, name: string, text: string): void {
    if (!PAGE_NAME.test(name)) throw new ParseError("this page has no usable name");
    writeAtomic(join(this.#at(book.id), "pages", `${name}.md`), `${text.replaceAll("\r\n", "\n").trim()}\n`);
  }

  /** The user's choices about how it looks. @throws ParseError */
  restyle(book: Book, change: Json): Book {
    if ("look" in change) {
      if (!LOOKS.some((l) => l.id === change["look"])) throw new ParseError("there is no such look");
      book.look = String(change["look"]);
      book.accent = null;
    }
    if ("accent" in change) {
      if (change["accent"] !== null && !HEX.test(String(change["accent"]))) throw new ParseError("the colour must be like #1d4ed8");
      book.accent = change["accent"] === null ? null : String(change["accent"]);
    }
    if (typeof change["title"] === "string" && change["title"].trim() !== "") book.title = line(change["title"], 80);
    if ("logo" in change) {
      if (change["logo"] !== null && !Object.hasOwn(book.pictures, String(change["logo"]))) throw new ParseError("there is no such picture");
      book.logo = change["logo"] === null ? null : String(change["logo"]);
    }
    return this.save(book);
  }

  pictureFile(book: Book, file: string): string { return join(this.#at(book.id), "pictures", file); }

  /** Keep a picture the user gave. An SVG is cleaned first. @returns its name. @throws ParseError that says why not */
  addPicture(book: Book, o: { name: string; bytes: Uint8Array; alt?: string; width?: number; height?: number }): string {
    if (Object.keys(book.pictures).length >= MAX_PICTURES) throw new ParseError(`at most ${MAX_PICTURES} pictures fit in one documentation`);
    if (o.bytes.length > MAX_PICTURE_BYTES) throw new ParseError("this picture is larger than 5 MB");
    let ext = KINDS.find(([, is]) => is(o.bytes))?.[0];
    let bytes = o.bytes;
    if (ext === undefined && /<svg[\s>]/i.test(new TextDecoder().decode(o.bytes.subarray(0, 4096)))) {
      bytes = new TextEncoder().encode(cleanSvg(new TextDecoder().decode(o.bytes)));
      ext = "svg";
    }
    if (ext === undefined) throw new ParseError("this is not a PNG, JPG, GIF, WebP, AVIF or SVG picture");
    const dir = join(this.#at(book.id), "pictures");
    fs.mkdirSync(dir, { recursive: true });
    if (fs.readdirSync(dir).reduce((sum, f) => sum + fs.statSync(join(dir, f)).size, bytes.length) > MAX_ALL_BYTES) throw new ParseError("the pictures of one documentation may have 40 MB together");
    const stem = o.name.replace(/\.[^.]*$/, "");
    const name = freeName(nameFrom(stem), (n) => Object.hasOwn(book.pictures, n));
    const file = `${name}.${ext}`;
    writeAtomic(join(dir, file), bytes);
    const box = ext === "svg" ? /<svg[^>]*\sviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(new TextDecoder().decode(bytes)) : null;
    if (box !== null && !(o.width! > 0)) o = { ...o, width: Number(box[1]), height: Number(box[2]) }; // or it would fill the page
    const size = o.width !== undefined && o.height !== undefined && o.width > 0 && o.height > 0 ? { width: Math.round(o.width), height: Math.round(o.height) } : {};
    book.pictures[name] = { file, alt: line(o.alt ?? stem.replace(/[-_]+/g, " "), 200), ...size, ...(ext === "svg" && isDarkOnNothing(new TextDecoder().decode(bytes)) ? { card: true } : {}) };
    this.save(book);
    return name;
  }

  removePicture(book: Book, name: string): void {
    const picture = Object.hasOwn(book.pictures, name) ? book.pictures[name] : undefined;
    if (picture === undefined) return;
    fs.rmSync(this.pictureFile(book, picture.file), { force: true });
    delete book.pictures[name];
    if (book.logo === name) book.logo = null;
    this.save(book);
  }
}

export const line = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** An SVG drawn in black, or in no colour at all, cannot be seen on a dark page. */
function isDarkOnNothing(svg: string): boolean {
  const colours = [...svg.matchAll(/(?:fill|stroke)\s*[=:]\s*["']?\s*(#[0-9a-f]{3,6}|[a-z]+)/gi)].map((m) => m[1]!.toLowerCase()).filter((c) => !["none", "currentcolor", "inherit", "transparent", "url"].includes(c));
  const isDark = (c: string): boolean => c === "black" || (/^#/.test(c) && (c.length === 4 ? [...c.slice(1)].map((d) => d + d).join("") : c.slice(1)).match(/../g)!.every((d) => parseInt(d, 16) < 0x50));
  return colours.every(isDark);
}
