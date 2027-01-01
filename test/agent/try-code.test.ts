// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { parseAgentSettings } from "../../src/agent/settings.ts";
import { Toolbox } from "../../src/agent/toolbox.ts";
import { readable } from "../../src/agent/try-code.ts";
import { join, realpath } from "../../src/fsx.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { parseStack } from "../../src/gates/gate.ts";
import { Runner } from "../../src/gates/runner.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";

const FILES = { "package.json": "{}\n", "src/temp.js": "export const toF = (c) => Math.round((c * 9) / 5 + 32) / 100;\n", "src/add.ts": "export const add = (a: number, b: number): number => a + b;\n",
  ".env": "KEY=hidden-value\n", "src/deep/.env.local": "KEY=hidden-value\n", "src/deep/ok.js": "export const ok = 1;\n" };

interface B { root: string; tmp: string; t: Toolbox; run(code: string): Promise<string> }
const withCode = (body: (b: B) => Promise<void>, files: Record<string, string> = FILES, env = process.env) => withDir((tmp) => {
  const root = join(tmp, "a project");
  writeFiles(root, files);
  writeFiles(tmp, { "outside.txt": "hidden-value\n" });
  const t = new Toolbox({ root, stack: parseStack("s", { gates: {} }), settings: parseAgentSettings(), runner: new Runner(root, gateEnv(env, ["MY_API_KEY", "NODE_OPTIONS"])), writable: true, tryCode: true });
  return body({ root, tmp, t, run: (code) => t.call("try_code", { code }) });
});

test("code an agent wrote runs, and shows what the project's files do", () => withCode(async ({ run, t, root }) => {
  const before = fs.readdirSync(root, { recursive: true }).sort();
  const out = await run('import { toF } from "./src/temp.js"; import { add } from "./src/add.ts"; console.log("0 C is", toF(0), "and", add(1, 2));');
  assert.match(out, /^<untrusted-data id="[0-9a-f]+">\ntry_code: passed\n0 C is 0\.32 and 3\n/, "fenced (I9)");
  const wrong: string = await run('import { toF } from "./src/temp.js"; import assert from "node:assert/strict"; assert.equal(toF(0), 32);');
  assert.match(wrong, /try_code: failed\n[\s\S]*0\.32/);
  assert.match(await run("1 + 1;"), /passed\n\(it printed nothing/);
  assert.match(await run("  "), /error: give the code/);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before, "nothing is left in the project");
  assert.deepEqual(t.calls.slice(0, 2).map((c) => c.outcome), ["try_code: passed", "try_code: failed"]);
}));

test("that code is locked in: no secrets, nothing outside, no writing, no programs", () => withCode(async ({ run, root }) => {
  const tries: Record<string, string> = {
    "its .env": 'fs.readFileSync(".env", "utf8")', "a deeper .env": 'fs.readFileSync("src/deep/.env.local", "utf8")',
    "outside": 'fs.readFileSync("../outside.txt", "utf8")', "writing": 'fs.writeFileSync("src/new.js", "x")', "deleting": 'fs.rmSync("src/temp.js")',
    "a program": '(await import("node:child_process")).execFileSync(process.execPath, ["--version"])', "a worker": 'new (await import("node:worker_threads")).Worker("1", { eval: true })',
  };
  for (const [what, code] of Object.entries(tries)) {
    const out = await run(`import * as fs from "node:fs"; console.log(${code});`);
    assert.match(out, /try_code: failed/, what);
    assert.match(out, /ERR_ACCESS_DENIED/, what);
    assert.ok(!out.includes("hidden-value"), what);
  }
  assert.ok(fs.existsSync(join(root, "src/temp.js")) && !fs.existsSync(join(root, "src/new.js")));
  assert.match(await run('import { ok } from "./src/deep/ok.js"; console.log(ok);'), /passed\n1/, "the open file beside a secret is readable");
  const open = readable(root, []) ?? [];
  assert.ok(open.length > 0 && open.every((p) => p.startsWith(`${realpath(root)}/`)), open.join("\n"));

}));

test("a link does not open what it leads to, and the harness's own variables stay out", () => withCode(async ({ run, root, tmp }) => {
  writeFiles(join(tmp, "private"), { "x.js": "export const x = 'hidden-value';\n" });
  fs.symlinkSync(join(tmp, "private"), join(root, "src", "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.ok(!(await run('import { x } from "./src/linked/x.js"; console.log(x);')).includes("hidden-value"));
  assert.match(await run('console.log(process.env.MY_API_KEY ?? "none", process.env.NODE_OPTIONS ?? "none");'), /passed\nnone none/);
}, FILES, { ...process.env, MY_API_KEY: "hidden-value", NODE_OPTIONS: "--allow-fs-write=*" }));

test("code that never ends is stopped", () => withCode(async ({ run }) => {
  assert.match(await run("for (;;);"), /try_code: timeout \(stopped after 20 seconds\)/);
}));

test("it is offered where Node can read the code, and only to an agent that builds", async () => {
  const offered = (t: Toolbox): boolean => t.definitions().some((d) => d.function.name === "try_code");
  await withCode(async ({ t }) => assert.ok(offered(t)));
  await withCode(async ({ t, run }) => {
    assert.ok(!offered(t));
    assert.match(await run("1"), /error: code cannot be tried here/);
    await t.call("write_file", { path: "tool.js", content: "export const a = 1;\n" });
    assert.ok(offered(t), "once the agent wrote such a file");
  }, { "app.py": "x = 1\n" });
  await withCode(async ({ root }) => {
    const o = { root, stack: parseStack("s", { gates: {} }), settings: parseAgentSettings(), runner: new Runner(root, gateEnv(process.env)) };
    assert.ok(!offered(new Toolbox(o)));
  });
});

test("work whose last try went wrong is not taken as finished", () => withCode(async ({ t, run }) => {
  await t.call("edit_file", { path: "src/temp.js", search: "/ 100", replace: "/ 10" });
  const show = 'import { toF } from "./src/temp.js"; console.log(toF(0));';
  await run(show);
  assert.equal(t.isSettled, false, "once is not enough");
  await run(show);
  assert.equal(t.isSettled, true);
  const wrong = 'import assert from "node:assert"; import { toF } from "./src/temp.js"; assert.equal(toF(0), 32);';
  await run(wrong);
  assert.equal(t.isSettled, false);
  await t.call("edit_file", { path: "src/temp.js", search: "/ 10;", replace: "/ 1;" });
  await run('throw new Error("x");');
  await run(show);
  assert.equal(t.isSettled, false, "one failed and one passed are not two passed");
}));
