// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { parseAgentSettings } from "../../src/agent/settings.ts";
import { Toolbox } from "../../src/agent/toolbox.ts";
import { stackFor } from "../../src/config.ts";
import { FigmaSource } from "../../src/figma/source.ts";
import { FigmaTools } from "../../src/figma/tools.ts";
import { join } from "../../src/fsx.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { Runner } from "../../src/gates/runner.ts";
import type { Json } from "../../src/parse.ts";
import { parseStack } from "../../src/gates/gate.ts";
import { ScootTools } from "../../src/scoot/tools.ts";
import { isScoot, withScoot } from "../../src/scoot/stack.ts";
import { readEvents } from "../../src/state/events.ts";
import { SCOOT_SITE } from "../support/fake-scoot.ts";
import { renderStatus } from "../../src/report/status.ts";
import { git, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { finish, lastOf, pipelineFor, runConfig, storeOf, systemOf, toolReply, withFixture } from "../support/run-fixture.ts";

const LINK = "https://www.figma.com/design/AbC/x?node-id=1-2";
const PNG = Buffer.from("89504e470d0a1a0a00", "hex");
const STACK = withScoot(new Map()).get("scoot")!;
const http = { post: () => Promise.reject(new Error("only GET")), get: async (url: string) => ({ status: 200, body: "", retryAfter: null,
  json: url.includes("/images/") ? { images: { "1:3": "https://x.figma.com/p" } } : { nodes: { "1:2": { document: { id: "1:2", name: "Bakery", type: "FRAME" } } } } }) };

/** The tools of a VB Scoot build, without the fence around results. */
const withSite = (body: (s: { root: string; toolbox: Toolbox; call(name: string, args?: Json): Promise<string> }) => Promise<void>) => () => withDir(async (root) => {
  writeFiles(root, SCOOT_SITE);
  const runner = new Runner(root, gateEnv(process.env));
  const figma = new FigmaTools(new FigmaSource({ env: { FIGMA_TOKEN: "t" }, tokenEnv: "FIGMA_TOKEN", http, download: async () => PNG }), LINK);
  const toolbox = new Toolbox({ root, stack: STACK, settings: parseAgentSettings(), runner, writable: true, ask: async () => "yes", figma, scoot: new ScootTools({ root, runner, protectedPaths: STACK.protectedPaths }) });
  await body({ root, toolbox, call: async (name, args = {}) => (await toolbox.call(name, args)).split("\n").filter((l) => !/^<\/?untrusted-data/.test(l)).join("\n") });
});

test("a model gets the steps of VB Scoot and nothing that reads or writes files", withSite(async ({ toolbox, call, root }) => {
  assert.deepEqual(toolbox.definitions().map((d) => d.function.name), ["scoot_next", "scoot_answer", "scoot_say", "scoot_move", "scoot_docs", "scoot_image", "scoot_design", "scoot_logo", "scoot_check",
    "figma_read", "figma_image", "ask_user", "finish"]);
  for (const [name, args] of [["read_file", { path: ".dev.vars" }], ["search", { text: "hush" }], ["list_dir", { path: "." }], ["write_file", { path: "x.html", content: "x" }], ["run_gate", { name: "doctor" }],
    ["run_command", { name: "x" }], ["ask_model", {}], ["scoot_run", {}]] as const) {
    assert.match(await call(name, args), /^error: there is no tool/, name);
  }
  assert.equal(fs.existsSync(join(root, "x.html")), false);
}));

test("each step becomes one fixed command, and an answer cannot turn into an option", withSite(async ({ root, call }) => {
  assert.equal(await call("scoot_next"), "Question 1 of 2");
  assert.equal(await call("scoot_answer", { answer: "bad" }), "error: STOP answer.short\nWhat: too short");
  const odd = '--file .dev.vars & "x" %PATH% $(y)\nsecond line';
  assert.equal(await call("scoot_answer", { answer: odd }), "Saved.");
  assert.equal(await call("scoot_answer", { answer: { title: "Bread" } }), "Saved.");
  assert.deepEqual(JSON.parse(fs.readFileSync(join(root, "vbs.json"), "utf8")).answers, [odd, '{"title":"Bread"}']);
  assert.deepEqual(fs.readdirSync(join(root, ".vbs")), [], "the answer's file is gone");
  const ran = async (name: string, args: Json = {}): Promise<unknown> => JSON.parse(await call(name, args));
  assert.deepEqual(await ran("scoot_say", { facts: "--file x" }), ["say", "file x"]);
  assert.deepEqual(await ran("scoot_move", { to: "back" }), ["back"]);
  assert.deepEqual(await ran("scoot_move", { to: "pages" }), ["go", "pages"]);
  assert.deepEqual([await ran("scoot_docs"), await ran("scoot_docs", { item: "hero" })], [["docs"], ["docs", "hero"]]);
  assert.deepEqual(await ran("scoot_image", { file: "public/photo.png", alt: "Two loaves" }), ["image", "public/photo.png", "--alt", "Two loaves"]);
  assert.deepEqual(await ran("scoot_image", { file: "public/photo.png", alt: "Two loaves", at: "home/team/items.0.image" }), ["image", "public/photo.png", "--alt", "Two loaves", "--at", "home/team/items.0.image"]);
  assert.deepEqual([await ran("scoot_design", { name: "accent", value: "#1f6feb" }), await ran("scoot_design", { name: "hero:home" })], [["set", "accent", "#1f6feb"], ["set", "hero:home"]]);
  for (const args of [{ name: "url", value: "https" }, { name: "forms", value: "whatsapp" }, { name: "gtm" }, { name: "stage", value: "production" }, { name: "palette", value: "--help" }, { name: "accent", value: "red; rm" }]) assert.match(await call("scoot_design", args), /^error: /, JSON.stringify(args));
  assert.deepEqual(await ran("scoot_logo", { file: "./public/photo.png" }), ["logo", "public/photo.png"]);
  assert.equal(await call("scoot_check", { what: "doctor" }), "All good.");
  for (const [name, args] of [["scoot_move", { to: "--help" }], ["scoot_docs", { item: "../../x" }], ["scoot_docs", { item: "-v" }], ["scoot_check", { what: "deploy" }], ["scoot_say", { facts: "--" }], ["scoot_answer", {}],
    ["scoot_image", { file: "../x.png", alt: "x" }], ["scoot_image", { file: "none.png", alt: "x" }], ["scoot_logo", { file: "vbs.json" }], ["scoot_logo", { file: ".dev.vars" }], ["scoot_logo", { file: ".dev.vars.png" }]] as const) {
    assert.match(await call(name, args), /^error: /, `${name} ${JSON.stringify(args)}`);
  }
}));

test("a picture of the design is saved where VB Scoot can take it", withSite(async ({ root, call }) => {
  assert.match(await call("figma_read"), /\[1:2\] Frame "Bakery"/);
  assert.match(await call("figma_image", { node: "1:3", path: "src/x.png" }), /^\.vbs\/figma\/1-3\.png: saved/);
  assert.deepEqual(fs.readFileSync(join(root, ".vbs/figma/1-3.png")), PNG);
  assert.match(await call("scoot_image", { file: ".vbs/figma/1-3.png", alt: "Bread" }), /"image"/);
}));

test("in any other project a build saves pictures as new files, and nowhere else", () => withDir(async (root) => {
  writeFiles(root, { "a.png": "old", "tools/x": "" });
  const figma = new FigmaTools(new FigmaSource({ env: { FIGMA_TOKEN: "t" }, tokenEnv: "FIGMA_TOKEN", http, download: async () => PNG }));
  const o = { root, stack: parseStack("plain", { protectedPaths: ["tools/**"] }), settings: parseAgentSettings(), figma };
  const names = (writable: boolean): string[] => new Toolbox({ ...o, writable }).definitions().map((d) => d.function.name).filter((n) => n.startsWith("figma"));
  assert.deepEqual(names(true), [], "without a link there is nothing to read");
  figma.allow(LINK);
  assert.deepEqual([names(true), names(false)], [["figma_read", "figma_image"], ["figma_read"]]);
  const box = new Toolbox({ ...o, writable: true });
  const save = (path: string): Promise<string> => box.call("figma_image", { node: "1:3", path });
  assert.match(await save("img/hero.png"), /img\/hero\.png: saved/);
  assert.deepEqual([fs.readFileSync(join(root, "img/hero.png")), [...box.created], [...box.touched]], [PNG, ["img/hero.png"], []]);
  for (const [path, why] of [["a.png", /exists already/], ["../x.png", /escapes/], ["tools/y.png", /protected/], ["x.html", /must end in/], [".git/x.png", /protected/], ["node_modules/x.png", /protected/], ["b.jpg", /not a plain jpg/]] as const) assert.match(await save(path), why, path);
  assert.equal(fs.readFileSync(join(root, "a.png"), "utf8"), "old");
  assert.match(await new Toolbox({ ...o, writable: false }).call("figma_image", { node: "1:3", path: "c.png" }), /only reads/);
}));

test("no model reads or writes .dev.vars, in any project", () => withDir(async (root) => {
  writeFiles(root, { ".dev.vars": "KEY=hush-hush\n", "app/.dev.vars.production": "KEY=hush-hush\n", "a.txt": "KEY\n" });
  const stack = parseStack("plain", { detect: ["a.txt"] });
  const box = new Toolbox({ root, stack, settings: parseAgentSettings(), writable: true, deletable: [".dev.vars"] });
  for (const path of [".dev.vars", ".DEV.VARS", "./app/../.dev.vars", "app/.dev.vars.production"]) {
    assert.match(await box.call("read_file", { path }), /error: .*protected/, path);
    assert.match(await box.call("write_file", { path, content: "x" }), /error: .*protected/, path);
    assert.match(await box.call("search", { text: "hush", path }), /error: .*protected/, path);
  }
  assert.match(await box.call("delete_file", { path: ".dev.vars" }), /error:/);
  assert.match(await box.call("search", { text: "hush-hush" }), /no match/);
  assert.doesNotMatch((await box.call("list_dir", { path: "." })) + (await box.call("list_dir", { path: "app" })), /dev\.vars/);
  const chat = new Toolbox({ root, stack, settings: parseAgentSettings(), visible: [".dev.vars", "a.txt"] });
  assert.match(await chat.call("read_file", { path: ".dev.vars" }), /error: .*protected/, "also when git tracks it");
}));

test("VB Scoot is known in every config, unless the config has its own", () => {
  assert.deepEqual([...withScoot(new Map([["x", parseStack("x", {})]])).keys()], ["scoot", "x"]);
  const own = new Map([["site", parseStack("site", { detect: ["vbs.json"] })]]);
  assert.equal(withScoot(own), own);
  assert.ok(isScoot(own.get("site")!) && !isScoot(parseStack("x", { detect: ["package.json"] })));
});

test("a build in a VB Scoot project answers its questions, without a plan, and its own check decides", () => withFixture({ files: SCOOT_SITE, chat: (() => {
  const steps = [toolReply("scoot_next", {}), finish("Nothing yet."), toolReply("scoot_answer", { answer: "Corner Bakery" }), finish("Too early."), toolReply("scoot_answer", { answer: "Fresh bread" }), finish("The site is ready.")];
  return () => steps.shift()!;
})() }, async (f) => {
  assert.equal(stackFor(f.config, f.repo)?.name, "scoot", "before the stack that would match too");
  const r = await pipelineFor(f, { figmaHttp: http, env: { FIGMA_TOKEN: "t" } }).start({ repo: f.repo, request: `A page for Corner Bakery, like ${LINK}`, runId: "r-scoot" });
  assert.deepEqual([r.status, r.exitCode, r.error], ["done", 0, null]);
  const store = storeOf(f, "r-scoot");
  const run = store.readRun();
  assert.deepEqual([run["mode"], run["review"], run["stack"], run["figmaLinks"]], ["agent", "off", "scoot", [LINK]]);
  assert.ok(f.llm.chats.every((b) => systemOf(b).startsWith("You fill in a website")), "nothing planned or reviewed");
  assert.match(systemOf(f.llm.chats[0]!), /Never invent facts/);
  assert.match(lastOf(f.llm.chats[0]!), /Corner Bakery/);
  assert.match(lastOf(f.llm.chats[2]!), /site\.unfinished/, "its word alone does not finish the site (I7)");
  assert.match(lastOf(f.llm.chats[4]!), /site\.unfinished/);
  assert.ok(!JSON.stringify(f.llm.chats).includes("hush-hush"));
  assert.ok(readEvents(store.eventsPath).some((e) => e.stage === "task.apply" && e.subject?.startsWith("scoot_answer")));
  const root = String(run["worktree"]);
  assert.deepEqual(JSON.parse(await git(root, f.env, "show", "HEAD:vbs.json")).answers, ["Corner Bakery", "Fresh bread"]);
  assert.equal(fs.readFileSync(join(f.repo, "vbs.json"), "utf8"), SCOOT_SITE["vbs.json"], "the user's own folder is as it was (I11)");
}));

test("a site with sign-in is built with a secret of its own, never the user's", () => withFixture({ files: { ...SCOOT_SITE, "vbs.json": '{"mode": "web"}\n' }, chat: (() => {
  const steps = [toolReply("scoot_answer", { answer: "one" }), toolReply("scoot_answer", { answer: "two" }), finish()];
  return () => steps.shift()!;
})() }, async (f) => {
  assert.equal((await pipelineFor(f).start({ repo: f.repo, request: "A page", runId: "r-web" })).status, "done", "its check fails without a secret");
  const root = String(storeOf(f, "r-web").readRun()["worktree"]);
  assert.equal(fs.readFileSync(join(root, ".dev.vars"), "utf8"), "BETTER_AUTH_SECRET=made-here\n");
  assert.equal(fs.readFileSync(join(f.repo, ".dev.vars"), "utf8"), SCOOT_SITE[".dev.vars"], "the user's file is as it was");
  assert.doesNotMatch(await git(root, f.env, "ls-files"), /dev\.vars/, "git never keeps it");
}));

test("a stopped build goes on at the next question, and keeps the answers it had", () => withFixture({ files: SCOOT_SITE, chat: (() => {
  let up = false;
  const steps = [toolReply("scoot_answer", { answer: "two" }), finish()];
  return (body) => (up ||= JSON.stringify(body).includes("A page, now up")) ? steps.shift()! : [400, { error: { message: "no" } }];
})() }, async (f) => {
  const pipeline = pipelineFor(f);
  assert.notEqual((await pipeline.start({ repo: f.repo, request: "A page", runId: "r-stop" })).status, "done");
  const store = storeOf(f, "r-stop");
  const root = String(store.readRun()["worktree"]);
  store.writeRequest("A page, now up");
  // As a process that ended in the middle leaves it: the first answer is in the files, and the task is under way.
  writeFiles(root, { "vbs.json": '{"answers":["one"]}' });
  store.writeTaskState("T1", { id: "T1", state: "implementing", created: [] });
  const r = await pipeline.resume("r-stop");
  assert.equal(r.status, "done");
  assert.deepEqual(JSON.parse(await git(root, f.env, "show", "HEAD:vbs.json")).answers, ["one", "two"]);
}));

test("a question nobody answers is never answered with a guess", () => withFixture({ files: SCOOT_SITE, top: { agent: { askTimeoutSec: 1 } }, chat: (() => {
  const steps = [toolReply("ask_user", { question: "What is the phone number?" }), toolReply("scoot_answer", { answer: "one" }), toolReply("scoot_answer", { answer: "two" }), finish()];
  return () => steps.shift()!;
})() }, async (f) => {
  const r = await pipelineFor(f).start({ repo: f.repo, request: "A page" });
  assert.equal(r.status, "done");
  assert.match(JSON.stringify(f.llm.chats[1]), /Do not make the answer up/);
  assert.ok(runConfig(f.llm.baseUrl).mode === "pipeline", "other projects keep their mode");
}));

test("a VB Scoot build that commits its own work records and reports that commit instead of no changes", () => {
  const committingCli = SCOOT_SITE["node_modules/vb-scoot/dist/cli.js"]!
    .replace('import * as fs from "node:fs";', 'import { execFileSync } from "node:child_process";\nimport * as fs from "node:fs";')
    .replace('fs.writeFileSync("vbs.json", JSON.stringify({ ...site, answers: [...answers, text] })); console.log("Saved.");',
      'fs.writeFileSync("vbs.json", JSON.stringify({ ...site, answers: [...answers, text] })); execFileSync("git", ["add", "vbs.json"]); execFileSync("git", ["commit", "--no-verify", "--no-gpg-sign", "-m", "scoot: save answer"]); console.log("Saved.");');
  return withFixture({ files: { ...SCOOT_SITE, "node_modules/vb-scoot/dist/cli.js": committingCli }, chat: (() => {
    const steps = [toolReply("scoot_answer", { answer: "one" }), toolReply("scoot_answer", { answer: "two" }), finish("The site is ready.")];
    return () => steps.shift()!;
  })() }, async (f) => {
    const r = await pipelineFor(f).start({ repo: f.repo, request: "A page", runId: "r-scoot-commit" });
    assert.deepEqual([r.status, r.exitCode, r.error], ["done", 0, null]);
    const store = storeOf(f, "r-scoot-commit");
    const run = store.readRun();
    const head = (await git(String(run["worktree"]), f.env, "rev-parse", "HEAD")).trim();
    assert.notEqual(head, run["baseSha"]);
    assert.equal(r.outcome?.tasks[0]?.commit, head);
    assert.equal(store.readTaskState("T1")?.["commit"], head);
    const done = readEvents(store.eventsPath).find((e) => e.stage === "task.commit" && e.kind === "done");
    assert.equal(done?.detail, head.slice(0, 12));
    assert.match(renderStatus(store), new RegExp(`committed ${head.slice(0, 7)}`));
  });
});
