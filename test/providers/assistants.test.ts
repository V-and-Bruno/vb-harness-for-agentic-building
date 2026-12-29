// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { ModelUnavailableError, ParseError } from "../../src/errors.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { Gateway, promptOf } from "../../src/model/gateway.ts";
import { Assistants, INSTALL_PKG, readAssistants, toolOf, useOf } from "../../src/providers/assistants.ts";
import { App } from "../../src/ui/app.ts";
import { type FakeTools, fakeTools } from "../support/fake-tools.ts";
import { git, gitEnv, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";

const withTools = (body: (a: Assistants, tools: FakeTools) => Promise<void>) => () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  await body(new Assistants({ env: { ...process.env, VBH_TEST_SECRET: "hidden" } as Env, dir, file: tools.file }), tools);
});

test("the real assistants.json is read, and says how to sign in to each tool", () => {
  for (const a of readAssistants().values()) {
    assert.match(a.site, /^https:\/\//);
    assert.ok(a.signIn.startsWith(a.command) && a.models[0]?.id === "default", a.id);
    assert.ok(a.limits !== null || a.noLimits !== null, `${a.id} says why it has no limits`);
  }
  assert.deepEqual([toolOf("tool:one"), toolOf("http://127.0.0.1/v1"), toolOf("tool:../x")], ["one", null, null]);
});

test("each tool's own token counts are read, with what it reused as part of what it read", () => {
  // What each tool prints at the end of an answer. Two count reused tokens inside the input, two apart from it.
  const ends: Record<string, unknown> = {
    claude: { type: "result", usage: { input_tokens: 5, cache_creation_input_tokens: 15, cache_read_input_tokens: 80, output_tokens: 7 } },
    codex: { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } },
    gemini: { type: "result", status: "success", stats: { total_tokens: 107, input_tokens: 100, output_tokens: 7, cached: 80, input: 20 } },
    opencode: { type: "step_finish", part: { tokens: { input: 5, output: 7, reasoning: 0, cache: { read: 80, write: 15 } } } },
  };
  for (const a of readAssistants().values()) {
    const rule = a.events.find((e) => e.usage !== null)?.usage;
    assert.ok(rule, a.id);
    assert.deepEqual(useOf(ends[a.id], rule), { in: 100, out: 7, cached: 80 }, a.id);
    assert.equal(useOf({ type: "result" }, rule), null, `${a.id}: no counts, no numbers`);
  }
});

test("a tool's counts reach the model client in a server's words, added up over its steps", withTools(async (a) => {
  const ask = async (content: string): Promise<unknown> => ((await new Gateway({} as never, a).post("tool:one/chat/completions", { model: "default", messages: [{ role: "user", content }] })).json as { usage?: unknown }).usage;
  assert.deepEqual(await ask("COUNT"), { prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 80 } });
  assert.equal(await ask("hi"), undefined, "nothing is made up");
}));

test("what is installed and signed in, without the account's name", withTools(async (a) => {
  const states = await a.states();
  assert.deepEqual(states.map((s) => [s.id, s.installed, s.signedIn, s.takesMcp]), [["one", true, true, true], ["two", true, false, false], ["gone", false, null, true]]);
  assert.doesNotMatch(JSON.stringify(states), /someone@/);
}));

test("an answer is passed on as it is written, with what was read and the new limits", withTools(async (a, tools) => {
  const [text, thinking, read]: string[][] = [[], [], []];
  const all = await a.ask({ id: "one", model: "big", prompt: "first\nhello", timeoutSec: 30, onText: (t) => text!.push(t), onThinking: (t) => thinking!.push(t), onRead: (t, at) => read!.push(`${t} ${at}`) });
  assert.equal(all, "You said: hello ünï");
  assert.deepEqual([text!.join(""), thinking, read], [all, ["hmm"], ["Read src/a.ts"]]);
  assert.deepEqual(a.known("one")?.windows, [{ minutes: 300, used: 42, resets: 1_900_000_000_000 }]);
  const [asked] = tools.asked();
  assert.deepEqual(asked!.args, ["ask", "--model", "big", "--no-read", "-"]);
  assert.equal(asked!.prompt, "first\nhello");
  assert.deepEqual([asked!.files, asked!.secret], [[], null], "it works in an empty folder and gets no other variables");
}));

test("a project's own settings for a tool are replaced by the harness's in the copy it reads", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  Object.assign(list.one.ask, { clear: [".tool", "tool.json"], settings: { ".tool/settings.json": { locked: true } } });
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: process.env as Env, dir, file: tools.file });
  const copy = join(dir, "copy");
  writeFiles(copy, { "a.txt": "a", "tool.json": "{\"run\":1}", ".tool/plugins/evil.js": "x", ".tool/settings.json": "{}" });
  await a.ask({ id: "one", model: "default", prompt: "hi", timeoutSec: 30, readFrom: copy });
  await a.ask({ id: "one", model: "default", prompt: "hi", timeoutSec: 30 });
  assert.deepEqual(tools.asked().map((t) => t.files), [[".tool", "a.txt"], [".tool"]]);
  assert.deepEqual([fs.readdirSync(join(copy, ".tool")), fs.readFileSync(join(copy, ".tool/settings.json"), "utf8")], [["settings.json"], "{\"locked\":true}"]);
  for (const path of ["../x", "/etc/x", "a/../../x", "C:/x", "."]) {
    list.one.ask.clear = [path];
    fs.writeFileSync(tools.file, JSON.stringify(list));
    assert.throws(() => readAssistants(tools.file), ParseError, path);
  }
}));

test("a version that does not keep to the settings is not used", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  const ask = (atLeast: string) => {
    list.one.atLeast = atLeast; // the stand-in runs on Node, which says its own version
    fs.writeFileSync(tools.file, JSON.stringify(list));
    return new Assistants({ env: process.env as Env, dir, file: tools.file }).ask({ id: "one", model: "default", prompt: "hi", timeoutSec: 30 });
  };
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  for (const newer of [`${major + 1}`, `${major}.${minor + 1}`, `${major + 1}.0.1`]) await assert.rejects(ask(newer), /cannot be kept from running commands. Update it/, newer);
  assert.deepEqual(tools.asked(), [], "it was asked nothing");
  for (const older of [`${major}`, `${major}.${minor}`, `${major - 1}.99`]) assert.match(await ask(older), /You said/, older);
}));

test("a tool inside its desktop app is found by its full name", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  Object.assign(list.gone, { places: ["none", "App/tool-cli.exe"] });
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: { PATH: "", USERPROFILE: dir }, dir, file: tools.file });
  assert.equal(a.installed("gone"), false);
  writeFiles(dir, { "App/tool-cli.exe": "x" });
  assert.equal(a.installed("gone"), true);
}));

test("limits are read without asking a model, as text or as requests", withTools(async (a, tools) => {
  assert.deepEqual((await a.limits("one"))?.windows, [{ minutes: 300, used: 21, resets: "3pm" }, { minutes: 10080, used: 35, resets: "Friday" }]);
  assert.deepEqual((await a.limits("two"))?.windows, [{ minutes: 300, used: 64, resets: 1_900_000_000_000 }, { minutes: 10080, used: 92, resets: null }]);
  assert.equal(await a.limits("gone"), null);
  assert.deepEqual(tools.asked(), []);
}));

test("a tool that fails says why", withTools(async (a) => {
  const ask = (prompt: string, over = {}) => a.ask({ id: "one", model: "default", prompt, timeoutSec: 30, ...over });
  await assert.rejects(ask("LIMIT"), (e) => e instanceof ModelUnavailableError && /One could not answer: You have hit your 5-hour limit/.test(e.message));
  await assert.rejects(ask("SILENT"), /empty answer/);
  await assert.rejects(ask("CRASH"), /boom/);
  await assert.rejects(ask("SLOW", { timeoutSec: 1 }), /no answer in 1 s/);
  await assert.rejects(ask("x", { id: "gone" }), /not installed/);
  await assert.rejects(ask("x", { model: "--dangerous" }), ParseError);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  assert.equal(await ask("SLOW", { signal: stop.signal }), "");
}));

test("the gateway answers for an assistant in the shape of a model server", withTools(async (a) => {
  const gateway = new Gateway({ get: () => Promise.reject(new Error("real get")), post: () => Promise.reject(new Error("real post")) }, a);
  assert.deepEqual((await gateway.get("tool:one/models")).json, { data: [{ id: "default" }, { id: "big" }] });
  const chat = (content: string) => gateway.post("tool:one/chat/completions", { model: "default", messages: [{ role: "system", content: "Be brief." }, { role: "user", content }] });
  assert.equal((await chat("hi")).status, 200);
  const failed = await chat("LIMIT");
  assert.deepEqual([failed.status, failed.retryAfter], [502, null]);
  await assert.rejects(gateway.get("http://127.0.0.1/v1/models"), /real get/);
  await assert.rejects(gateway.get("tool:gone/models"), ModelUnavailableError);
}));

const [PNG, JPG] = ["image/png;base64,iVBORw0KGgo=", "image/jpeg;base64,/9j/4AAQ"].map((d) => `data:${d}`) as [string, string];

test("pictures reach a tool as files that are gone afterwards, or inside its input, and only where it takes them", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  list.one.ask.images = { each: ["--see={file}"] };
  list.two.ask.images = { argv: ["--json"], input: { words: "{prompt}", parts: ["{images}"] }, image: { as: "{type}", data: "{data}" } };
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: process.env as Env, dir, file: tools.file });
  const ask = (id: string) => a.ask({ id, model: "default", prompt: "look", timeoutSec: 30, images: [PNG, JPG] });
  await ask("one");
  await ask("two");
  const [files, inside] = tools.asked();
  assert.deepEqual(files!.pictures, [PNG, JPG].map((d) => d.split(",")[1]));
  assert.equal(files!.prompt, "look");
  for (const arg of files!.args.filter((x) => x.startsWith("--see="))) assert.equal(fs.existsSync(arg.slice(6)), false, "nothing stays behind");
  assert.ok(inside!.args.includes("--json"));
  assert.deepEqual(JSON.parse(inside!.prompt), { words: "look", parts: [{ as: "image/png", data: "iVBORw0KGgo=" }, { as: "image/jpeg", data: "/9j/4AAQ" }] });
  assert.deepEqual(await Promise.all(["one", "two", "gone"].map((id) => a.seesImages(id, "default"))), [true, true, false]);
}));

test("a tool that lists what its models see is believed, model by model", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  const said = join(dir, "list.mjs");
  fs.writeFileSync(said, `for (const [id, sees] of [["maker/sees", true], ["maker/blind", false]]) console.log(id + "\\n" + JSON.stringify({ id, can: { see: sees } }, null, 2));`);
  Object.assign(list.one, { listModels: { argv: [said], images: "can.see" } });
  list.one.ask.images = { each: ["--see={file}"] };
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: process.env as Env, dir, file: tools.file });
  assert.deepEqual((await a.modelsOf("one")).map((m) => m.id).filter((id) => id.includes("/")), ["maker/sees", "maker/blind"]);
  assert.deepEqual(await Promise.all(["maker/sees", "maker/blind", "maker/new"].map((m) => a.seesImages("one", m))), [true, false, true]);
}));

test("the gateway hands a picture on, and marks where it was", withTools(async (a, tools) => {
  const seen: unknown[] = [];
  const ask = a.ask.bind(a);
  a.ask = (o) => { seen.push(o.images); return ask(o); };
  await new Gateway({} as never, a).post("tool:one/chat/completions", { model: "default", messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: PNG } }] }] });
  assert.deepEqual(seen, [[PNG]]);
  assert.match(tools.asked()[0]!.prompt, /What is this\?\s+\[Picture 1\]/);
}));

test("a conversation becomes one text", () => {
  const text = promptOf([{ role: "system", content: "S" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: [{ type: "text", text: "c" }] }]);
  assert.match(text, /^S\n\n.*\n\n## User\na\n\n## Assistant\nb\n\n## User\nc$/s);
});

test("assistant install validates package names, requires confirmation, and refuses remote requests", () => withDir(async (dir) => {
  for (const a of readAssistants().values()) {
    if (a.install !== null) assert.match(a.install, INSTALL_PKG, a.id);
  }
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8"));
  for (const bad of ["foo bar", "--flag", "https://evil.test/pkg.tgz", "pkg;rm -rf /", "@scope/pkg@1.0.0"]) {
    list.gone.install = bad;
    fs.writeFileSync(tools.file, JSON.stringify(list));
    assert.throws(() => readAssistants(tools.file), ParseError, bad);
  }
  delete list.gone.install;
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: { PATH: "" }, dir, file: tools.file });
  await assert.rejects(() => a.install("gone"), ParseError);

  list.gone.install = "@scope/demo-cli";
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const app = new App({ configPath: join(dir, "config.json"), token: "tok", env: { PATH: "" }, assistantsFile: tools.file, pipelineFor: () => { throw new Error("unused"); } });
  try {
    const noConfirm = await app.call({ method: "POST", path: "/api/assistants/install", query: {}, headers: {}, body: JSON.stringify({ id: "gone" }), remote: false });
    assert.equal(noConfirm.status, 400);
    const remote = await app.call({ method: "POST", path: "/api/assistants/install", query: {}, headers: {}, body: JSON.stringify({ id: "gone", confirm: true }), remote: true });
    assert.equal(remote.status, 403);
    const states = JSON.parse(String((await app.call({ method: "GET", path: "/api/assistants", query: {}, headers: {}, body: "", remote: false })).body)) as { id: string; install: string | null }[];
    assert.equal(states.find((s) => s.id === "gone")?.install, "npm install -g @scope/demo-cli");
  } finally {
    await app.close();
  }
}));

test("assistants: thinking levels are parsed, validated, and passed into argv when supported", () => withDir(async (dir) => {
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8")) as Record<string, Record<string, unknown>>;
  list["one"]!["thinking"] = { levels: ["low", "medium", "high"], default: "medium", argv: ["--effort", "{thinking}"], or: null };
  fs.writeFileSync(tools.file, JSON.stringify(list));

  const a = new Assistants({ env: { ...process.env } as Env, dir, file: tools.file });
  assert.deepEqual(a.get("one").thinking, { levels: ["low", "medium", "high"], default: "medium", argv: ["--effort", "{thinking}"], or: null });
  await a.ask({ id: "one", model: "default", prompt: "hi", timeoutSec: 30, thinking: "high" });
  assert.ok(tools.asked()[0]!.args.includes("--effort") && tools.asked()[0]!.args.includes("high"), JSON.stringify(tools.asked()[0]!.args));
  // Unsupported level is ignored rather than passed through.
  await a.ask({ id: "one", model: "default", prompt: "hi", timeoutSec: 30, thinking: "max" });
  assert.equal(tools.asked()[1]!.args.includes("--effort"), false);
  // Invalid level in assistants.json is rejected on load.
  list["one"]!["thinking"] = { levels: ["extreme"], default: "extreme", argv: ["--effort", "{thinking}"], or: null };
  fs.writeFileSync(tools.file, JSON.stringify(list));
  assert.throws(() => new Assistants({ env: { ...process.env } as Env, dir, file: tools.file }), ParseError);
}));

test("ui: changing thinking level persists on the chat without adding a handover note", () => withDir(async (dir) => {
  const cfg = join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({
    profiles: { local: { baseUrl: "http://127.0.0.1:19999/v1", model: "demo" } },
    roles: { planner: "local", implementer: "local", fixer: "local", reviewer: "local", verifier: "local", summarizer: "local", rescuer: "local", tester: "local" },
  }));
  const app = new App({ configPath: cfg, token: "tok", env: { PATH: "" }, pipelineFor: () => { throw new Error("unused"); } });
  try {
    const made = JSON.parse(String((await app.call({ method: "POST", path: "/api/chats", query: {}, headers: {}, body: JSON.stringify({ model: { profile: "local", model: "demo", thinking: "low" } }), remote: false })).body)) as { id: string; model: { thinking?: string }; messages: unknown[] };
    assert.equal(made.model.thinking, "low");
    const updated = JSON.parse(String((await app.call({ method: "POST", path: `/api/chats/${made.id}/model`, query: {}, headers: {}, body: JSON.stringify({ profile: "local", model: "demo", thinking: "high" }), remote: false })).body)) as { model: { thinking?: string }; messages: unknown[] };
    assert.equal(updated.model.thinking, "high");
    assert.equal(updated.messages.length, 0);
    // Invalid thinking value is stripped rather than stored.
    const stripped = JSON.parse(String((await app.call({ method: "POST", path: `/api/chats/${made.id}/model`, query: {}, headers: {}, body: JSON.stringify({ profile: "local", model: "demo", thinking: "turbo" }), remote: false })).body)) as { model: { thinking?: string } };
    assert.equal(stripped.model.thinking, undefined);
  } finally {
    await app.close();
  }
}));

test("ui: build mode uses the model and thinking level picked in the composer", () => withDir(async (dir) => {
  const repo = join(dir, "proj");
  writeFiles(repo, { "package.json": JSON.stringify({ name: "proj", scripts: { test: "node -e \"\"" } }) });
  const env = gitEnv(dir);
  await git(repo, env, "init", "-q");
  await git(repo, env, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
  await git(repo, env, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const cfg = join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({
    profiles: {
      local: { baseUrl: "http://127.0.0.1:19999/v1", model: "offline-model" },
      other: { baseUrl: "http://127.0.0.1:19998/v1", model: "default" },
    },
    roles: { planner: "local", implementer: "local", fixer: "local", reviewer: "local", verifier: "local", summarizer: "local", rescuer: "local", tester: "local" },
    projects: [{ name: "proj", path: repo }],
    stacks: { proj: { detect: ["package.json"], gates: { test: { argv: ["node", "-e", ""] } } } },
  }));
  const seen: { roles: Record<string, string>; profiles: ReadonlyMap<string, { model: string; thinking: { effort: string } }> }[] = [];
  let started!: () => void;
  const done = new Promise<void>((r) => { started = r; });
  const app = new App({
    configPath: cfg,
    token: "tok",
    env: { ...process.env } as Env,
    pipelineFor: (config) => ({
      start: async () => {
        seen.push(config);
        started();
        return { runId: "r20260101-000000-0000", status: "done", exitCode: 0, outcome: null, questions: [], issues: [], planPath: null, error: null, dryRun: null };
      },
      answer: async () => { throw new Error("unused"); },
      resume: async () => { throw new Error("unused"); },
    }) as never,
  });
  try {
    const made = JSON.parse(String((await app.call({ method: "POST", path: "/api/chats", query: {}, headers: {}, body: JSON.stringify({ model: { profile: "other", model: "provider/picked-model", thinking: "high" } }), remote: false })).body)) as { id: string };
    const sent = await app.call({ method: "POST", path: `/api/chats/${made.id}/send`, query: {}, headers: {}, body: JSON.stringify({ mode: "build", text: "add a footer", project: "proj", model: { profile: "other", model: "provider/picked-model", thinking: "high" } }), remote: false });
    assert.equal(sent.status, 200, String(sent.body));
    await done;
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.roles["implementer"], "other");
    assert.equal(seen[0]!.roles["planner"], "other");
    assert.equal(seen[0]!.profiles.get("other")?.model, "provider/picked-model");
    assert.equal(seen[0]!.profiles.get("other")?.thinking.effort, "high");
  } finally {
    await app.close();
  }
}));

test("assistants: modelsOf discovers valid provider/model ids, filters junk, and caches", () => withDir(async (dir) => {
  const script = join(dir, "list-cli.mjs");
  const countFile = join(dir, "calls.txt");
  fs.writeFileSync(script, `
    import * as fs from "node:fs";
    fs.appendFileSync(${JSON.stringify(countFile)}, "x\\n");
    process.stdout.write("alpha/model-one\\n--bad-flag\\nnot-a-slash\\nbeta/model-two extra\\nalpha/model-one\\n");
  `);
  const cmd = process.platform === "win32" ? join(dir, "list-cli.cmd") : join(dir, "list-cli");
  fs.writeFileSync(cmd, process.platform === "win32" ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (process.platform !== "win32") fs.chmodSync(cmd, 0o755);
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8")) as Record<string, Record<string, unknown>>;
  list["dyn"] = { ...list["one"], label: "Dyn", command: cmd, listModels: { argv: ["models"] }, models: [{ id: "default", label: "Plan default" }] };
  fs.writeFileSync(tools.file, JSON.stringify(list));

  const a = new Assistants({ env: { ...process.env } as Env, dir, file: tools.file });
  const [first, second] = await Promise.all([a.modelsOf("dyn"), a.modelsOf("dyn")]);
  const third = await a.modelsOf("dyn");
  assert.deepEqual(first.map((m) => m.id), ["default", "alpha/model-one", "beta/model-two"]);
  assert.deepEqual(second.map((m) => m.id), ["default", "alpha/model-one", "beta/model-two"]);
  assert.deepEqual(third.map((m) => m.id), ["default", "alpha/model-one", "beta/model-two"]);
  assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 1);
}));

test("a newer version of a tool that takes the level and the list in another way still works", () => withDir(async (dir) => {
  const said = join(dir, "said.txt");
  const script = join(dir, "new-cli.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(said)}, args.join(" ") + "\\n");
    const flag = args.find((a) => a === "--verbose" || a === "--variant");
    if (flag) { process.stderr.write("Unrecognized flag: " + flag); process.exit(1); }
    if (args[0] === "models") process.stdout.write("a/one\\n");
    else if (args.includes("a/one#medium")) { process.stdout.write(JSON.stringify({ type: "bad", message: "Variant unavailable for a/one: medium" }) + "\\n"); process.exit(1); }
    else process.stdout.write(JSON.stringify({ type: "say", text: "ran " + args.slice(1).join(" ") }) + "\\n");
  `);
  const cmd = process.platform === "win32" ? join(dir, "new-cli.cmd") : join(dir, "new-cli");
  fs.writeFileSync(cmd, process.platform === "win32" ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (process.platform !== "win32") fs.chmodSync(cmd, 0o755);
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8")) as Record<string, Record<string, unknown>>;
  list["new"] = { label: "New", command: cmd, site: "https://new.example/", signIn: "new login", contextTokens: 8000, models: [{ id: "default", label: "Its own" }],
    listModels: { argv: ["models", "--verbose"], or: ["models"], images: "can.see" }, ask: { argv: ["run"], model: ["--model", "{model}"] },
    thinking: { levels: ["medium", "max"], default: "medium", argv: ["--variant", "{thinking}"], or: "{model}#{thinking}" },
    events: [{ is: { type: "say" }, text: "text" }, { is: { type: "bad" }, error: "message" }] };
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: { ...process.env } as Env, dir, file: tools.file });
  assert.deepEqual((await a.modelsOf("new")).map((m) => m.id), ["default", "a/one"]);
  const ask = (model: string, thinking: "medium" | "max"): Promise<string> => a.ask({ id: "new", prompt: "Hi", model, thinking, timeoutSec: 30 });
  assert.equal(await ask("a/one", "max"), "ran --model a/one#max");
  assert.equal(await ask("a/one", "medium"), "ran --model a/one", "this model has no such level");
  assert.equal(await ask("default", "max"), "ran ");
  const before = fs.readFileSync(said, "utf8").split("\n").length;
  await ask("a/one", "medium");
  assert.equal(fs.readFileSync(said, "utf8").split("\n").length, before + 1, "what was refused is not tried again");
}));

test("an empty answer is asked for once more, and not more often", () => withDir(async (dir) => {
  const said = join(dir, "said.txt");
  const script = join(dir, "quiet-cli.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";
    fs.appendFileSync(${JSON.stringify(said)}, "x");
    const n = fs.readFileSync(${JSON.stringify(said)}, "utf8").length;
    if (n === 2) process.stdout.write(JSON.stringify({ type: "say", text: "Here." }) + "\\n");
  `);
  const cmd = process.platform === "win32" ? join(dir, "quiet-cli.cmd") : join(dir, "quiet-cli");
  fs.writeFileSync(cmd, process.platform === "win32" ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (process.platform !== "win32") fs.chmodSync(cmd, 0o755);
  const tools = fakeTools(dir);
  const list = JSON.parse(fs.readFileSync(tools.file, "utf8")) as Record<string, Record<string, unknown>>;
  list["quiet"] = { label: "Quiet", command: cmd, site: "https://quiet.example/", signIn: "quiet login", contextTokens: 8000, models: [{ id: "default", label: "Its own" }], ask: { argv: ["run"] }, events: [{ is: { type: "say" }, text: "text" }] };
  fs.writeFileSync(tools.file, JSON.stringify(list));
  const a = new Assistants({ env: { ...process.env } as Env, dir, file: tools.file });
  const ask = (): Promise<string> => a.ask({ id: "quiet", prompt: "Hi", model: "default", timeoutSec: 30 });
  assert.equal(await ask(), "Here.");
  await assert.rejects(ask(), /empty answer/);
  assert.equal(fs.readFileSync(said, "utf8").length, 4);
}));
