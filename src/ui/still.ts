// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { isDir, isFile, join } from "../fsx.ts";
import type { Reply } from "./http.ts";
import { fileFor } from "./static-files.ts";

// A still picture of the page a build made: its first page with its styles, pictures and fonts put inside. No script runs
// in it, it loads nothing, and the browser keeps it apart from the app (an origin of its own).

const POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const TYPES: Readonly<Record<string, string>> = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon", woff2: "font/woff2" };
const MAX_PAGE = 2 * 1024 * 1024;
const MAX_ALL = 8 * 1024 * 1024;
const EMPTY = "data:,";

/** @returns the folder with a finished page to show, or null: the site itself, or what its build step wrote */
export function pageFolder(tree: string): string | null {
  if (tree === "" || !isDir(tree)) return null;
  return [join(tree, "dist"), join(tree, "out"), tree].find((dir) => isFile(join(dir, "index.html")) && showsSomething(join(dir, "index.html"))) ?? null;
}

// A page that only a script fills would be a white picture.
function showsSomething(file: string): boolean {
  if (fs.statSync(file).size > MAX_PAGE) return false;
  const body = fs.readFileSync(file, "utf8").replace(/^[\s\S]*?<body\b[^>]*>/i, "").replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, "");
  return /<img\b/i.test(body) || body.replace(/<[^>]*>/g, "").replace(/\s+/g, "").length >= 20;
}

/** @returns the page of a folder as one document that needs nothing else */
export function stillOf(dir: string): string {
  let left = MAX_ALL;
  const read = (url: string, base: string): Buffer | null => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(url)) return null;
    const file = fileFor(dir, url.startsWith("/") ? url : `${base}${url}`.replace(/(^|\/)\.\//g, "$1").replace(/[^/]+\/\.\.\//g, ""));
    const size = file === null ? 0 : fs.statSync(file).size;
    if (file === null || size > left) return null;
    left -= size;
    return fs.readFileSync(file);
  };
  const data = (url: string, base = ""): string => {
    if (url.startsWith("data:")) return url;
    const type = TYPES[(url.split(/[?#]/, 1)[0] ?? "").split(".").at(-1)?.toLowerCase() ?? ""];
    const bytes = type === undefined ? null : read(url, base);
    return bytes === null ? EMPTY : `data:${type};base64,${bytes.toString("base64")}`;
  };
  const css = (text: string, base: string): string => text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (_, _quote, url: string) => `url("${data(url.trim(), base)}")`).replace(/<\/style/gi, "");
  return fs.readFileSync(join(dir, "index.html"), "utf8")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, "")
    .replace(/<link\b[^>]*>/gi, (tag) => {
      const href = attribute(tag, "href");
      if (href === null || !/\brel\s*=\s*["']?stylesheet/i.test(tag)) return "";
      const text = read(href, "")?.toString("utf8");
      return text === undefined ? "" : `<style>${css(text, href.replace(/[^/]*$/, "").replace(/^\//, ""))}</style>`;
    })
    .replace(/<source\b[^>]*>/gi, "")
    .replace(/<img\b[^>]*>/gi, (tag) => tag.replace(/\s(?:srcset|sizes|loading)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/(\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (_, start: string, a?: string, b?: string, c?: string) => `${start}"${data(a ?? b ?? c ?? "")}"`));
}

function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? null;
}

/** The still as a reply that only the app itself may frame. */
export function stillReply(dir: string): Reply {
  return { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": POLICY, "X-Frame-Options": "SAMEORIGIN" }, body: stillOf(dir) };
}
