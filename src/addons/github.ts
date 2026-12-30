// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { isObject } from "../parse.ts";
import { parseGitHubSkillSource } from "../ui/github-skills.ts";
import { MANIFEST } from "./manifest.ts";
import type { Files, Source } from "./store.ts";

// Brings an add-on from a public GitHub repository, file by file, over https. Nothing of it runs here, and no program is
// started for it. The files are held in memory until the user has seen what it asks for and said yes.

const API = "https://api.github.com/repos";
const RAW = "https://raw.githubusercontent.com";
const HEADERS = { "User-Agent": "vb-harness", Accept: "application/vnd.github+json" };
const TIMEOUT_MS = 20_000;
export const MAX_FILES = 300;
export const MAX_BYTES = 10 * 1024 * 1024;
const AT_ONCE = 6;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** @param text "owner/repo", or a link to a repository or a folder of it. @throws ParseError */
export function sourceOf(text: string): Omit<Source, "commit"> {
  let s: ReturnType<typeof parseGitHubSkillSource>;
  try {
    s = parseGitHubSkillSource(text);
  } catch {
    throw new ParseError("Write the add-on's address on GitHub, such as owner/name or https://github.com/owner/name.");
  }
  const path = s.kind === "file" ? s.path.replace(/(?:^|\/)[^/]*$/, "") : s.path;
  return { repo: `${s.owner}/${s.repo}`, ref: s.ref, path };
}

/** @returns the commit an add-on's source is at now. @throws ParseError */
export async function newestCommit(source: Omit<Source, "commit">, fetcher: Fetch): Promise<string> {
  const data = await json(fetcher, `${API}/${source.repo}/commits/${encodeURIComponent(source.ref ?? "HEAD")}`, source.repo);
  const sha = isObject(data) ? data["sha"] : null;
  if (typeof sha !== "string" || !/^[0-9a-f]{40,64}$/.test(sha)) throw new ParseError("GitHub gave an answer that makes no sense. Try again later.");
  return sha;
}

/** @throws ParseError when it is not there, not an add-on, or too large */
export async function download(source: Source, fetcher: Fetch): Promise<Files> {
  const data = await json(fetcher, `${API}/${source.repo}/git/trees/${source.commit}?recursive=1`, source.repo);
  if (!isObject(data) || !Array.isArray(data["tree"])) throw new ParseError("GitHub gave an answer that makes no sense. Try again later.");
  if (data["truncated"] === true) throw new ParseError("that repository is too large for an add-on");
  const below = source.path === "" ? "" : `${source.path}/`;
  const wanted = data["tree"].flatMap((e): { path: string; size: number }[] => {
    if (!isObject(e) || e["type"] !== "blob" || e["mode"] === "120000" || typeof e["path"] !== "string" || !e["path"].startsWith(below)) return [];
    const path = e["path"].slice(below.length);
    // Hidden files are the author's own business (.git, .github): an add-on needs none.
    return path.split("/").some((p) => p.startsWith(".") || p === "node_modules") ? [] : [{ path, size: Number(e["size"]) || 0 }];
  });
  if (!wanted.some((f) => f.path === MANIFEST)) throw new ParseError(`${source.repo}${below === "" ? "" : `/${source.path}`} is not an add-on: it has no ${MANIFEST}`);
  if (wanted.length > MAX_FILES) throw new ParseError(`that add-on has more than ${MAX_FILES} files`);
  checkPaths(wanted.map((f) => f.path));
  if (wanted.reduce((n, f) => n + f.size, 0) > MAX_BYTES) throw new ParseError("that add-on is larger than 10 MB");
  const files = new Map<string, Uint8Array>();
  const left = [...wanted];
  let room = MAX_BYTES;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let f = left.shift(); f !== undefined; f = left.shift()) {
      const url = `${RAW}/${source.repo}/${source.commit}/${`${below}${f.path}`.split("/").map(encodeURIComponent).join("/")}`;
      const bytes = new Uint8Array(await (await ask(fetcher, url, source.repo)).arrayBuffer());
      if ((room -= bytes.length) < 0) throw new ParseError("that add-on is larger than 10 MB");
      files.set(f.path, bytes);
    }
  }));
  return files;
}

/** File names that mean the same thing on every system. @throws ParseError */
export function checkPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const isPlain = path.length <= 200 && path.split("/").every((p) => p !== "" && !/[\\:*?"<>|\p{Cc}]|^\.|[. ]$/u.test(p) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p));
    if (!isPlain) throw new ParseError(`that add-on has a file with a name not every computer can store: ${path.replace(/\p{Cc}/gu, "?").slice(0, 80)}`);
    if (seen.has(path.toLowerCase())) throw new ParseError(`that add-on has two files with the same name: ${path}`);
    seen.add(path.toLowerCase());
  }
}

async function ask(fetcher: Fetch, url: string, repo: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetcher(url, { headers: HEADERS, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ParseError("Could not reach GitHub. Check your connection and try again.");
  }
  if (res.ok) return res;
  if (res.status === 404 || res.status === 422) throw new ParseError(`Could not find ${repo} on GitHub. Only public repositories can be added.`);
  if (res.status === 409) throw new ParseError(`${repo} is empty.`);
  if (res.status === 403 || res.status === 429) throw new ParseError("GitHub takes no more questions for now. Try again in an hour.");
  throw new ParseError(`GitHub answered ${res.status}. Try again later.`);
}

async function json(fetcher: Fetch, url: string, repo: string): Promise<unknown> {
  try {
    return await (await ask(fetcher, url, repo)).json();
  } catch (error) {
    if (error instanceof ParseError) throw error;
    throw new ParseError("GitHub gave an answer that makes no sense. Try again later.");
  }
}
