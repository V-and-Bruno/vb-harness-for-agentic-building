// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { parseConfig } from "../src/config.ts";
import type { Env } from "../src/exec.ts";
import { join } from "../src/fsx.ts";
import { McpClient, mcpDefinition, mcpForAssistant } from "../src/mcp.ts";
import type { Json } from "../src/parse.ts";
import { type HttpLike, type HttpResponse } from "../src/model/http.ts";
import { Skills, parseSkillMarkdown, skillStates, slugOf } from "../src/skills.ts";
import { RequestFilter } from "../src/ui/requests.ts";
import { rawConfig } from "./support/ui.ts";
import { parallelTest as test, withDir, writeFiles } from "./support/helpers.ts";

const configOf = (top: Json) => parseConfig(rawConfig("http://127.0.0.1:9/v1", {}, top));

test("the new settings have defaults and refuse what makes no sense", () => {
  const plain = configOf({});
  assert.deepEqual([plain.chat, plain.helpers, plain.skills, plain.mcp.size, plain.rewards], [{ autoCompact: true, compactAt: 80, suggest: false }, [], [], 0, { on: true, goal: 3, sound: false, rest: [] }]);
  const servers = configOf({ mcp: { tickets: { url: "https://example.com/mcp", keyEnv: "TICKETS_KEY" }, local: { argv: ["npx", "x"], tools: "all", on: false } } }).mcp;
  assert.deepEqual([servers.get("tickets")?.tools, servers.get("tickets")?.on, servers.get("local")?.on], ["read", true, false]);
  const bad: Json[] = [{ chat: { compactAt: 5 } }, { helpers: ["nobody"] }, { rewards: { goal: 0 } }, { rewards: { rest: [7] } }, { rewards: { rest: [1, 1] } }, { rewards: { rest: [0, 1, 2, 3] } }, { mcp: { Bad_Name: { url: "https://example.com" } } }, { mcp: { a: {} } }, { mcp: { a: { url: "https://x.test", argv: ["x"] } } },
    { mcp: { a: { url: "file:///etc/passwd" } } }, { mcp: { a: { url: "https://x.test", keyEnv: "not a name" } } }];
  for (const top of bad) assert.throws(() => configOf(top), Error, JSON.stringify(top));
});

/** A tool server that answers as JSON or as server-sent events. */
function toolServer(seen: { url: string; body: any; headers: Record<string, string> }[], events = false): HttpLike {
  const answer = (id: unknown, result: unknown): HttpResponse => {
    const json = { jsonrpc: "2.0", id, result };
    return events ? { status: 200, body: `event: message\ndata: {"jsonrpc":"2.0","method":"note"}\n\ndata: ${JSON.stringify(json)}\n\n`, json: null, retryAfter: null, session: "s1" } : { status: 200, body: JSON.stringify(json), json, retryAfter: null, session: "s1" };
  };
  return { get: () => Promise.reject(new Error("no get")), post: async (url, body: any, o) => {
    seen.push({ url, body, headers: o?.headers ?? {} });
    if (body.method === "tools/list") return answer(body.id, { tools: [{ name: "find", description: "Find", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { q: { type: "string" } } } }, { name: "remove", description: "Remove" }, { name: "bad name!" }] });
    if (body.method === "tools/call") return answer(body.id, { content: [{ type: "text", text: `found ${body.params.arguments.q}` }, { type: "image" }], isError: body.params.name === "remove" });
    return body.id === undefined ? { status: 202, body: "", json: null, retryAfter: null } : answer(body.id, {});
  } };
}

test("a tool server is asked with its key and session, and only for tools that read", async () => {
  for (const events of [false, true]) {
    const seen: any[] = [];
    const [server] = [...configOf({ mcp: { tickets: { url: "https://example.com/mcp", keyEnv: "TICKETS_KEY" } } }).mcp.values()];
    const client = new McpClient(server!, toolServer(seen, events), { TICKETS_KEY: "k" });
    const tools = await client.tools();
    assert.deepEqual(tools.map((t) => t.name), ["find"]);
    assert.equal(mcpDefinition("tickets", tools[0]!).function.name, "mcp__tickets__find");
    assert.deepEqual(await client.call("find", { q: "x" }), { ok: true, text: "found x\n[image, not shown]" });
    assert.ok(seen.every((s) => s.headers["Authorization"] === "Bearer k"));
    assert.equal(seen.at(-1).headers["Mcp-Session-Id"], "s1");
    const all = new McpClient({ ...server!, tools: "all" }, toolServer([], events), {});
    assert.deepEqual((await all.tools()).map((t) => t.name), ["find", "remove"]);
  }
});

test("an assistant gets a server's key by its variable's name, never the key", () => {
  const { mcp } = configOf({ mcp: { tickets: { url: "https://example.com/mcp", keyEnv: "TICKETS_KEY" }, local: { argv: ["npx", "x"], tools: "all" } } });
  assert.deepEqual(mcpForAssistant([...mcp.values()]), { tickets: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TICKETS_KEY}" } }, local: { command: "npx", args: ["x"] } });
});

test("skills are found in the harness's folder and the user's, and never outside them", () => withDir((dir) => {
  writeFiles(dir, { "home/skills/review/SKILL.md": "---\nname: review\ndescription: >\n  How we\n  review\n---\nLook twice.\n", "home/skills/notes.txt": "x", "user/.agents/skills/review/SKILL.md": "other", "user/.agents/skills/ship/SKILL.md": "Ship it.", "secret/SKILL.md": "no" });
  const skills = new Skills(join(dir, "home"), { HOME: join(dir, "user"), USERPROFILE: join(dir, "user") } as Env);
  assert.deepEqual(skills.list().map((s) => [s.name, s.description, s.from]), [["review", "How we review", "skills"], ["ship", "", "~/.agents/skills"]]);
  assert.deepEqual([skills.read("review"), skills.read("ship"), skills.read("../../secret"), skills.read("none")], ["Look twice.", "Ship it.", null, null]);
  assert.deepEqual(skillStates(skills, ["ship"]).map((s) => [s.name, s.on, s.editable]), [["review", false, true], ["ship", true, false]]);
  fs.rmSync(join(dir, "home/skills"), { recursive: true });
  assert.equal(skills.list().length, 2);

  // Saving, reading detail, and removing skills stays strictly inside home/skills
  assert.equal(slugOf(" /Friendly Email! "), "friendly-email");
  assert.deepEqual(parseSkillMarkdown("---\nname: polish\ndescription: \"Tighten copy\"\n---\nKeep sentences short."), { name: "polish", description: "Tighten copy", body: "Keep sentences short." });
  const saved = skills.save("Friendly Email!", "Check tone & \"clarity\"", "Keep sentences short.");
  assert.equal(saved.name, "friendly-email");
  assert.deepEqual(skills.detail("friendly-email"), { name: "friendly-email", description: 'Check tone & "clarity"', body: "Keep sentences short.", from: "skills", editable: true });
  assert.throws(() => skills.save("   ", "desc", "body"), /short name/i);
  assert.throws(() => skills.save("ok", "desc", "   "), /what you want/i);
  assert.throws(() => skills.remove("../secret"), /Invalid skill name/);
  assert.equal(skills.remove("ship"), false, "external skills in ~/.agents/skills are never removed");
  assert.equal(skills.remove("friendly-email"), true);
  assert.equal(skills.detail("friendly-email"), null);
}));

test("requests are taken out of streamed text, however it is cut", () => {
  const text = 'Hi <b>. <ask model="other">2 < 3?</ask> and <skill>review</skill> done';
  for (let size = 1; size <= text.length; size += 1) {
    const filter = new RequestFilter();
    let shown = "";
    for (let i = 0; i < text.length; i += size) shown += filter.feed(text.slice(i, i + size));
    assert.equal(shown + filter.flush(), "Hi <b>.  and  done", `size ${size}`);
    assert.deepEqual(filter.found, [{ kind: "ask", name: "other", text: "2 < 3?" }, { kind: "skill", name: "review" }]);
  }
  const code = new RequestFilter();
  const sample = "```\n<skill>review</skill>\n```\n<ask model=\"x\">never closed";
  assert.equal(code.feed(sample) + code.flush(), sample);
  assert.deepEqual(code.found, []);
});
