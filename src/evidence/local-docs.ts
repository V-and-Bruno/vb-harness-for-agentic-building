// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as path from "node:path";
import { isDir, isFile, join, readJson, walk, writeJson } from "../fsx.ts";
import { type Hit, TextIndex } from "./text-index.ts";

export const DOCS_CONTENT = "src/content/docs";
const SINCE = /<Since\s+v="(\d+\.\d+\.\d+)"\s*\/>/g;
const UPGRADE = /^en\/guides\/upgrade-to\/v(\d+)\.mdx?$/;

/** A part of a docs page under one heading. */
export interface DocSection {
  /** under src/content/docs */
  path: string;
  slug: string;
  title: string;
  heading: string;
  anchor: string;
  lineStart: number;
  lineEnd: number;
  text: string;
}

interface DocsIndex { commit: string; version: { latestSince: string; latestUpgradeGuide: number }; docs: DocSection[] }

/**
 * A searchable index of a local official docs checkout (English pages), split into sections with file path and line
 * range, so every excerpt can be checked by opening the file. The documented version is read from the docs themselves,
 * never from the folder name.
 */
export class LocalDocs {
  readonly commit: string;
  /** the newest version the docs mention */
  readonly documentsUpTo: string;
  readonly major: number;
  readonly #index: TextIndex<DocSection>;

  private constructor(data: DocsIndex) {
    this.commit = data.commit;
    this.documentsUpTo = data.version.latestSince;
    this.major = Number.parseInt(this.documentsUpTo, 10) || data.version.latestUpgradeGuide;
    this.#index = new TextIndex(data.docs);
  }

  /**
   * @param cacheDir .cache/; the index is cached per docs commit
   * @returns null when the checkout is missing
   */
  static load(root: string, cacheDir: string | null = null): LocalDocs | null {
    if (!isDir(join(root, DOCS_CONTENT, "en"))) return null;
    const commit = headCommit(root);
    const cache = cacheDir !== null && commit !== "unknown" ? join(cacheDir, `docs-local-${commit.slice(0, 12)}.json`) : null;
    if (cache !== null && isFile(cache)) return new LocalDocs(readJson(cache) as DocsIndex); // written by this class
    const data = buildIndex(root, commit);
    if (cache !== null) writeJson(cache, data);
    return new LocalDocs(data);
  }

  search(query: string, k = 5, minMatched = 0): Hit<DocSection>[] {
    return this.#index.search(query, k, minMatched);
  }
}

/** @returns the page's sections by heading, with line ranges; headings inside code fences are not headings */
export function sectionize(rel: string, content: string): DocSection[] {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const title = (/^title:\s*(.+)$/m.exec(lines.slice(1, Math.max(close, 1)).join("\n"))?.[1] ?? rel).trim().replace(/^['"]|['"]$/g, "");
  const slug = rel.replace(/^en\//, "").replace(/\.mdx?$/, "").replace(/\/index$/, "");
  const sections: DocSection[] = [];
  let start = close + 1;
  let heading = title;
  const flush = (end: number): void => {
    const body = lines.slice(start, end).filter((l) => !/^import\s.+from\s/.test(l)).join("\n").trim();
    if (body.length < 20) return;
    sections.push({ path: rel, slug, title, heading, anchor: heading === title ? "" : anchorOf(heading), lineStart: start + 1, lineEnd: end, text: `${heading}\n${body}` });
  };
  let fence: string | null = null;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      continue;
    }
    if (mark !== undefined) {
      fence = mark;
      continue;
    }
    const found = /^#{2,4}\s+(.+)$/.exec(line)?.[1];
    if (found === undefined) continue;
    flush(i);
    start = i;
    heading = found.replace(/\{#[^}]+\}\s*$/, "").trim();
  }
  flush(lines.length);
  return sections;
}

function anchorOf(heading: string): string {
  return heading.toLowerCase().replaceAll("`", "").replace(/[^a-z0-9\s:-]/g, "").trim().replace(/[\s:]+/g, "-");
}

function buildIndex(root: string, commit: string): DocsIndex {
  const base = join(root, DOCS_CONTENT);
  const order = (v: string): number => v.split(".").reduce((n, part) => n * 10_000 + Number(part), 0);
  let latestSince = "0.0.0";
  let latestUpgradeGuide = 0;
  const docs: DocSection[] = [];
  for (const rel of walk(join(base, "en")).filter((f) => /\.mdx?$/.test(f)).map((f) => `en/${f}`)) {
    const content = fs.readFileSync(join(base, rel), "utf8");
    for (const [, v = "0.0.0"] of content.matchAll(SINCE)) if (order(v) > order(latestSince)) latestSince = v;
    latestUpgradeGuide = Math.max(latestUpgradeGuide, Number(UPGRADE.exec(rel)?.[1] ?? 0));
    docs.push(...sectionize(rel, content));
  }
  return { commit, version: { latestSince, latestUpgradeGuide }, docs };
}

// The checkout's HEAD commit, read from .git (a folder, or a worktree's file) without running git.
function headCommit(root: string): string {
  const read = (file: string): string | null => (isFile(file) ? fs.readFileSync(file, "utf8").trim() : null);
  const pointer = read(join(root, ".git"));
  const dir = pointer === null ? join(root, ".git") : path.resolve(root, pointer.replace(/^gitdir:\s*/, ""));
  const head = read(join(dir, "HEAD"));
  if (head === null) return "unknown";
  if (/^[0-9a-f]{40}$/.test(head)) return head;
  const ref = head.replace(/^ref:\s*/, "");
  const common = path.resolve(dir, read(join(dir, "commondir")) ?? ".");
  const packed = read(join(common, "packed-refs"))?.split("\n").find((l) => l.endsWith(` ${ref}`));
  return read(join(dir, ref)) ?? read(join(common, ref)) ?? packed?.split(" ")[0] ?? "unknown";
}
