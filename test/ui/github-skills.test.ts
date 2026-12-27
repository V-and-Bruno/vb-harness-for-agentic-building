// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { ParseError } from "../../src/errors.ts";
import type { HttpLike, HttpResponse } from "../../src/model/http.ts";
import { fetchGitHubSkills, parseGitHubSkillSource } from "../../src/ui/github-skills.ts";
import { Workbench, sanitizeDesignCanvasPatch } from "../../src/ui/workbench.ts";

function fakeHttp(routes: Record<string, { status?: number; body?: string; json?: unknown }>): HttpLike {
  return {
    async get(url: string): Promise<HttpResponse> {
      const hit = routes[url];
      if (!hit) return { status: 404, body: "Not found", json: null, retryAfter: null };
      const body = hit.body ?? (hit.json !== undefined ? JSON.stringify(hit.json) : "");
      return { status: hit.status ?? 200, body, json: hit.json ?? null, retryAfter: null };
    },
    async post(): Promise<HttpResponse> {
      return { status: 405, body: "", json: null, retryAfter: null };
    },
  };
}

test("parseGitHubSkillSource accepts GitHub URLs and owner/repo shorthand", () => {
  assert.deepEqual(parseGitHubSkillSource("octo/skills"), { kind: "dir", owner: "octo", repo: "skills", ref: null, path: "" });
  assert.deepEqual(parseGitHubSkillSource("https://github.com/octo/skills/blob/main/skills/review/SKILL.md"), {
    kind: "file", owner: "octo", repo: "skills", ref: "main", path: "skills/review/SKILL.md",
  });
  assert.deepEqual(parseGitHubSkillSource("https://github.com/octo/skills/tree/main/skills/review"), {
    kind: "dir", owner: "octo", repo: "skills", ref: "main", path: "skills/review",
  });
  assert.deepEqual(parseGitHubSkillSource("https://raw.githubusercontent.com/octo/skills/main/SKILL.md"), {
    kind: "file", owner: "octo", repo: "skills", ref: "main", path: "SKILL.md",
  });
});

test("parseGitHubSkillSource rejects non-GitHub hosts and path traversal", () => {
  assert.throws(() => parseGitHubSkillSource("https://example.com/octo/skills/blob/main/SKILL.md"), ParseError);
  assert.throws(() => parseGitHubSkillSource("http://127.0.0.1:8080/octo/skills"), ParseError);
  assert.throws(() => parseGitHubSkillSource("https://github.com/octo/skills/blob/main/../../etc/passwd"), ParseError);
  assert.throws(() => parseGitHubSkillSource(""), ParseError);
});

test("fetchGitHubSkills downloads a single SKILL.md and parses frontmatter", async () => {
  const http = fakeHttp({
    "https://raw.githubusercontent.com/octo/skills/main/skills/review/SKILL.md": {
      body: "---\nname: review\ndescription: Check code before shipping\n---\n\nLook for bugs and edge cases.\n",
    },
  });
  const res = await fetchGitHubSkills("https://github.com/octo/skills/blob/main/skills/review/SKILL.md", http);
  assert.equal(res.kind, "skill");
  assert.equal(res.skill.name, "review");
  assert.equal(res.skill.description, "Check code before shipping");
  assert.equal(res.skill.body, "Look for bugs and edge cases.");
  assert.equal(res.skill.sourceUrl, "https://github.com/octo/skills/blob/main/skills/review/SKILL.md");
});

test("fetchGitHubSkills lists skills under skills/ for a repo link", async () => {
  const http = fakeHttp({
    "https://api.github.com/repos/octo/pack": { json: { default_branch: "main" } },
    "https://api.github.com/repos/octo/pack/contents?ref=main": { json: [{ name: "skills", path: "skills", type: "dir" }] },
    "https://api.github.com/repos/octo/pack/contents/skills?ref=main": {
      json: [
        { name: "review", path: "skills/review", type: "dir" },
        { name: "triage", path: "skills/triage", type: "dir" },
      ],
    },
  });
  const res = await fetchGitHubSkills("octo/pack", http);
  assert.equal(res.kind, "list");
  assert.equal(res.repo, "octo/pack");
  assert.deepEqual(res.items.map((i) => i.name), ["review", "triage"]);
});

test("fetchGitHubSkills rejects oversized or empty files", async () => {
  const http = fakeHttp({
    "https://raw.githubusercontent.com/octo/big/main/SKILL.md": { body: "x".repeat(70_000) },
    "https://raw.githubusercontent.com/octo/empty/main/SKILL.md": { body: "   \n" },
  });
  await assert.rejects(() => fetchGitHubSkills("https://github.com/octo/big/blob/main/SKILL.md", http), /too large/);
  await assert.rejects(() => fetchGitHubSkills("https://github.com/octo/empty/blob/main/SKILL.md", http), /empty/);
});

test("Workbench update_design validates variations and gradient schemes and emits design event", async () => {
  const emitted: [string, unknown][] = [];
  const bench = new Workbench({
    reading: null,
    mcp: [],
    helpers: [],
    skills: { store: null, on: [] },
    designCanvas: true,
    events: { closed: false, event: (name, data) => { emitted.push([name, data]); } },
  });
  assert.ok(bench.definitions.some((d) => d.function.name === "update_design"));

  const [reply] = await bench.run([{
    name: "update_design",
    arguments: {
      note: "Three bakery directions",
      variations: [
        { label: "Warm Oven", bg: "#fcf9f4", accent: "#d9483b", accent2: "#f08a4b", heading: "Fresh every morning" },
        { label: "Night Espresso", bg: "#12141a", text: "#f2f4f8", accent: "#d98a1c" },
      ],
      schemes: [
        { name: "Sunset", colors: ["#d9483b", "#f08a4b"] },
        { name: "Ocean", accent: "#2563eb", accent2: "#38b2ac" },
      ],
    },
  }]);
  assert.match(reply ?? "", /Updated the live Design canvas/);
  const designEv = emitted.find(([name]) => name === "design");
  assert.ok(designEv);
  const patch = designEv[1] as Record<string, unknown>;
  assert.equal((patch["variations"] as unknown[]).length, 2);
  assert.equal((patch["schemes"] as unknown[]).length, 2);
  assert.equal(sanitizeDesignCanvasPatch({ accent: "javascript:alert(1)", font: "bad;url(x)" }), null);
});
