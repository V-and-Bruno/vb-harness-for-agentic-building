// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ConfigError } from "../errors.ts";
import type { Json } from "../parse.ts";
import { type FigmaLink, figmaLinks } from "./designs.ts";
import { outlineLines } from "./outline.ts";
import { type FigmaSource, NODE_ID, PICTURE_FORMATS, type PictureFormat } from "./source.ts";

/** Small enough that a model with little memory can read a few parts. */
const PAGE_CHARS = 3500;
const LINE_CHARS = 1200;
/** Requests for pictures in one task: each one counts toward the user's Figma plan. */
const MAX_PICTURES = 20;
const NO_LINK = "the user has given no Figma link yet. Ask them for one: in Figma, right-click the frame, then Copy/Paste as → Copy link to selection";

export const FIGMA_READ = {
  name: "figma_read",
  description: "Read the Figma design the user linked to, as a short outline in parts: frames, texts, sizes, layout, colours, fonts and where pictures go. Each line starts with its [id]. " +
    "Start without arguments; page reads on; node reads only the part with that id.",
  properties: { node: { type: "string" }, page: { type: "integer" }, link: { type: "string", description: "only when the user gave links to several files" } },
};

/** What a model may do with designs. It reads only files the user's own words link to: nothing else can choose one. */
export class FigmaTools {
  readonly #source: FigmaSource;
  readonly #links: FigmaLink[] = [];
  #pictures = 0;

  /** @param words what the user wrote; never text from a design, a file or a model */
  constructor(source: FigmaSource, ...words: string[]) {
    this.#source = source;
    words.forEach((w) => this.allow(w));
  }

  get hasLinks(): boolean { return this.#links.length > 0; }

  /** Take the links in something else the user wrote. One that names no frame is left out. */
  allow(words: string): void {
    for (const word of words.split(/\s+/)) {
      try {
        for (const l of figmaLinks(word)) if (!this.#links.some((k) => k.file === l.file && k.node === l.node)) this.#links.push(l);
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
      }
    }
  }

  /** @returns one part of the outline. @throws ConfigError */
  async read(args: Json): Promise<string> {
    const { file, node, url } = this.#target(args);
    const lines = outlineLines(await this.#source.node(file, node, url), 0, true).map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l));
    if (lines.length === 0) return "this part of the design is hidden or empty";
    const parts = pages(lines);
    const page = Math.min(Math.max(Math.trunc(Number(args["page"]) || 1), 1), parts.length);
    const others = this.#links.filter((l) => l.file === file && l.node !== node).map((l) => l.node);
    return [
      `Part ${page} of ${parts.length} of the design.${page === 1 ? summary(lines) : ""}`,
      ...(page === 1 && others.length > 0 ? [`The user also linked to: ${others.join(", ")}`] : []),
      parts[page - 1] ?? "",
      page < parts.length ? `(more: figma_read with ${JSON.stringify({ node, page: page + 1 })}, or with the id of the part you need)` : "(end of this part of the design)",
    ].join("\n");
  }

  /** @returns a picture of one node, checked to be one. @throws ConfigError */
  async picture(args: Json, format: PictureFormat): Promise<Buffer> {
    if (args["node"] == null || args["node"] === "") throw new ConfigError("give node: the id of the picture or icon, from figma_read");
    const { file, node, url } = this.#target(args);
    if (this.#pictures >= MAX_PICTURES) throw new ConfigError(`no more pictures from Figma in this task (${MAX_PICTURES})`);
    this.#pictures += 1;
    const data = await this.#source.picture(file, node, url, format);
    if (!isPicture(data, format)) throw new ConfigError(`what Figma sent is not a plain ${format} picture, so it was not saved`);
    return data;
  }

  #target(args: Json): FigmaLink {
    const [first] = this.#links;
    if (first === undefined) throw new ConfigError(NO_LINK);
    const files = new Set(this.#links.map((l) => l.file));
    let at = first;
    if (typeof args["link"] === "string" && args["link"].trim() !== "") {
      const [asked] = figmaLinks(args["link"]);
      if (asked === undefined || !files.has(asked.file)) throw new ConfigError(`only designs the user linked to can be read: ${this.#links.map((l) => l.url).join(", ")}`);
      at = asked;
    } else if (files.size > 1) throw new ConfigError(`the user linked to several files; give link, one of: ${this.#links.map((l) => l.url).join(", ")}`);
    const id = String(args["node"] ?? "").trim().replace(/^\[|\]$/g, "").replaceAll("-", ":");
    if (id === "") return at;
    if (!NODE_ID.test(id)) throw new ConfigError("node must be an id from the start of a line of figma_read, such as 12:34");
    return { ...at, node: id };
  }
}

/** @returns the format a file name stands for, or null */
export function formatOf(path: string): PictureFormat | null {
  const ending = path.toLowerCase().split(".").at(-1);
  return PICTURE_FORMATS.find((f) => f === (ending === "jpeg" ? "jpg" : ending)) ?? null;
}

// An SVG is text that a browser may run, so one with a script or a handler in it is no picture.
function isPicture(data: Buffer, format: PictureFormat): boolean {
  if (format === "png") return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (format === "jpg") return data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  const text = data.toString("utf8");
  return /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/.test(text) && !/<script|<foreignObject|<!ENTITY|javascript:|[\s"'/]on[a-z]+\s*=/i.test(text);
}

function pages(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last === undefined || last.length + line.length >= PAGE_CHARS) out.push(line);
    else out[out.length - 1] = `${last}\n${line}`;
  }
  return out;
}

/** The colours and fonts used most: what a look is chosen by. */
function summary(lines: readonly string[]): string {
  const bare = lines.map((l) => l.replace(/"(?:[^"\\]|\\.)*"/g, ""));
  const top = (pattern: RegExp, n: number): string => {
    const seen = new Map<string, number>();
    for (const [, hit = ""] of bare.join("\n").matchAll(pattern)) seen.set(hit, (seen.get(hit) ?? 0) + 1);
    return [...seen].sort((a, b) => b[1] - a[1]).slice(0, n).map(([hit]) => hit).join(", ");
  };
  const [colours, fonts] = [top(/(?:fill|stroke) (#[0-9A-F]{6})/g, 6), top(/, ([^,\n]{1,60} \d{3}(?: italic)? [\d.]+px)/g, 5)];
  return `${colours === "" ? "" : ` Most used colours: ${colours}.`}${fonts === "" ? "" : ` Most used fonts: ${fonts}.`}`;
}
