// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isFile, join, slash } from "./fsx.ts";

// Renders prompts/<name>.md with plain values (DESIGN.md 4.5). A template cannot run code. Its whole syntax:
//   {{name}}                                  a value; a list is joined with ", "
//   {{#if name}} ... {{else}} ... {{/if}}     when the value is not empty (null, false, "" and [] are empty)
//   {{#unless name}} ... {{/unless}}          the opposite
//   {{#each names as n}} ... {{n}} ... {{/each}}
//   {{! comment }}
// A block tag or comment alone on its line leaves no line behind. Values are inserted as they are and never read as
// template text; untrusted text arrives already fenced. The model client appends the profile's promptNotes, last.

export type PromptValue = string | number | boolean | null | readonly string[];
export type PromptValues = Readonly<Record<string, PromptValue>>;

/** The folder with the templates: next to src/ in a checkout, next to dist/ in the published package. */
export const PROMPTS_DIR = slash(fileURLToPath(new URL("../prompts", import.meta.url)));
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
const TAG = /^[ \t]*\{\{([#/!][^}]*|else)\}\}[ \t]*\r?\n|\{\{([^}]*)\}\}/gm;

type Node =
  | { kind: "text"; text: string }
  | { kind: "value"; name: string }
  | { kind: "if"; name: string; negate: boolean; then: Node[]; otherwise: Node[] }
  | { kind: "each"; name: string; item: string; body: Node[] };

const cache = new Map<string, { mtimeMs: number; nodes: Node[] }>();

/**
 * @param name template name without extension, e.g. "implement_system"
 * @throws Error on an unknown template, or a template that uses a value the caller did not give
 */
export function renderPrompt(name: string, values: PromptValues = {}): string {
  if (!NAME.test(name)) throw new Error(`prompt name ${JSON.stringify(name)}`);
  const file = join(PROMPTS_DIR, `${name}.md`);
  if (!isFile(file)) throw new Error(`no prompt template ${name}`);
  const mtimeMs = fs.statSync(file).mtimeMs;
  let entry = cache.get(file);
  if (entry?.mtimeMs !== mtimeMs) {
    entry = { mtimeMs, nodes: compile(fs.readFileSync(file, "utf8"), name) };
    cache.set(file, entry);
  }
  return write(entry.nodes, new Map(Object.entries(values)), name).trim();
}

/** Render template text directly (tests, and renderPrompt's engine). */
export function renderTemplate(source: string, values: PromptValues): string {
  return write(compile(source, "template"), new Map(Object.entries(values)), "template");
}

function compile(source: string, name: string): Node[] {
  const root: Node[] = [];
  const open: { tag: string; parent: Node[]; node: Node }[] = [];
  let into = root;
  let at = 0;
  const text = (until: number): void => {
    if (until > at) into.push({ kind: "text", text: source.slice(at, until) });
  };
  for (const m of source.matchAll(TAG)) {
    text(m.index);
    at = m.index + m[0].length;
    const code = (m[1] ?? m[2] ?? "").trim();
    if (code.startsWith("!")) continue;
    const block = /^#(if|unless|each)\s+(\w+)(?:\s+as\s+(\w+))?$/.exec(code);
    if (block) {
      const [, tag = "", value = "", item] = block;
      if ((tag === "each") !== (item !== undefined)) throw new Error(`prompt ${name}: malformed {{${code}}}`);
      const node: Node = item === undefined
        ? { kind: "if", name: value, negate: tag === "unless", then: [], otherwise: [] }
        : { kind: "each", name: value, item, body: [] };
      into.push(node);
      open.push({ tag, parent: into, node });
      into = node.kind === "each" ? node.body : (node as Extract<Node, { kind: "if" }>).then;
    } else if (code === "else") {
      const top = open.at(-1)?.node;
      if (top?.kind !== "if") throw new Error(`prompt ${name}: {{else}} outside an if`);
      into = top.otherwise;
    } else if (code.startsWith("/")) {
      const top = open.pop();
      if (top === undefined || top.tag !== code.slice(1)) throw new Error(`prompt ${name}: {{${code}}} closes nothing`);
      into = top.parent;
    } else if (/^\w+$/.test(code)) {
      into.push({ kind: "value", name: code });
    } else {
      throw new Error(`prompt ${name}: unknown tag {{${code}}}`);
    }
  }
  text(source.length);
  if (open.length > 0) throw new Error(`prompt ${name}: {{#${open.at(-1)?.tag}}} is not closed`);
  return root;
}

function write(nodes: readonly Node[], values: ReadonlyMap<string, PromptValue>, prompt: string): string {
  const get = (name: string): PromptValue => {
    const value = values.get(name);
    if (value === undefined) throw new Error(`prompt ${prompt}: no value for {{${name}}}`);
    return value;
  };
  return nodes.map((node) => {
    switch (node.kind) {
      case "text": return node.text;
      case "value": {
        const value = get(node.name);
        return Array.isArray(value) ? value.join(", ") : String(value ?? "");
      }
      case "if": return write(isEmpty(get(node.name)) === node.negate ? node.then : node.otherwise, values, prompt);
      case "each": {
        const list = get(node.name);
        if (!Array.isArray(list)) throw new Error(`prompt ${prompt}: {{#each ${node.name}}} needs a list`);
        return list.map((item: string) => write(node.body, new Map([...values, [node.item, item]]), prompt)).join("");
      }
    }
  }).join("");
}

function isEmpty(value: PromptValue): boolean {
  if (value === null || value === false) return true;
  if (typeof value === "string") return value.trim() === "";
  return Array.isArray(value) && value.length === 0;
}
