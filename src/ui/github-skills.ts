// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ModelUnavailableError, ParseError } from "../errors.ts";
import { AnswerTooLargeError, type HttpLike, isOk } from "../model/http.ts";
import { isObject } from "../parse.ts";
import { parseSkillMarkdown, slugOf } from "../skills.ts";

// Fetches skill markdown files strictly from GitHub (github.com / raw.githubusercontent.com) so the user can review
// instructions before saving. Never writes to disk and never fetches arbitrary hosts.

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9._/-]{1,120}$/;
const TIMEOUT_SEC = 10;
const MAX_BYTES = 64_000;
const MAX_LIST = 40;
const HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "vb-harness" };
const SKILL_DIRS = ["skills", ".agents/skills"];

export type GitHubSkillSource =
  | { kind: "file"; owner: string; repo: string; ref: string; path: string }
  | { kind: "dir"; owner: string; repo: string; ref: string | null; path: string };

export interface GitHubSkillItem {
  name: string;
  path: string;
  url: string;
}

export type GitHubSkillResult =
  | { kind: "skill"; skill: { name: string; description: string; body: string; sourceUrl: string } }
  | { kind: "list"; repo: string; items: GitHubSkillItem[] };

function cleanPath(raw: string): string {
  const parts = raw.split("/").filter((s) => s !== "");
  for (const part of parts) {
    if (part === "." || part === ".." || /[\r\n?#\\]/.test(part)) throw new ParseError("That GitHub path is not valid.");
  }
  return parts.join("/");
}

function validateRepo(owner: string, rawRepo: string): { owner: string; repo: string } {
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") {
    throw new ParseError("Enter a GitHub link or owner/repo, such as owner/repo or https://github.com/owner/repo/blob/main/SKILL.md.");
  }
  return { owner, repo };
}

function validateRef(ref: string): string {
  if (!REF.test(ref) || ref.includes("..") || ref.startsWith("/") || ref.endsWith("/")) throw new ParseError("That GitHub branch or tag name is not valid.");
  return ref;
}

/** Parse a GitHub URL or owner/repo shorthand into a strictly validated GitHub target. @throws ParseError */
export function parseGitHubSkillSource(raw: string): GitHubSkillSource {
  const text = raw.trim();
  if (text === "") throw new ParseError("Paste a GitHub link or owner/repo first.");

  // Shorthand: owner/repo or owner/repo/path/to/skill
  if (!/^[a-z]+:\/\//i.test(text) && !/^(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)\//i.test(text)) {
    const parts = text.split("/").filter(Boolean);
    if (parts.length < 2) throw new ParseError("Enter a GitHub link or owner/repo.");
    const { owner, repo } = validateRepo(parts[0] ?? "", parts[1] ?? "");
    const rest = cleanPath(parts.slice(2).join("/"));
    return { kind: "dir", owner, repo, ref: null, path: rest };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ParseError("That does not look like a valid GitHub URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ParseError("Only GitHub links are supported.");
  const host = url.hostname.toLowerCase();
  let segs: string[];
  try {
    segs = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  } catch {
    throw new ParseError("That GitHub link has invalid encoding.");
  }

  if (host === "raw.githubusercontent.com") {
    if (segs.length < 4) throw new ParseError("That raw GitHub link is missing a file path.");
    const { owner, repo } = validateRepo(segs[0] ?? "", segs[1] ?? "");
    const ref = validateRef(segs[2] ?? "");
    const path = cleanPath(segs.slice(3).join("/"));
    if (path === "") throw new ParseError("That raw GitHub link is missing a file path.");
    return { kind: "file", owner, repo, ref, path };
  }

  if (host !== "github.com" && host !== "www.github.com") {
    throw new ParseError("Only links from github.com or raw.githubusercontent.com are supported.");
  }
  if (segs.length < 2) throw new ParseError("Enter a GitHub repository or file link.");
  const { owner, repo } = validateRepo(segs[0] ?? "", segs[1] ?? "");
  if (segs.length === 2) return { kind: "dir", owner, repo, ref: null, path: "" };

  const mode = segs[2];
  if (mode === "blob" && segs.length >= 5) {
    const ref = validateRef(segs[3] ?? "");
    const path = cleanPath(segs.slice(4).join("/"));
    return { kind: "file", owner, repo, ref, path };
  }
  if (mode === "tree" && segs.length >= 4) {
    const ref = validateRef(segs[3] ?? "");
    const path = cleanPath(segs.slice(4).join("/"));
    return { kind: "dir", owner, repo, ref, path };
  }
  throw new ParseError("Paste a GitHub repo link, folder link, or link to a SKILL.md file.");
}

function encodeSegments(s: string): string {
  return s.split("/").map(encodeURIComponent).join("/");
}

function rawUrl(owner: string, repo: string, ref: string, path: string): string {
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeSegments(ref)}/${encodeSegments(path)}`;
}

function blobUrl(owner: string, repo: string, ref: string, path: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeSegments(ref)}/${encodeSegments(path)}`;
}

function fallbackName(path: string, repo: string): string {
  const parts = path.split("/").filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (/^skill\.md$/i.test(last) && parts.length >= 2) return slugOf(parts.at(-2) ?? repo);
  return slugOf(last.replace(/\.[^.]+$/, "") || repo);
}

async function fetchRawSkill(http: HttpLike, owner: string, repo: string, ref: string, path: string): Promise<GitHubSkillResult> {
  const res = await http.get(rawUrl(owner, repo, ref, path), { headers: { "User-Agent": "vb-harness" }, timeoutSec: TIMEOUT_SEC, maxBytes: MAX_BYTES });
  if (!isOk(res)) {
    throw new ParseError(res.status === 404 ? `Could not find ${path} in ${owner}/${repo}.` : `GitHub returned ${res.status} for ${owner}/${repo}.`);
  }
  if (Buffer.byteLength(res.body, "utf8") > MAX_BYTES) throw new ParseError("That file is too large for a skill (over 64 KB).");
  if (res.body.trim() === "") throw new ParseError("That file is empty.");
  const parsed = parseSkillMarkdown(res.body);
  return {
    kind: "skill",
    skill: {
      name: parsed.name || fallbackName(path, repo),
      description: parsed.description,
      body: parsed.body,
      sourceUrl: blobUrl(owner, repo, ref, path),
    },
  };
}

interface ContentEntry { name: string; path: string; type: string }

async function listDir(http: HttpLike, owner: string, repo: string, path: string, ref: string | null): Promise<ContentEntry[] | null> {
  const encodedPath = path === "" ? "" : `/${path.split("/").map(encodeURIComponent).join("/")}`;
  const query = ref === null ? "" : `?ref=${encodeURIComponent(ref)}`;
  const res = await http.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${encodedPath}${query}`, { headers: HEADERS, timeoutSec: TIMEOUT_SEC });
  if (res.status === 404) return null;
  if (!isOk(res)) {
    if (res.status === 403) throw new ParseError("GitHub rate limit reached. Paste a direct link to the SKILL.md file instead.");
    throw new ParseError(`GitHub returned ${res.status} for ${owner}/${repo}.`);
  }
  if (!Array.isArray(res.json)) return null;
  return res.json.flatMap((item): ContentEntry[] =>
    isObject(item) && typeof item["name"] === "string" && typeof item["path"] === "string" && typeof item["type"] === "string"
      ? [{ name: item["name"], path: item["path"], type: item["type"] }]
      : []);
}

async function defaultBranch(http: HttpLike, owner: string, repo: string): Promise<string> {
  const res = await http.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers: HEADERS, timeoutSec: TIMEOUT_SEC });
  if (isOk(res) && isObject(res.json) && typeof res.json["default_branch"] === "string" && REF.test(res.json["default_branch"])) {
    return res.json["default_branch"];
  }
  return "main";
}

/** Fetch one skill or list skills in a GitHub repository/folder for the user to review before saving. */
export async function fetchGitHubSkills(raw: string, http: HttpLike): Promise<GitHubSkillResult> {
  const source = parseGitHubSkillSource(raw);
  try {
    if (source.kind === "file") {
      return await fetchRawSkill(http, source.owner, source.repo, source.ref, source.path);
    }
    const { owner, repo, path } = source;
    const ref = source.ref ?? await defaultBranch(http, owner, repo);

    // If the path itself ends with .md, fetch it directly.
    if (/\.md$/i.test(path)) return await fetchRawSkill(http, owner, repo, ref, path);

    const entries = await listDir(http, owner, repo, path, ref);
    if (entries === null) throw new ParseError(`Could not find ${path || `${owner}/${repo}`} on GitHub.`);

    // Direct SKILL.md inside the pointed folder.
    const direct = entries.find((e) => e.type === "file" && /^skill\.md$/i.test(e.name));
    if (direct !== undefined) return await fetchRawSkill(http, owner, repo, ref, direct.path);

    // Collect candidate skill subdirectories (either inside the pointed folder or common skill roots).
    const items: GitHubSkillItem[] = [];
    const seen = new Set<string>();
    const addSubdirs = (list: readonly ContentEntry[]) => {
      for (const e of list) {
        if (e.type !== "dir" || seen.has(e.path) || items.length >= MAX_LIST) continue;
        seen.add(e.path);
        const skillPath = `${e.path}/SKILL.md`;
        items.push({ name: slugOf(e.name) || e.name, path: skillPath, url: blobUrl(owner, repo, ref, skillPath) });
      }
    };

    if (path === "") {
      for (const dir of SKILL_DIRS) {
        const sub = await listDir(http, owner, repo, dir, ref);
        if (sub !== null) addSubdirs(sub);
      }
    }
    if (items.length === 0) addSubdirs(entries.filter((e) => !e.name.startsWith(".")));

    if (items.length === 0) {
      throw new ParseError(`No SKILL.md files found in ${owner}/${repo}${path ? `/${path}` : ""}. Paste a direct link to a .md file.`);
    }
    return { kind: "list", repo: `${owner}/${repo}`, items };
  } catch (error) {
    if (error instanceof ParseError) throw error;
    if (error instanceof AnswerTooLargeError) throw new ParseError("That file is too large for a skill (over 64 KB).");
    if (error instanceof ModelUnavailableError) throw new ParseError("Could not reach GitHub. Check your connection and try again.");
    throw error;
  }
}
