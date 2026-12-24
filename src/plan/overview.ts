// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { PathError } from "../errors.ts";
import { basename, join, readTextOrNull } from "../fsx.ts";
import { estimate } from "../model/tokens.ts";
import { isObject } from "../parse.ts";
import type { RepoMap } from "../repo/map.ts";
import { type Summarize, fileSection } from "../task/gather.ts";
import { fence } from "../untrusted.ts";

const MAX_FILES = 400;
const MAX_SUMMARIES = 8;
const MAX_PACKAGES = 80;
const SHORT_WORDS = new Set(["api", "nav", "app", "faq", "seo", "rss", "env", "cli", "url", "tab"]);
const STOP_WORDS = new Set(("the and for with that this from into have make add show use when what which while will should would could need want " +
  "change update create remove delete file files code page pages feature build like also only each all not are but can our your them they their " +
  "been more some than then just after before about here there where does done both very onto over under again please existing task").split(" "));

export interface OverviewOptions {
  root: string;
  request: string;
  /** tokens for the whole overview */
  budget: number;
  protectedPaths: readonly string[];
  map: RepoMap;
  /** without it only cached summaries are used */
  summarize?: Summarize | null;
  nonce?: string;
}

/**
 * The planner's view of the repository (DESIGN.md 5.3), from the context map: the file tree, installed packages, the
 * full text of files whose path matches a word of the request, then signatures and summaries of their neighbours in the
 * import graph, packed to the budget.
 * @returns prompt sections, each fenced
 */
export async function overview({ root, request, budget, protectedPaths, map, summarize = null, nonce }: OverviewOptions): Promise<string[]> {
  const out: string[] = [];
  let left = budget;
  const add = (text: string | null): void => {
    const cost = estimate(text);
    if (text === null || cost > left) return;
    out.push(text);
    left -= cost;
  };
  add(fileTree(map, budget, nonce));
  // A field planner asked a blocking question on a false claim ("no vitest dependency"); it now sees what is installed.
  add(packages(root, left, nonce));
  const named = rankPaths(map.paths, request);
  for (const rel of named) add(readable(root, rel, protectedPaths, nonce));
  const near = [...new Set(named.flatMap((rel) => map.related(rel, 2)))].filter((rel) => !named.includes(rel));
  for (const rel of near) add(`Signature of ${rel}:\n${fence(map.signature(rel), nonce)}`);
  const lines: string[] = [];
  const section = (): string => `Summaries of related files:\n${fence(lines.join("\n"), nonce)}`;
  for (const rel of near.slice(0, MAX_SUMMARIES)) {
    if (summarize !== null && left - estimate(section()) < 30) break;
    const text = await map.summary(rel, summarize ?? undefined);
    if (text !== null) lines.push(`${rel}: ${text}`);
  }
  if (lines.length > 0) add(section());
  return out;
}

// The longest list of the entries that fits, each cut told as a number.
function fileTree(map: RepoMap, budget: number, nonce?: string): string | null {
  const paths = map.paths;
  const entries = paths.slice(0, MAX_FILES).map((rel) => {
    const e = map.get(rel);
    return `${rel} (${e?.bytes} bytes)${e?.route ? `, route ${e.route}` : ""}`;
  });
  return longestFit(entries.length, budget, (n) => {
    const hidden = paths.length - n;
    return `Files in the repository:\n${fence([...entries.slice(0, n), ...(hidden > 0 ? [`... and ${hidden} more files`] : [])].join("\n"), nonce)}`;
  });
}

function packages(root: string, room: number, nonce?: string): string | null {
  const found = Object.entries(MANIFESTS).map(([file, read]) => [file, read(readTextOrNull(join(root, file)) ?? "")] as const).filter(([, lines]) => lines.length > 0);
  const lines = found.flatMap(([, l]) => l).slice(0, MAX_PACKAGES);
  if (lines.length === 0) return null;
  const head = `Installed packages (from ${found.map(([file]) => file).join(", ")}; plan only with these, never an install):`;
  return longestFit(lines.length, room, (n) => (n === 0 ? null : `${head}\n${fence(lines.slice(0, n).join("\n"), nonce)}`));
}

function longestFit(max: number, room: number, text: (n: number) => string | null): string | null {
  let [lo, hi, best] = [0, max, null as string | null];
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const made = text(mid);
    if (made === null || estimate(made) <= room) [best, lo] = [made ?? best, mid + 1];
    else hi = mid - 1;
  }
  return best;
}

/** @returns paths that match a word of the request, best first */
export function rankPaths(paths: readonly string[], request: string): string[] {
  const asked = request.toLowerCase();
  const words = [...new Set(asked.match(/[a-z][a-z0-9]{2,}/g) ?? [])].filter((w) => SHORT_WORDS.has(w) || (w.length >= 4 && !STOP_WORDS.has(w)));
  if (words.length === 0) return [];
  return paths.map((rel) => {
    const lower = rel.toLowerCase();
    const parts = lower.split("/");
    const base = basename(lower).replace(/\.[^.]+$/, "");
    const score = words.reduce((n, w) => n + (base === w ? 20 : parts.includes(w) ? 10 : w.length >= 4 && lower.includes(w) ? 3 : 0), asked.includes(lower) ? 100 : 0);
    return { rel, score };
  }).filter((p) => p.score > 0).sort((a, b) => b.score - a.score || (a.rel < b.rel ? -1 : 1)).map((p) => p.rel);
}

const MANIFESTS: Record<string, (text: string) => string[]> = {
  "package.json": (text) => {
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      return [];
    }
    if (!isObject(pkg)) return [];
    const tags = { dependencies: "", devDependencies: " (dev)", peerDependencies: " (peer)", optionalDependencies: " (optional)" };
    return Object.entries(tags).flatMap(([key, tag]) => {
      const deps = pkg[key];
      return isObject(deps) ? Object.entries(deps).map(([name, version]) => `${name} ${version}${tag}`) : [];
    });
  },
  Gemfile: (text) => [...text.matchAll(/^\s*gem\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/gm)].map((m) => (m[2] ? `${m[1]} ${m[2]}` : m[1] ?? "")),
  "pyproject.toml": (text) => [...(/^dependencies\s*=\s*\[(.*?)\]/ms.exec(text)?.[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((m) => (m[1] ?? "").trim()).filter(Boolean),
  "requirements.txt": (text) => text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter((l) => l !== "" && !l.startsWith("-")),
  "Cargo.toml": (text) => [...(/^\[(?:dev-)?dependencies\]\s*\n(.*?)(?=^\[|(?![^]))/ms.exec(text)?.[1] ?? "")
    .matchAll(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/gm)].map((m) => `${m[1]} ${m[2] ?? m[3]}`),
};

function readable(root: string, rel: string, protectedPaths: readonly string[], nonce?: string): string | null {
  try {
    return fileSection(root, rel, protectedPaths, nonce);
  } catch (error) {
    if (error instanceof PathError) return null;
    throw error;
  }
}
