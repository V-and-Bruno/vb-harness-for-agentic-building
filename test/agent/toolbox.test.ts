// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { type AgentSettings, parseAgentSettings } from "../../src/agent/settings.ts";
import { Toolbox, type ToolboxOptions, isWriteTool } from "../../src/agent/toolbox.ts";
import { parseConfig } from "../../src/config.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { join } from "../../src/fsx.ts";
import { type Stack, parseStack } from "../../src/gates/gate.ts";
import { Runner } from "../../src/gates/runner.ts";
import type { Json } from "../../src/parse.ts";
import { NODE, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { FILES } from "../support/run-fixture.ts";

const STACK: Stack = parseStack("astro", { detect: ["astro.config.mjs"], protectedPaths: [".env*", "tools/**"],
  gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"], parser: "astro_check" }, format: { argv: [NODE, "-e", "process.exitCode = 1"], blocking: false } } });
const SETTINGS: AgentSettings = parseAgentSettings({ maxFilesPerTask: 2, commands: {
  show: { argv: [NODE, "-e", "console.log(require('fs').readFileSync(process.argv[1], 'utf8'))", "{file}"], params: { file: "path" }, description: "print a file" },
  echo: { argv: [NODE, "-e", "console.log(process.argv[1])", "{word}"], params: { word: "word" } } } });

/** A toolbox whose results come without the fence, for readable assertions. */
interface Box { t: Toolbox; raw(name: string, args: Json): Promise<string>; call(name: string, args?: Json): Promise<string> }
interface B { root: string; tmp: string; box(o?: Partial<ToolboxOptions>): Box; read(p: string): string; has(p: string): boolean }
const plain = (text: string): string => text.split("\n").filter((l) => !/^<\/?untrusted-data/.test(l)).join("\n").trim();

const withBox = (body: (b: B) => Promise<void>) => withDir((tmp) => {
  const root = join(tmp, "wt");
  writeFiles(root, { ...FILES, ".env": "SECRET=1\n", "src/big.ts": "x\n".repeat(450) });
  const runner = new Runner(root, gateEnv(process.env));
  return body({ root, tmp, read: (p) => fs.readFileSync(join(root, p), "utf8"), has: (p) => fs.existsSync(join(root, p)), box: (o) => {
    const t = new Toolbox({ root, stack: STACK, settings: SETTINGS, runner, writable: true, ...o });
    const raw = (name: string, args: Json) => t.call(name, args);
    return { t, raw, call: async (name, args = {}) => plain(await raw(name, args)) };
  } });
});
const write = (path: string, content = "x\n"): Json => ({ path, content });
const edit = (path: string, search: string, text: string): Json => ({ path, search, replace: text });

test("reading lists, searches and pages long files, always fenced (I9)", () => withBox(async ({ box, root }) => {
  const b = box();
  assert.ok((await b.call("list_dir", { path: "." })).includes("src/"));
  assert.ok((await b.call("search", { text: "return n" })).includes("src/lib/price.ts:2:   return n;"));
  const first = await b.call("read_file", { path: "src/big.ts" });
  assert.match(first, /lines 1-200 of 450/);
  assert.match(first, /read on from line 201/);
  assert.match(await b.raw("read_file", { path: "src/lib/price.ts" }), /^<untrusted-data id="[0-9a-f]+">/);
  writeFiles(root, { "src/huge.txt": "x".repeat(2 * 1024 * 1024 + 1), "src/min.txt": `${"a".repeat(3000)}\n` });
  fs.writeFileSync(join(root, "src/bad.txt"), Buffer.from("ok\n\xff\xfebad\n", "latin1"));
  assert.match(await b.call("read_file", { path: "src/huge.txt" }), /^error: src\/huge\.txt is 2048 KB; read_file opens files up to 2 MB/);
  assert.ok((await b.call("read_file", { path: "src/bad.txt" })).includes("non-UTF-8 bytes replaced"));
  assert.ok((await b.call("read_file", { path: "src/min.txt" })).includes("line truncated at 2000 bytes"));
  assert.match(await b.call("read_file", { path: "src/bad.txt", start_line: 99 }), /valid range: 1-2/);
}));

test("a search skips packages and build output, says when there is more, and keeps to visible files", () => withBox(async ({ box, root }) => {
  writeFiles(root, { "packages/a/node_modules/x.js": "needle_token\n", "build/out.js": "needle_token\n", "src/build/real.ts": "needle_token\n",
    "src/many.ts": Array.from({ length: 45 }, (_, i) => `many_hit_${i}\n`).join("") });
  const b = box();
  const found = await b.call("search", { text: "needle_token", path: "." });
  assert.ok(found.includes("src/build/real.ts") && !found.includes("node_modules") && !found.includes("build/out.js"), found);
  const many = await b.call("search", { text: "many_hit_" });
  assert.ok(many.includes("40+ matches:") && many.includes("narrow the search text"));
  const only = box({ visible: ["src/lib/price.ts"] });
  assert.ok((await only.call("search", { text: "price", path: "." })).includes("src/lib/price.ts"));
  assert.ok(!(await only.call("search", { text: "needle_token", path: "." })).includes("src/build/real.ts"));
}));

test("paths outside the worktree and protected paths are refused (I2)", () => withBox(async ({ box }) => {
  const b = box();
  assert.match(await b.call("read_file", { path: "../outside.txt" }), /^error: .*(outside|protected)/);
  assert.match(await b.call("read_file", { path: ".env" }), /^error: .*protected/);
  assert.match(await b.call("write_file", write(".env.local")), /^error: .*protected/);
  assert.ok(b.t.calls.every((c) => !c.ok));
  assert.ok(!(await b.call("search", { text: "SECRET" })).includes(".env"));
  assert.ok(!(await b.call("list_dir", { path: "." })).split("\n").map((l) => l.trim()).includes(".env"), "a protected name is not shown");
}));

test("writing goes through edits, with a file cap, and appends only to the task's own files", () => withBox(async ({ box, read }) => {
  const b = box();
  assert.match(await b.call("edit_file", edit("src/lib/price.ts", "  return n;", "  return n * 2;")), /written/);
  assert.match(await b.call("edit_file", edit("src/lib/price.ts", "nope", "x")), /^error: search text matched 0 times/);
  assert.match(await b.call("append_file", write("src/lib/tax.ts")), /^error: .*was not created in this task/);
  assert.match(await b.call("write_file", write("src/lib/total.ts", "export const a = 1;\n")), /written/);
  assert.match(await b.call("append_file", write("src/lib/total.ts", "export const b = 2;\n")), /written/);
  assert.equal(read("src/lib/total.ts"), "export const a = 1;\nexport const b = 2;\n");
  assert.match(await b.call("write_file", write("src/lib/third.ts")), /at most 2 files/);
  assert.deepEqual([[...b.t.touched], [...b.t.created]], [["src/lib/price.ts", "src/lib/total.ts"], ["src/lib/total.ts"]]);
}));

test("an agent that only reads has no writing tools", () => withBox(async ({ box, has }) => {
  const b = box({ writable: false, deletable: ["src/lib/price.ts"] });
  const names = b.t.definitions().map((d) => d.function.name);
  assert.ok(!names.some(isWriteTool), names.join());
  assert.match(await b.call("write_file", write("x.ts")), /^error: this agent only reads/);
  assert.match(await b.call("delete_file", { path: "src/lib/price.ts" }), /only reads/);
  assert.deepEqual([has("x.ts"), has("src/lib/price.ts")], [false, true]);
  assert.ok(isWriteTool("delete_file") && box().t.definitions().some((d) => d.function.name === "delete_file"));
}));

// A field run's agent wrote them, and their tasks then had nothing to do.
test("files of later tasks are refused, unless this task plans them too", () => withBox(async ({ box, has }) => {
  const b = box({ planned: ["src/lib/price.ts"], deletable: ["src/lib/tax.ts"], reserved: new Map([["src/lib/tax.ts", "T3"], ["src/new.ts", "T4"]]) });
  assert.match(await b.call("write_file", write("src/new.ts")), /^error: src\/new\.ts belongs to task T4, later in the plan/);
  assert.match(await b.call("edit_file", edit("src/lib/tax.ts", "x", "y")), /belongs to task T3/);
  assert.match(await b.call("delete_file", { path: "src/lib/tax.ts" }), /belongs to task T3/);
  assert.match(await b.call("write_file", write("./src/../src/new.ts")), /belongs to task T4/);
  assert.deepEqual([has("src/new.ts"), has("src/lib/tax.ts"), b.t.touched.size], [false, true, 0]);
  const reserved = new Map([["src/new.ts", "T2"]]);
  assert.match(await box({ planned: ["src/new.ts"], reserved }).call("write_file", write("src/new.ts")), /written/);
  assert.match(await box({ reserved }).call("write_file", write("src/helper.ts")), /written/);
}));

test("deleting: only declared files or the task's own, never protected, outside or existing tests", () => withBox(async ({ box, tmp, root, has }) => {
  const outside = join(tmp, "outside.txt");
  writeFiles(tmp, { "outside.txt": "keep" });
  writeFiles(root, { "tests/price.test.ts": "expect(1).toBe(1);\n" });
  const del = (b: Box, path: string) => b.call("delete_file", { path });
  const b = box({ deletable: ["src/lib/tax.ts"] });
  assert.match(await del(b, "src/lib/price.ts"), /^error: src\/lib\/price\.ts is not a file this task may delete \(src\/lib\/tax\.ts\); the plan must list it under files\.delete/);
  assert.match(await del(box(), "src/lib/price.ts"), /^error: .* \(none\)/);
  const guarded = [".env", "tools/typecheck.mjs"];
  for (const p of guarded) assert.match(await del(box({ deletable: guarded, planned: guarded }), p), /^error: .*protected/);
  for (const p of ["../outside.txt", outside, "src/../../outside.txt"]) assert.match(await del(box({ deletable: ["../outside.txt", outside] }), p), /^error: /);
  const tests = ["tests/price.test.ts", "package.json"];
  assert.match(await del(box({ deletable: tests }), "tests/price.test.ts"), /^error: tests\/price\.test\.ts is an existing test/);
  assert.match(await del(box({ deletable: tests }), "package.json"), /^error: package\.json is check configuration/);
  assert.ok([...guarded, "tests/price.test.ts", "src/lib/price.ts"].every(has) && fs.existsSync(outside));
  assert.equal(await del(box({ deletable: tests, planned: tests }), "tests/price.test.ts"), "tests/price.test.ts: deleted");
  assert.equal(await del(b, "src/lib/tax.ts"), "src/lib/tax.ts: deleted");
  assert.match(await del(b, "src/lib/tax.ts"), /^error: src\/lib\/tax\.ts does not exist/);
  await b.call("write_file", write("src/lib/scratch.ts"));
  assert.equal(await del(b, "src/lib/scratch.ts"), "src/lib/scratch.ts: deleted");
  assert.deepEqual([[...b.t.touched], b.t.created.size], [["src/lib/tax.ts", "src/lib/scratch.ts"], 0]);
}));

// I3: a command is chosen by its configured name; the model fills declared parameters, checked by kind.
test("commands run only by name with checked parameters (I3)", () => withBox(async ({ box }) => {
  const b = box();
  const command = (name: string, params: Json) => b.call("run_command", { name, params });
  const [shown, missing, hidden, flag, chained, unknown, gate, noGate, spaced, signs] = await Promise.all([
    command("show", { file: "src/lib/price.ts" }), command("show", { file: "src/nope.ts" }), command("show", { file: ".env" }), command("echo", { word: "--version" }),
    command("echo", { word: "a; rm -rf ~" }), command("rm", {}), b.call("run_gate", { name: "typecheck" }), b.call("run_gate", { name: "lint" }),
    command("echo", { word: "price doubles" }), command("echo", { word: "price(1)+[a]?=b*'c'" })]);
  assert.match(shown, /command:show: passed.*export function price/s);
  assert.match(missing, /^error: file: .*does not exist/);
  assert.match(hidden, /^error: file: .*(outside|protected)/);
  assert.match(flag, /^error: word: .*not starting with -/);
  assert.match(chained, /^error: word: /);
  assert.match(unknown, /^error: no command named rm/);
  assert.match(gate, /typecheck: passed/);
  assert.ok(!gate.includes("optional"));
  assert.match(noGate, /^error: no gate named lint/);
  assert.match(spaced, /command:echo: passed/);
  assert.match(signs, /command:echo: passed/);
  for (const word of ["/etc/passwd", "C:/Windows/win.ini", "~/secrets", "../outside", "a/../../b"]) assert.match(await command("echo", { word }), /^error: word: /, word);
  assert.match(await command("echo", { word: "/etc/passwd" }), /must not name a place outside the repository/);
}));

// A field run spent hours on a formatter that could never stop the task.
test("a failing optional check says it does not block", () => withBox(async ({ box }) => {
  const b = box();
  assert.match(await b.call("run_gate", { name: "format" }), /format: failed.*optional: it never blocks the task/s);
  assert.ok(b.t.definitions().find((d) => d.function.name === "run_gate")?.function.description.includes("typecheck (blocking, scope: project), format (optional, scope: project)"));
}));

// An agent that may edit the checks' own configuration or existing tests could make failing gates pass without fixing anything.
test("check configuration and existing tests are off limits unless planned; the task's own tests are not", () => withBox(async ({ box, root, read }) => {
  writeFiles(root, { "tsconfig.json": "{}", "vitest.config.ts": "export default {};", ".eslintrc.json": "{}", "tests/price.test.ts": "test" });
  const b = box();
  for (const p of ["tsconfig.json", "vitest.config.ts", ".eslintrc.json", "package.json"]) assert.ok((await b.call("write_file", write(p, "{}"))).startsWith(`error: ${p} is check configuration`), p);
  assert.match(await b.call("edit_file", edit("tests/price.test.ts", "test", "skip")), /^error: tests\/price\.test\.ts is an existing test/);
  assert.equal(read("tsconfig.json"), "{}");
  assert.match(await b.call("write_file", write("tests/new.test.ts", "first")), /written/);
  assert.match(await b.call("write_file", write("tests/new.test.ts", "second")), /written/);
  assert.match(await b.call("edit_file", edit("tests/new.test.ts", "second", "third")), /written/);
  assert.match(await box().call("write_file", write("tests/new.test.ts", "skip")), /is an existing test/, "to the next task, it is an existing test");
  assert.equal(read("tests/new.test.ts"), "third");
  assert.match(await box({ planned: ["tsconfig.json"] }).call("write_file", write("tsconfig.json", '{"strict": true}')), /written/);
}));

test("the user's answer comes back as their own words, and a question is short", () => withBox(async ({ box }) => {
  const asked: string[] = [];
  const b = box({ ask: async (q) => (asked.push(q), "Use option A.") });
  assert.equal(await b.raw("ask_user", { question: "Which option?" }), "Use option A.");
  assert.match(await b.call("ask_user", { question: "x".repeat(2001) }), /^error: question is too long/);
  assert.deepEqual(asked, ["Which option?"]);
}));

test("commands are checked in config", () => {
  const parse = (over: Json) => parseConfig({ profiles: { default: { baseUrl: "http://127.0.0.1:9/v1" } }, ...over });
  const command = (x: Json) => parse({ agent: { commands: { x } } });
  for (const [raw, message] of [[{ argv: ["{prog}"], params: { prog: "word" } }, /the program cannot be a parameter/], [{ argv: ["npx", "{f}"] }, /\{f\} is not declared in params/],
    [{ argv: ["  "] }, /at least the program/], [{ argv: ["echo", "--f={f}"], params: { f: "word" } }, /whole \{name\} arguments/],
    [{ argv: ["echo"], params: { unused: "word" } }, /declared but never used/]] as const) assert.throws(() => command(raw as unknown as Json), message);
  assert.throws(() => parse({ mode: "yolo" }), /mode/);
  assert.ok(command({ argv: ["node", "-e", "[1].map((n) => { return n; })", "{f}"], params: { f: "word" } }).agent.commands.has("x"), "braces in code are no placeholders");
});
