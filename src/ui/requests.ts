// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

/** Something a model asked the harness for in its text: another model's answer, or a skill. */
export type TextRequest = { kind: "ask"; name: string; text: string } | { kind: "skill"; name: string };

const OPEN = /<ask model="([^"<>]{1,64})">|<skill>/;
/** The longest start of a tag that may still be cut off at the end of a piece. */
const MAYBE = /<(?:a(?:s(?:k(?: [^<>]{0,80})?)?)?|s(?:k(?:i(?:l(?:l)?)?)?)?)?$/;
const MAX_REQUEST = 20_000;

/**
 * Takes requests out of streamed text, for models that call no tools: `<ask model="name">question</ask>` and
 * `<skill>name</skill>`. What the user sees is the text around them. Tags inside a fenced code block are just text.
 */
export class RequestFilter {
  readonly found: TextRequest[] = [];
  #pending = "";
  #fences = 0;

  /** @returns the text to show now */
  feed(piece: string): string {
    this.#pending += piece;
    let out = "";
    for (;;) {
      const open = OPEN.exec(this.#pending);
      if (open === null) break;
      const before = this.#pending.slice(0, open.index);
      if (this.#inCode(before)) {
        out += this.#show(this.#pending.slice(0, open.index + open[0].length));
        this.#pending = this.#pending.slice(open.index + open[0].length);
        continue;
      }
      const tag = open[1] === undefined ? "</skill>" : "</ask>";
      const end = this.#pending.indexOf(tag, open.index);
      if (end < 0 && this.#pending.length - open.index < MAX_REQUEST) {
        this.#pending = this.#pending.slice(open.index);
        return out + this.#show(before);
      }
      if (end < 0) break; // never closed: it was text after all
      const inside = this.#pending.slice(open.index + open[0].length, end).trim();
      if (inside !== "") this.found.push(open[1] === undefined ? { kind: "skill", name: inside.slice(0, 64) } : { kind: "ask", name: open[1], text: inside });
      out += this.#show(before);
      this.#pending = this.#pending.slice(end + tag.length);
    }
    const keep = MAYBE.exec(this.#pending)?.[0].length ?? 0;
    const ready = this.#pending.slice(0, this.#pending.length - keep);
    this.#pending = this.#pending.slice(ready.length);
    return out + this.#show(ready);
  }

  /** @returns what is still held back at the end */
  flush(): string {
    const rest = this.#pending;
    this.#pending = "";
    return rest;
  }

  #show(text: string): string {
    this.#fences += text.split("```").length - 1;
    return text;
  }

  #inCode(before: string): boolean { return (this.#fences + before.split("```").length - 1) % 2 === 1; }
}
