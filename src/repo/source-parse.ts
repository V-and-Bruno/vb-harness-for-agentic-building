// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Regex-level facts about one source file for the context map (DESIGN.md 5.2). Not a parser: good enough to draw the
// import graph and to show a file's surface.

export interface SourceFacts {
  /** raw specifiers */
  imports: string[];
  /** exported names */
  exports: string[];
  /** the lines that declare them */
  declarations: string[];
  /** Astro: the text of the Props type */
  props: string | null;
  /** Astro: exports getStaticPaths */
  staticPaths: boolean;
  /** content collections this file defines */
  collections: string[];
  /** content collections this file reads */
  usesCollections: string[];
}

/** This file, so a cache of its results can tell when it changed. */
export const PARSER_FILE = fileURLToPath(import.meta.url);

const LANGS: Readonly<Record<string, string>> = {
  ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts", ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js",
  ".astro": "astro", ".md": "markdown", ".mdx": "mdx", ".json": "json", ".css": "css", ".scss": "css", ".html": "html",
  ".rb": "ruby", ".py": "python",
};
const IMPORTS = [
  /^\s*(?:import|export)\s[^'";]*?\sfrom\s*["']([^"'\n]+)["']/gm,
  /^\s*import\s*["']([^"'\n]+)["']/gm,
  /\bimport\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\(\s*["']([^"'\n]+)["']\s*\)/g,
];
const PYTHON_IMPORTS = [/^\s*from\s+(\.{1,3}[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/, /^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)/];
const RUBY_IMPORT = /^\s*(require_relative|require)\s*\(?\s*["']([^"'\n]+)["']/;
const CSS_IMPORTS = [/@import\s+(?:url\(\s*)?["']([^"'\n]+)["']/gi];
const HTML_IMPORTS = [
  /<script\b[^>]*\bsrc\s*=\s*["']([^"'\n]+)["']/gi,
  /<link\b[^>]*\bhref\s*=\s*["']([^"'\n]+\.css(?:\?[^"'\n]*)?)["']/gi,
];
const DECLARATION = /^\s*export\s+(?:declare\s+)?(default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const EXPORT_LIST = /^\s*export\s+(?:type\s+)?\{([^}]*)\}(?:\s*from\s*["'][^"'\n]+["'])?/gm;
const EXPORT_NAMESPACE = /^\s*export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["'][^"'\n]+["']/;
const DEFAULT_EXPRESSION = /^\s*export\s+default\b/;
const CJS_NAMED = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/;
const CJS_DEFAULT = /^\s*module\.exports\s*=/;
const RUBY_DECLARATION = /^\s*(?:class|module)\s+([A-Z][\w:]*)|^\s*def\s+(?:(?:self|[A-Z]\w*)\.)?([a-zA-Z_]\w*[?!=]?)|^\s*attr_(?:reader|writer|accessor)\s+(.+)|^\s*([A-Z]\w*)\s*=\s*(?:Data\.define|Struct\.new)\b/;
const PYTHON_DECLARATION = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;
const PROPS_START = /^\s*(?:export\s+)?(?:interface\s+Props\b[^{\n]*|type\s+Props\s*=\s*)\{/m;
const STATIC_PATHS = /^\s*export\s+(?:async\s+function\s+getStaticPaths|function\s+getStaticPaths|const\s+getStaticPaths)\b/m;
const COLLECTION = /(?:const\s+([A-Za-z_$][\w$]*)\s*=|^\s*([A-Za-z_$][\w$]*)\s*:)\s*defineCollection\s*\(/gm;
const COLLECTION_USE = /\b(?:getCollection|getEntry)\s*\(\s*["']([^"'\n]+)["']/g;
const SCRIPT_BLOCK = /<script\b[^>]*>(.*?)<\/script>/gis;
const FRONTMATTER = /^\s*---\s*\n([\s\S]*?)^---[^\S\n]*$/m;
const MAX_DECLARATION = 200;

/** @returns the language tag of a path, "other" when unknown */
export function langOf(file: string): string {
  return LANGS[path.extname(file).toLowerCase()] ?? "other";
}

/** @returns what the file imports, exports and declares */
export function parseSource(file: string, content: string): SourceFacts {
  const lang = langOf(file);
  const code = lang === "astro" ? frontmatter(content) : content;
  const facts: SourceFacts = { imports: [], exports: [], declarations: [], props: null, staticPaths: false, collections: [], usesCollections: [] };
  switch (lang) {
    case "ts": case "js": case "astro": case "mdx":
      script(code, facts);
      break;
    case "ruby":
      ruby(code, facts);
      break;
    case "python":
      python(code, facts);
      break;
    case "css":
      facts.imports = captures(code, CSS_IMPORTS);
      break;
    case "html":
      facts.imports = captures(code, HTML_IMPORTS);
      break;
  }
  if (lang === "astro") {
    const template = content.trimStart().startsWith("---") ? content.replace(FRONTMATTER, "") : content;
    facts.imports.push(...captures(template, [SCRIPT_BLOCK]).flatMap((block) => captures(block, IMPORTS)));
    facts.exports.push("default");
    facts.props = props(code);
    facts.staticPaths = STATIC_PATHS.test(code);
  }
  facts.collections = [...new Set([...code.matchAll(COLLECTION)].map((m) => m[1] ?? m[2] ?? ""))];
  facts.usesCollections = captures(code, [COLLECTION_USE]);
  facts.imports = [...new Set(facts.imports)];
  facts.exports = [...new Set(facts.exports)];
  return facts;
}

/** @returns the script between the leading --- fences of an .astro file, or "" */
export function frontmatter(content: string): string {
  return content.trimStart().startsWith("---") ? (FRONTMATTER.exec(content)?.[1] ?? "") : "";
}

function captures(text: string, patterns: readonly RegExp[]): string[] {
  return [...new Set(patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m[1] ?? "")))];
}

function script(code: string, facts: SourceFacts): void {
  facts.imports = captures(code, IMPORTS);
  for (const line of code.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = DECLARATION.exec(line))) facts.exports.push(...(m[1] ? ["default"] : []), m[2] ?? "");
    else if ((m = EXPORT_NAMESPACE.exec(line)) || (m = CJS_NAMED.exec(line))) facts.exports.push(m[1] ?? "");
    else if (CJS_DEFAULT.test(line)) {
      const body = /module\.exports\s*=\s*\{([^}]*)\}/.exec(line)?.[1] ?? "";
      facts.exports.push("default", ...body.split(",").map((item) => item.split(":")[0]?.trim() ?? "").filter((k) => /^[A-Za-z_$][\w$]*$/.test(k)));
    } else if (DEFAULT_EXPRESSION.test(line)) facts.exports.push("default");
    else continue;
    facts.declarations.push(line.trim().slice(0, MAX_DECLARATION));
  }
  for (const m of code.matchAll(EXPORT_LIST)) {
    const list = (m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    for (const item of list.split(",")) {
      const name = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/).at(-1)?.trim() ?? "";
      if (name !== "") facts.exports.push(name);
    }
    if (list.trim() !== "") facts.declarations.push(`export { ${list.replace(/\s+/g, " ").trim()} }`.slice(0, MAX_DECLARATION));
  }
}

function ruby(code: string, facts: SourceFacts): void {
  for (const line of code.split("\n")) {
    const imported = RUBY_IMPORT.exec(line);
    if (imported) {
      const [, how, name = ""] = imported;
      facts.imports.push(how === "require_relative" && !name.startsWith(".") ? `./${name}` : name);
    }
    const m = RUBY_DECLARATION.exec(line);
    if (!m) continue;
    const name = m[1] ?? m[2] ?? m[4];
    if (name !== undefined) facts.exports.push(name);
    else for (const sym of (m[3] ?? "").matchAll(/:([a-zA-Z_]\w*)/g)) facts.exports.push(sym[1] ?? "");
    facts.declarations.push(line.trim().slice(0, MAX_DECLARATION));
  }
}

function python(code: string, facts: SourceFacts): void {
  for (const line of code.split("\n")) {
    for (const re of PYTHON_IMPORTS) {
      const raw = re.exec(line)?.[1];
      if (raw === undefined) continue;
      const dots = /^\.*/.exec(raw)?.[0].length ?? 0;
      const lead = dots === 0 ? "" : dots === 1 ? "./" : "../".repeat(dots - 1);
      facts.imports.push(lead + raw.slice(dots).replaceAll(".", "/"));
    }
    const m = PYTHON_DECLARATION.exec(line);
    if (!m) continue;
    facts.exports.push(m[1] ?? "");
    facts.declarations.push(line.trim().slice(0, MAX_DECLARATION));
  }
}

// The Props type text with its braces balanced, skipping strings and comments, or null.
function props(code: string): string | null {
  const m = PROPS_START.exec(code);
  if (m === null) return null;
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < code.length; i += 1) {
    const c = code.charAt(i);
    if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const end = code[i + 1] === "/" ? code.indexOf("\n", i) : code.indexOf("*/", i + 2) + 1;
      if (end <= 0) return null;
      i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      for (i += 1; i < code.length && code[i] !== c; i += 1) if (code[i] === "\\") i += 1;
    } else if (c === "{") {
      depth += 1;
    } else if (c === "}" && (depth -= 1) === 0) {
      return code.slice(m.index, i + 1).trim();
    }
  }
  return null;
}
