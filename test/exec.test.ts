// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { CommandNotFoundError, UnsafeArgumentError } from "../src/errors.ts";
import * as exec from "../src/exec.ts";
import { join } from "../src/fsx.ts";
import { NODE, ROOT, childEnv, withDir } from "./support/helpers.ts";

const js = (code: string, args: string[] = [], options: Partial<exec.ExecOptions> = {}): Promise<exec.ExecResult> =>
  exec.run([NODE, "-e", code, "--", ...args], { cwd: ROOT, env: childEnv(), ...options });

test("captures stdout, stderr and the exit code", async () => {
  const r = await js("console.log(1); console.error(2); process.exitCode = 3");
  assert.deepEqual([r.stdout, r.stderr, r.exitCode, r.success, r.truncated], ["1\n", "2\n", 3, false, false]);
});

test("arguments are not interpreted by a shell", async () => {
  const r = await js("process.stdout.write(process.argv.slice(1).join('|'))", ["a b", "$HOME", "x;y", "&", 'q"q', "%PATH%"]);
  assert.equal(r.stdout, 'a b|$HOME|x;y|&|q"q|%PATH%');
});

test("the child sees only the given environment", async () => {
  process.env["HARNESS_TEST_SECRET"] = "parent-only";
  const r = await js("process.stdout.write(`${'HARNESS_TEST_SECRET' in process.env}${process.env.A}`)", [], { env: childEnv({ A: "1" }) });
  delete process.env["HARNESS_TEST_SECRET"];
  assert.equal(r.stdout, "false1");
  await assert.rejects(js("1", [], { env: process.env as exec.Env }), /I5/);
});

test("malformed argv is refused", async () => {
  for (const argv of ["ls -la", [], ["ls", 1], [""], ["a", "b\0c"]]) {
    await assert.rejects(exec.run(argv as string[], { cwd: ROOT, env: childEnv() }), TypeError, JSON.stringify(argv));
  }
});

test("a missing executable raises CommandNotFoundError", async () => {
  await assert.rejects(exec.run([`harness-no-such-binary-${process.pid}`], { cwd: ROOT, env: childEnv() }), CommandNotFoundError);
});

test("a timeout kills the process tree", async () => {
  const child = "process.getBuiltinModule('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });";
  const started = Date.now();
  const r = await js(`${child} console.log('started'); setInterval(() => {}, 1000)`, [], { timeoutSec: 1 });
  assert.deepEqual([r.timedOut, r.exitCode, r.success], [true, null, false]);
  assert.match(r.stdout, /started/);
  assert.ok(Date.now() - started < 5500, "the grandchild was killed too, or its pipe would have held the result back");
});

test("aborting ends the process without calling it a timeout", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const r = await js("setInterval(() => {}, 1000)", [], { signal: controller.signal });
  assert.deepEqual([r.timedOut, r.exitCode, r.success], [false, null, false]);
});

test("output is capped per stream", async () => {
  const r = await js("process.stdout.write('a'.repeat(100000)); process.stderr.write('b'.repeat(10))", [], { maxOutput: 1000 });
  assert.deepEqual([r.stdout.length, r.stderr, r.truncated, r.success], [1000, "b".repeat(10), true, true]);
});

test("resolve follows PATHEXT and skips extensionless scripts", () => withDir((dir) => {
  const bin = join(dir, "node bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(join(bin, "npx"), "#!/bin/sh\n"); // the POSIX shim Windows cannot run
  fs.writeFileSync(join(bin, "npx.cmd"), "@echo off\n");
  const path = [join(dir, "empty"), bin].join(";");
  assert.equal(exec.resolveExecutable("npx", { path, pathext: ".COM;.EXE;.CMD", windows: true }), join(bin, "npx.cmd"));
  assert.equal(exec.resolveExecutable("npx.cmd", { path, windows: true }), join(bin, "npx.cmd"));
  assert.equal(exec.resolveExecutable("npx", { path, pathext: ".EXE", windows: true }), null);
  assert.equal(exec.resolveExecutable("C:/tools/x.exe", { path, windows: true }), "C:/tools/x.exe");
}));

test("batch files refuse cmd.exe metacharacters, real executables take them", () => withDir((dir) => {
  fs.writeFileSync(join(dir, "npx.cmd"), "@echo off\n");
  fs.writeFileSync(join(dir, "tool.exe"), "");
  const env = { PATH: dir, PATHEXT: ".EXE;.CMD" };
  for (const arg of ["a&b", "a|b", "a<b", "a>b", "a^b", "%PATH%", 'say "hi"', "two\nlines", "cr\rx"]) {
    assert.throws(() => exec.prepare(["npx", "eslint", arg], env), (e: Error) => e instanceof UnsafeArgumentError && e.message.includes("npx.cmd"), arg);
  }
  assert.deepEqual(exec.prepare(["npx", "eslint", "src/a b.ts"], env), [join(dir, "npx.cmd"), "eslint", "src/a b.ts"]);
  assert.deepEqual(exec.prepare(["tool", "a&b"], env), [join(dir, "tool.exe"), "a&b"]);
  assert.throws(() => exec.prepare(["nope"], { PATH: "", PATHEXT: ".EXE" }), CommandNotFoundError);
}));

test("Windows runs a .cmd file from a path with spaces", { skip: !exec.isWindows() }, () => withDir(async (dir) => {
  const bin = join(dir, "node (x86) bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(join(bin, "hello.cmd"), "@echo off\r\necho 1=[%~1] 2=[%~2] 3=[%~3] 4=[%~4] 5=[%~5]\r\nexit /b 7\r\n");
  const env = childEnv({ PATH: `${bin};${process.env["PATH"]}` });
  const r = await exec.run(["hello", "a b", "c", "", "d(1)!x!", "e\\ f\\"], { cwd: ROOT, env });
  assert.equal(r.stdout.trim(), "1=[a b] 2=[c] 3=[] 4=[d(1)!x!] 5=[e\\ f\\\\]");
  assert.equal(r.exitCode, 7);
  assert.deepEqual(r.argv.slice(0, 2), ["hello", "a b"], "the result shows the argv as given");
}));

test("a background process keeps its last output and stops", async () => {
  const bg = await exec.start([NODE, "-e", "console.log('\u279c ready'); setInterval(() => {}, 1000)"], { cwd: ROOT, env: childEnv() });
  for (let i = 0; i < 100 && !bg.output.includes("ready"); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.match(bg.output, /\u279c ready/);
  assert.equal(bg.alive, true);
  await bg.stop();
  assert.equal(bg.alive, false);
});
