// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { parseAgentSettings } from "../../src/agent/settings.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { Git } from "../../src/repo/git.ts";
import { ChatTools, MAX_LOOKUPS } from "../../src/ui/chat-tools.ts";
import { isChatStream, type ChatBody, type FakeLlm, type Reply, ok, withLlm } from "../support/fake-llm.ts";
import { git, makeRepo, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { type Ui, eventsIn, streamed, withUi } from "../support/ui.ts";

const FILES = { "README.md": "# Shop\n", "src/price.rb": "def price = 41\n", ".env": "SECRET=tracked\n", "keys/server.pem": "PRIVATE tracked\n", "package-lock.json": "{}\n" };
const NAMES = ["find_symbol", "list_dir", "read_design", "read_file", "search"];

interface Shop { tmp: string; repo: string; env: Env; open(room?: number): Promise<ChatTools> }
const withShop = (body: (s: Shop) => Promise<void>) => () => withDir(async (tmp) => {
  const { repo, env } = await makeRepo(tmp, FILES);
  writeFiles(repo, { "private.txt": "untracked private\n", "src/draft.rb": "untracked draft\n" });
  const open = (room = 50_000) => ChatTools.open({ root: repo, stack: null, settings: parseAgentSettings(), git: new Git({ env }), room });
  await body({ tmp, repo, env, open });
});
/** The result without its fence. */
const inside = (text: string): string => text.split("\n").slice(1, -1).join("\n");

test("Chat only gets tools that read", withShop(async ({ repo, open }) => {
  const tools = await open();
  assert.deepEqual(tools.definitions.map((d) => d.function.name).sort(), NAMES);
  for (const name of ["write_file", "edit_file", "delete_file", "run_gate", "run_command", "finish", "system"]) {
    assert.match(await tools.call(name, { path: "x.rb", content: "x", name: "check" }), /error: there is no tool/, name);
  }
  assert.equal(fs.existsSync(join(repo, "x.rb")), false);
}));

test("it reads, lists and searches tracked files, inside the fence", withShop(async ({ open }) => {
  const tools = await open();
  const out = await tools.call("read_file", '{"path":"src/price.rb"}');
  assert.match(out, /^<untrusted-data id="[0-9a-f]+">\n/);
  assert.ok(inside(out).includes("def price = 41"));
  assert.equal(tools.steps.at(-1)?.target, "src/price.rb");
  assert.ok((await tools.call("search", { text: "price" })).includes("src/price.rb:1"));
  assert.ok((await tools.call("find_symbol", { name: "price" })).includes("src/price.rb"));
  const listed = inside(await tools.call("list_dir", { path: "." })).split("\n");
  assert.deepEqual(["README.md", "keys/", "package-lock.json", "src/"].filter((f) => !listed.includes(f)), []);
  const design = inside(await tools.call("read_design", {}));
  assert.ok(JSON.parse(design)["kind"], "read_design returns fenced JSON design state");
  assert.equal(tools.steps.at(-1)?.tool, "read_design");
}));

test("untracked files and secrets are not there", withShop(async ({ open }) => {
  for (const path of ["private.txt", "src/draft.rb", ".env", "keys/server.pem", ".git/config", "../home.json", "/etc/hosts", "src/../private.txt"]) {
    const out = await (await open()).call("read_file", { path });
    assert.match(out, /error:/, path);
    assert.doesNotMatch(inside(out), /untracked|tracked\b|SECRET|PRIVATE|localhost/, path);
  }
  const tools = await open();
  for (const text of ["untracked", "SECRET"]) assert.ok((await tools.call("search", { text })).includes("no match"), text);
  assert.doesNotMatch(await tools.call("search", { text: "PRIVATE", path: "keys/server.pem" }), /PRIVATE tracked/);
  assert.doesNotMatch(await tools.call("search", { text: "untracked", path: "private.txt" }), /untracked private/);
  assert.ok(!(await tools.call("list_dir", { path: "src" })).includes("draft.rb"));
}));

if (process.platform !== "win32") {
  test("a tracked link cannot show an untracked or secret file", withShop(async ({ repo, env, open }) => {
    const links = { to_private: "private.txt", to_env: ".env", to_outside: "/etc/hostname", to_readme: "README.md" };
    for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, join(repo, link));
    await git(repo, env, "add", ...Object.keys(links));
    const tools = await open();
    for (const path of ["to_private", "to_env", "to_outside"]) assert.match(await tools.call("read_file", { path }), /error:/, path);
    assert.ok((await tools.call("read_file", { path: "to_readme" })).includes("# Shop"));
    assert.ok((await tools.call("search", { text: "untracked" })).includes("no match"));
  }));
}

test("lookups and their size are limited, and bad calls are answered", withShop(async ({ open }) => {
  const tools = await open();
  for (let i = 0; i < MAX_LOOKUPS; i += 1) await tools.call("list_dir", { path: "." });
  assert.equal(tools.more, false);
  assert.match(await tools.call("read_file", { path: "README.md" }), /no more reading/);
  assert.match(await (await open(60)).call("list_dir", { path: "." }), /does not fit/);
  const fresh = await open();
  for (const bad of ["{not json", "[1]"]) assert.match(await fresh.call("read_file", bad), /one JSON object/);
  assert.match(await fresh.call("read_file", null), /error:/);
}));

// --- in the app ---

const RECORD = { id: "1", type: "function", function: { name: "record_value", arguments: '{"value":42}' } };

/** The app with the shop linked and a model that calls tools, or not. */
const withChat = (o: { native?: boolean; reply: (body: ChatBody, n: number) => Reply }, body: (ui: Ui & { llm: FakeLlm; chat: string; streams: () => ChatBody[] }) => Promise<void>) =>
  withShop(async ({ tmp, repo, env }) => {
    let n = -1;
    const chat = (b: ChatBody): Reply => (isChatStream(b) ? o.reply(b, (n += 1)) : b["tools"] && o.native !== false ? ok(null, { finish: "tool_calls", tool_calls: [RECORD] }) : ok("OK"));
    const { FIGMA_TOKEN: _, ...parent } = process.env as Env;
    await withLlm({ chat }, (llm) => withUi(tmp, { env: { ...parent, ...env }, config: {
      profiles: { default: { baseUrl: llm.baseUrl, model: "test-model" } }, gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"], projects: [{ name: "shop", path: repo }] } },
    async (ui) => body({ ...ui, llm, chat: (await ui.post("/api/chats")).json.id, streams: () => llm.chats.filter(isChatStream) })));
  });

test("a reply looks things up and answers", withChat({ reply: (_, n) => {
  const call = (more: object) => ({ tool_calls: [{ index: 0, ...more }] });
  return n > 0 ? streamed([{ content: "The price is 41." }]) : streamed([{ content: "Let me look." }, call({ id: "c9", function: { name: "read_file", arguments: "" } }),
    call({ function: { arguments: '{"path":"src/' } }), call({ function: { arguments: 'price.rb"}' } })], "tool_calls");
} }, async ({ get, post, chat, streams }) => {
  assert.deepEqual((await get("/api/abilities?profile=default&model=test-model")).json, { images: false, tools: true });
  const { stream } = (await post(`/api/chats/${chat}/send`, { text: "What is the price?", mode: "chat", reads: "shop" })).json;
  const events = eventsIn((await get(`/api/streams/${stream}`)).body);
  assert.deepEqual(events.find(([name]) => name === "read")?.[1], { tool: "read_file", target: "src/price.rb", ok: true });
  const [first, second] = streams() as [ChatBody, ChatBody];
  assert.equal(streams().length, 2);
  assert.deepEqual((first["tools"] as { function: { name: string } }[]).map((d) => d.function.name).sort(), [...NAMES, "diagram_manual", "read_session_designs", "update_design", "update_diagram"].sort());
  assert.match(String(first.messages[0]?.content), /picked the project shop/);
  const [call, result] = second.messages.slice(-2);
  assert.deepEqual(call?.tool_calls, [{ id: "c9", type: "function", function: { name: "read_file", arguments: '{"path":"src/price.rb"}' } }]);
  assert.deepEqual([result?.role, result?.tool_call_id], ["tool", "c9"]);
  assert.match(String(result?.content), /<untrusted-data id="[0-9a-f]+">.*def price = 41.*<\/untrusted-data/s);
  const { messages } = (await get(`/api/chats/${chat}`)).json;
  assert.deepEqual([messages.at(-1).content, messages.at(-1).read, messages.at(-1).buildable], ["Let me look.\n\nThe price is 41.", [{ tool: "read_file", target: "src/price.rb", ok: true }], false]);
  assert.ok(!JSON.stringify(messages).includes("def price"), "what was read is not kept in the chat");
}));

test("buildable tag is stripped from replies and saved as buildable: true", withChat({ reply: () => streamed([{ content: "Add a dark header bar to index.html.\n[buildable]" }]) }, async ({ get, post, chat }) => {
  const { stream } = (await post(`/api/chats/${chat}/send`, { text: "Plan a header", mode: "chat" })).json;
  const events = eventsIn((await get(`/api/streams/${stream}`)).body);
  assert.equal((events.find(([name]) => name === "done")?.[1] as { buildable?: boolean })?.buildable, true);
  const { messages } = (await get(`/api/chats/${chat}`)).json;
  assert.equal(messages.at(-1).content, "Add a dark header bar to index.html.");
  assert.equal(messages.at(-1).buildable, true);
}));

test("a model that never stops looking things up is stopped", withChat({ reply: (b) => b["tool_choice"] === "none" ? streamed([{ content: "Enough." }]) :
  streamed([{ tool_calls: [{ index: 0, id: "x", function: { name: "list_dir", arguments: '{"path":"."}' } }] }], "tool_calls") }, async ({ get, post, chat, streams }) => {
  const { stream } = (await post(`/api/chats/${chat}/send`, { text: "Look", mode: "chat", reads: "shop" })).json;
  await get(`/api/streams/${stream}`);
  assert.equal(streams().length, MAX_LOOKUPS + 1);
  assert.equal((await get(`/api/chats/${chat}`)).json.messages.at(-1).content.trim(), "Enough.");
}));

test("nothing is read unless a project is picked and the model calls tools", withChat({ native: false, reply: () => streamed([{ content: "Hi" }]) }, async ({ get, post, chat, streams }) => {
  const send = (data: object) => post(`/api/chats/${chat}/send`, { text: "Look", mode: "chat", ...data });
  const refused = await send({ reads: "shop" });
  assert.deepEqual([refused.status, refused.json.error], [400, "this model cannot look things up: it does not call tools"]);
  assert.equal((await send({ reads: "../secret" })).status, 404, "a project by name, never a path");
  await get(`/api/streams/${(await send({})).json.stream}`);
  assert.ok(!streams().some((b) => "tools" in b));
}));

test("a design link without a token is explained, and the model is told", withChat({ reply: () => streamed([{ content: "I cannot see it." }]) }, async ({ get, post, chat, streams }) => {
  const { stream } = (await post(`/api/chats/${chat}/send`, { text: "See https://www.figma.com/design/abc/X?node-id=1-2", mode: "chat" })).json;
  assert.match((await get(`/api/streams/${stream}`)).body, /event: notice\ndata: .*FIGMA_TOKEN is not set/);
  assert.match(String(streams().at(-1)?.messages.at(-1)?.content), /could not be read: .*FIGMA_TOKEN/);
}));
