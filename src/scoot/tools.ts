// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ParseError } from "../errors.ts";
import { isFile, join, readJson, writeAtomic } from "../fsx.ts";
import type { Gate } from "../gates/gate.ts";
import { ANSI } from "../gates/parsers.ts";
import type { Runner } from "../gates/runner.ts";
import * as parse from "../parse.ts";
import type { Json } from "../parse.ts";
import { normalizePath, resolveInWorktree } from "../repo/paths.ts";

/** Where VB Scoot keeps what git ignores. */
const SCRATCH = ".vbs";
const PACKAGE = "node_modules/vb-scoot";
const PICTURE = /\.(?:png|jpe?g|webp|avif|gif|tiff?|svg)$/i;
/** A step or an item of the manual: never an option, a path upwards or anything a shell knows. */
const WORD = /^[A-Za-z0-9](?:[A-Za-z0-9 ._:/-]{0,78}[A-Za-z0-9])?$/;
const DESIGN = /^(?:palette|look|header|footer|background|motion|accent|hero:[a-z][a-z0-9-]{0,39})$/;
const VALUE = /^(?:#[0-9a-f]{6}|[a-z][a-z0-9-]{0,39})$/i;
const MAX_ANSWER = 24_000;
const MAX_FACTS = 6000;
const MOVES = ["back", "forward", "where"];

const STR = { type: "string" };
type Tool = readonly [name: string, description: string, properties: Json, required?: string[]];
const TOOLS: readonly Tool[] = [
  ["scoot_next", "Show the one question to answer now.", {}],
  ["scoot_answer", "Answer that question, with text or JSON as it asks. If something is wrong, the result says what to change.", { answer: STR }],
  ["scoot_say", "Write down facts the user gave, in their words, so later questions can use them.", { facts: STR }],
  ["scoot_move", "Go to another step: back, forward, where (shows the steps), or the name of a step.", { to: STR }],
  ["scoot_docs", "Read the manual about one thing; without item, what there is.", { item: STR }, []],
  ["scoot_image", "Add a picture that is in the project. alt says in a few words what it shows. at, if you know it, is the place it belongs, such as home/hero; scoot_check doctor lists places without one.", { file: STR, alt: STR, at: STR }, ["file", "alt"]],
  ["scoot_design", "Change one thing about the design: palette, look, header, footer, background, motion, accent, or hero:home for the top of a page. Without value, shows the choices.", { name: STR, value: STR }, ["name"]],
  ["scoot_logo", "Use a picture that is in the project as the logo.", { file: STR }],
  ["scoot_check", "doctor finds what is still wrong; build makes the finished site.", { what: { type: "string", enum: ["doctor", "build"] } }],
];
export const SCOOT_TOOLS = TOOLS.map(([name]) => name);
/** Those that change the project. */
export const SCOOT_WRITES = ["scoot_answer", "scoot_say", "scoot_image", "scoot_design", "scoot_logo"];

/** What a model may do in a VB Scoot project. Every command is fixed here; a model gives only checked values (I3). */
export class ScootTools {
  readonly #root: string;
  readonly #runner: Runner;
  readonly #protected: readonly string[];

  constructor(options: { root: string; runner: Runner; protectedPaths: readonly string[] }) {
    this.#root = options.root;
    this.#runner = options.runner;
    this.#protected = options.protectedPaths;
  }

  static readonly tools: readonly Tool[] = TOOLS;

  /** @returns what the framework said; ok is false when it refused. @throws ParseError, PathError */
  async call(name: string, args: Json): Promise<{ ok: boolean; text: string }> {
    switch (name) {
      case "scoot_next": return this.#run(["next"]);
      case "scoot_answer": return this.#answer(textOf(args["answer"]));
      case "scoot_say": return this.#run(["say", words(args["facts"], "facts", MAX_FACTS)]);
      case "scoot_move": {
        const to = word(args["to"], "to");
        return this.#run(MOVES.includes(to) ? [to] : ["go", to]);
      }
      case "scoot_docs": return this.#run(textOf(args["item"]).trim() === "" ? ["docs"] : ["docs", word(args["item"], "item")]);
      case "scoot_image": return this.#run(["image", this.#picture(args["file"]), "--alt", words(args["alt"], "alt", 300), ...(textOf(args["at"]).trim() === "" ? [] : ["--at", word(args["at"], "at")])]);
      case "scoot_design": return this.#design(args);
      case "scoot_logo": return this.#run(["logo", this.#picture(args["file"])]);
      case "scoot_check": return this.#run([parse.oneOf(args["what"], "what", ["doctor", "build"])], 900);
      default: throw new ParseError(`there is no tool ${JSON.stringify(name.slice(0, 40))}`);
    }
  }

  /** Where a picture from a design is put until scoot_image takes it. */
  pictureFile(node: string, ending: string): string { return `${SCRATCH}/figma/${node.replace(/[^A-Za-z0-9]+/g, "-")}.${ending}`; }

  /**
   * A site with sign-in needs a secret, and its own check fails without one. Git ignores the file it is in, so a copy of
   * the project has none: make one for the copy, and never take the user's along.
   */
  async makeSecret(): Promise<void> {
    const site = join(this.#root, "vbs.json");
    if (!isFile(site) || !isFile(join(this.#root, PACKAGE, "package.json"))) return;
    if (/"mode"\s*:\s*"web"/.test(fs.readFileSync(site, "utf8"))) await this.#run(["secret", "make", "BETTER_AUTH_SECRET"]);
  }

  // Where the site lives, who gets its messages and what is measured stay the user's.
  #design(args: Json): Promise<{ ok: boolean; text: string }> {
    const name = word(args["name"], "name"), value = textOf(args["value"]).trim();
    if (!DESIGN.test(name)) throw new ParseError("name: one of palette, look, header, footer, background, motion, accent, or hero: and the name of a page");
    if (value !== "" && !VALUE.test(value)) throw new ParseError("value: one of the choices, or a colour such as #1f6feb for accent");
    return this.#run(["set", name, ...(value === "" ? [] : [value])]);
  }

  // Through a file: an answer is long, and could look like an option.
  async #answer(answer: string): Promise<{ ok: boolean; text: string }> {
    if (answer.trim() === "") throw new ParseError("give the answer");
    if (answer.length > MAX_ANSWER) throw new ParseError(`the answer is too long (${answer.length} characters; at most ${MAX_ANSWER})`);
    const file = `${SCRATCH}/answer-${randomBytes(4).toString("hex")}.txt`;
    const full = resolveInWorktree(this.#root, file, this.#protected);
    writeAtomic(full, answer);
    try {
      return await this.#run(["answer", "--file", file]);
    } finally {
      fs.rmSync(full, { force: true });
    }
  }

  #picture(path: unknown): string {
    const rel = normalizePath(path);
    const full = resolveInWorktree(this.#root, rel, this.#protected);
    if (!PICTURE.test(rel)) throw new ParseError(`${rel} is not a picture (PNG, JPG, WebP, AVIF, GIF, TIFF or SVG)`);
    if (!isFile(full)) throw new ParseError(`there is no file ${rel} in the project`);
    return rel.startsWith("-") ? `./${rel}` : rel;
  }

  async #run(args: readonly string[], timeoutSec = 180): Promise<{ ok: boolean; text: string }> {
    const gate: Gate = { name: `vbs ${args[0]}`, argv: ["node", this.#program(), ...args], scope: "project", parser: null, blocking: false, costRank: 0, phase: "task", timeoutSec, suiteArgv: null };
    const { result, output } = await this.#runner.runWithOutput(gate);
    const text = output.replace(ANSI, "").trim();
    if (result.status === "passed") return { ok: true, text: text === "" ? "done" : text };
    return { ok: false, text: text === "" || result.status !== "failed" ? [result.reason ?? `vbs ${args[0]} failed`, text].filter((t) => t !== "").join("\n") : text };
  }

  // The program the installed package names, run by node itself: a launcher script on Windows would not take every text.
  #program(): string {
    const file = join(this.#root, PACKAGE, "package.json");
    if (!isFile(file)) throw new ParseError("VB Scoot is not installed in this project. Tell the user to install the project's dependencies");
    const bin = parse.object(parse.object(readJson(file), "vb-scoot").bin, "vb-scoot.bin");
    return `${PACKAGE}/${normalizePath(parse.str(bin["vbs"], "vb-scoot.bin.vbs"))}`;
  }
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
}

function word(value: unknown, name: string): string {
  const text = textOf(value).trim();
  if (!WORD.test(text) || text.split(/[/ ]/).includes("..")) throw new ParseError(`${name}: one name of letters, digits, spaces and . _ : / -`);
  return text;
}

/** Words of a sentence: never empty, and never read as an option. */
function words(value: unknown, name: string, max: number): string {
  const text = textOf(value).replaceAll("\0", "").trim().replace(/^[-\s]+/, "");
  if (text === "") throw new ParseError(`give ${name}`);
  if (text.length > max) throw new ParseError(`${name}: at most ${max} characters, not ${text.length}`);
  return text;
}
