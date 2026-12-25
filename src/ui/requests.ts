// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Json } from "../parse.ts";

/** Something a model asked the harness for in its text: another model's answer, or a skill. */
export type TextRequest = { kind: "ask"; name: string; text: string } | { kind: "skill"; name: string } | { kind: "page"; ask: Json } | { kind: "page-read" };

const OPEN = /<ask model="([^"<>]{1,64})">|<skill>/;
/** A change to the Taskmaster page, which a reminder or a trusted model may ask for. */
const OPEN_PAGE = /<page-(add|change|remove|done)((?:\s+(?:under|why)="[^"<>]{0,500}")*)\s*>/;
const READ_PAGE = /<page-read\s*\/?>(?:<\/page-read>)?/;
/** The longest start of a tag that may still be cut off at the end of a piece. */
const MAYBE = /<(?:a(?:s(?:k(?: [^<>]{0,80})?)?)?|s(?:k(?:i(?:l(?:l)?)?)?)?)?$/;
const MAYBE_PAGE = /<(?:p(?:a(?:g(?:e(?:-[a-z]{0,6}(?:\s[^<>]{0,1100})?\/?)?)?)?)?)?$/;
const MAX_REQUEST = 20_000;

/**
 * Takes requests out of streamed text, for models that call no tools: `<ask model="name">question</ask>` and
 * `<skill>name</skill>`. What the user sees is the text around them. Tags inside a fenced code block are just text.
 */
export class RequestFilter {
  readonly found: TextRequest[] = [];
  readonly #page: "only" | "too" | null;
  #pending = "";
  #fences = 0;
  #ticks = 0;

  /** @param o.page take requests to change the Taskmaster page: "only" those, or those "too", and reading it */
  constructor(o: { page?: "only" | "too" | null } = {}) { this.#page = o.page ?? null; }

  /** @returns the text to show now */
  feed(piece: string): string {
    this.#pending += piece;
    let out = "";
    for (;;) {
      const found = this.#next();
      if (found === null) break;
      const { open, kind } = found;
      const before = this.#pending.slice(0, open.index);
      if (this.#inCode(before)) {
        out += this.#show(this.#pending.slice(0, open.index + open[0].length));
        this.#pending = this.#pending.slice(open.index + open[0].length);
        continue;
      }
      if (kind === "read") {
        this.found.push({ kind: "page-read" });
        out += this.#show(before);
        this.#pending = this.#pending.slice(open.index + open[0].length);
        continue;
      }
      // Small models mix up the names, so any closing page tag ends a change of the page.
      const inner = this.#pending.slice(open.index);
      const tag = kind === "page" ? (/<\/page-(?:add|change|remove|done)>/.exec(inner)?.[0] ?? "</page->") : open[1] === undefined ? "</skill>" : "</ask>";
      const end = this.#pending.indexOf(tag, open.index);
      if (end < 0 && this.#pending.length - open.index < MAX_REQUEST) {
        this.#pending = this.#pending.slice(open.index);
        return out + this.#show(before);
      }
      if (end < 0) break; // never closed: it was text after all
      const inside = this.#pending.slice(open.index + open[0].length, end).trim();
      if (kind === "page") this.found.push({ kind: "page", ask: pageAsk(open[1] ?? "", open[2] ?? "", inside) });
      else if (inside !== "") this.found.push(open[1] === undefined ? { kind: "skill", name: inside.slice(0, 64) } : { kind: "ask", name: open[1], text: inside });
      out += this.#show(before);
      this.#pending = this.#pending.slice(end + tag.length);
    }
    const keep = Math.max(...[...(this.#page === "only" ? [] : [MAYBE]), ...(this.#page === null ? [] : [MAYBE_PAGE])].map((m) => m.exec(this.#pending)?.[0].length ?? 0));
    const ready = this.#pending.slice(0, this.#pending.length - keep);
    this.#pending = this.#pending.slice(ready.length);
    return out + this.#show(ready);
  }

  /** @returns the first tag of those this reply may use */
  #next(): { open: RegExpExecArray; kind: "other" | "page" | "read" } | null {
    const all = [...(this.#page === "only" ? [] : [["other", OPEN]] as const), ...(this.#page === null ? [] : [["page", OPEN_PAGE]] as const), ...(this.#page === "too" ? [["read", READ_PAGE]] as const : [])];
    return all.flatMap(([kind, tag]) => {
      const open = tag.exec(this.#pending);
      return open === null ? [] : [{ open, kind }];
    }).sort((a, b) => a.open.index - b.open.index)[0] ?? null;
  }

  /**
   * @param cut the reply reached its limit, so its last request may be only half there
   * @returns what is still held back at the end
   */
  flush(cut = false): string {
    const rest = this.#pending;
    this.#pending = "";
    // A change of the page that was never closed ends with the reply.
    const open = this.#page === null || cut ? null : OPEN_PAGE.exec(rest);
    if (open?.index === 0) {
      this.found.push({ kind: "page", ask: pageAsk(open[1] ?? "", open[2] ?? "", rest.slice(open[0].length).replace(/<\/?[\w-]*$/, "").trim()) });
      return "";
    }
    return rest;
  }

  #show(text: string): string {
    [this.#fences, this.#ticks] = this.#count(text);
    return text;
  }

  #inCode(before: string): boolean { return this.#count(before)[0] % 2 === 1; }

  // A fence may arrive one backtick at a time, so an unfinished one is remembered.
  #count(text: string): [number, number] {
    let [fences, ticks] = [this.#fences, this.#ticks];
    for (const c of text) {
      ticks = c === "`" ? ticks + 1 : 0;
      if (ticks === 3) [fences, ticks] = [fences + 1, 0];
    }
    return [fences, ticks];
  }
}

/** @returns a request the way the model wrote it, for its own memory: what it sees there it writes again */
export function writtenAs(r: TextRequest): string {
  if (r.kind === "page-read") return "<page-read/>";
  if (r.kind === "ask") return `<ask model="${r.name}">${r.text}</ask>`;
  if (r.kind === "skill") return `<skill>${r.name}</skill>`;
  const { action, old, text, under, why } = r.ask as Record<string, string | undefined>;
  const named = [["under", under], ["why", why]].map(([name, value]) => (value ? ` ${name}="${value}"` : "")).join("");
  return `<page-${action}${named}>${action === "change" ? `<old>${old}</old><new>${text}</new>` : (old ?? text)}</page-${action}>`;
}

function pageAsk(action: string, attributes: string, inside: string): Json {
  const named = (name: string): string => new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1] ?? "";
  const part = (name: string): string => new RegExp(`<${name}>([^]*?)</${name}>`).exec(inside)?.[1]?.trim() ?? "";
  return { action, under: named("under"), why: named("why"), ...(action === "change" ? { old: part("old"), text: part("new") } : action === "remove" || action === "done" ? { old: inside } : { text: inside }) };
}
