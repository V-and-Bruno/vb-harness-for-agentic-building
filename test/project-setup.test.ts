// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../src/fsx.ts";
import { gateEnv } from "../src/gates/env.ts";
import { parseGate, parseStack } from "../src/gates/gate.ts";
import { NEEDS, Runner } from "../src/gates/runner.ts";
import type { Json } from "../src/parse.ts";
import * as setup from "../src/project-setup.ts";
import { NODE, git, makeRepo, withDir, writeFiles } from "./support/helpers.ts";

const stack = (extra: Json = {}) => parseStack("astro", { detect: ["astro.config.mjs"], dependencyDirs: ["node_modules", "generated"], gates: {}, ...extra });
const env = gateEnv(process.env);
const node = (script: string): string[] => [NODE, "-e", script];
const writes = (...files: string[]): string[] => node(files.map((f) => `require("fs").writeFileSync(${JSON.stringify(f)}, "x")`).join("; "));

test("fixes follow what is missing and the lockfile", () => withDir((top) => {
  const s = stack({ setup: { generated: ["npx", "--no", "--", "prisma", "generate"] } });
  const first = () => setup.setupFixes(s, top)[0]!;
  writeFiles(top, { "package.json": "{}" });
  assert.deepEqual(setup.setupFixes(s, top).map((f) => f.id), ["install", "setup:generated"]);
  assert.equal(setup.fixCommand(first()), "npm install --no-package-lock --ignore-scripts", "the project stays clean");
  writeFiles(top, { "package-lock.json": "{}" });
  assert.deepEqual(first().steps, [["npm", "ci", "--ignore-scripts"]]);
  fs.rmSync(join(top, "package-lock.json"));
  writeFiles(top, { "pnpm-lock.yaml": "" });
  assert.deepEqual(first().steps, [["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"]]);
  assert.match(setup.setupProblem(s, top) ?? "", /node_modules, generated are missing/);
  for (const d of ["node_modules", "generated"]) fs.mkdirSync(join(top, d));
  assert.equal(setup.setupProblem(s, top), null);
  const [fix, ...rest] = setup.setupFixes(s, top, ["@astrojs/check", "typescript", "bad name; rm -rf /", "-e"]);
  assert.deepEqual([fix?.steps, rest], [[["pnpm", "add", "-D", "--ignore-scripts", "@astrojs/check", "typescript"]], []], "only valid package names");
  assert.deepEqual(setup.fixView(fix!), { id: "packages", label: "Install @astrojs/check, typescript",
    command: "pnpm add -D --ignore-scripts @astrojs/check typescript && git commit (the changed package files only)" });
  assert.deepEqual(setup.setupFixes(stack(), top), [], "nothing missing, nothing asked for");
}));

test("only dependency files left uncommitted get a commit fix", () => {
  const changes = setup.dependencyChanges;
  const both = ["package.json", "package-lock.json"];
  assert.deepEqual([changes(" M package.json\n?? package-lock.json\n"), changes(' M "package.json"\nR  package-lock.json -> package-lock.json\n')], [both, both]);
  assert.deepEqual([" M package.json\n M src/index.astro\n", "", "R  src/a.js -> package.json\n"].map(changes), [null, null, null]);
  assert.equal(setup.fixCommand(setup.commitFix(both)), 'git add -- package.json package-lock.json && git commit -m "chore: install project dependencies" -- package.json package-lock.json');
});

test("setup commands are config, and checked", () => {
  for (const bad of [{ setup: { dist: ["npm", "run", "build"] } }, { setup: { generated: [] } }, { setup: { generated: "npx prisma generate" } }, { preview: ["npx", "astro", "dev"] }]) {
    assert.throws(() => stack(bad), { name: "ParseError" }, JSON.stringify(bad));
  }
  const preview = ["npx", "astro", "dev", "--port", "{port}"];
  assert.deepEqual([stack({ preview }).preview, stack().preview], [preview, null]);
  assert.deepEqual([setup.ASTRO_CHECK_FIX.steps, setup.ASTRO_CHECK_FIX.commit ?? false], [[["npm", "install", "--save-dev", "--ignore-scripts", "@astrojs/check", "typescript"]], false]);
  assert.deepEqual(setup.packagesFrom([null, "tool not installed: x", `${NEEDS}@astrojs/check, typescript`, `${NEEDS}typescript`]), ["@astrojs/check", "typescript"]);
});

test("a new project without tests or with missing packages is skipped, not failed", () => withDir(async (root) => {
  const run = (script: string) => new Runner(root, env).run(parseGate("unit", { argv: node(script) }, "g"));
  const needs = (pkg: string) => `console.log("To continue, Astro requires the following dependency to be installed: \\x1b[1m${pkg}\\x1b[22m.")`;
  const [none, missing, broken] = await Promise.all([run('console.log("No test files found, exiting with code 1"); process.exitCode = 1'),
    run(`${needs("@astrojs/check")}; ${needs("typescript")}; process.exitCode = 1`), run('console.log("src/x.ts(1,1): error TS2322"); process.exitCode = 1')]);
  assert.deepEqual([none.status, none.reason?.split(":")[0]], ["skipped", "the project has no tests yet"]);
  assert.deepEqual([missing.status, missing.reason], ["skipped", `${NEEDS}@astrojs/check, typescript`]);
  assert.equal(broken.status, "failed");
}));

test("a fix runs in the project folder, and shows the end of what it printed", () => withDir(async (top) => {
  const s = stack({ setup: { generated: node('require("fs").mkdirSync("generated"); console.log("made it")') } });
  fs.mkdirSync(join(top, "node_modules"));
  const r = await setup.runFix(setup.setupFixes(s, top)[0]!, top, env);
  assert.ok(r.ok && r.output.includes("made it") && fs.existsSync(join(top, "generated")));
  const noisy = await setup.runFix({ id: "noise", label: "Noise", steps: [node('process.stdout.write(Buffer.concat([Buffer.from([255]), Buffer.from("a".repeat(5000) + "ENDMARKER")]))')] }, top, env);
  assert.ok(noisy.ok && noisy.output.length <= 4000 && noisy.output.trimEnd().endsWith("ENDMARKER"));
}));

test("an install commits only the package files it changed", () => withDir(async (tmp) => {
  const { repo, env: g } = await makeRepo(tmp, { "package.json": "{}\n" });
  const fix = (...files: string[]): setup.Fix => ({ id: "packages", label: "Install x", steps: [writes(...files)], commit: true });
  const mixed = await setup.runFix(fix("package.json", "src.astro"), repo, g);
  assert.ok(!mixed.ok && mixed.output.includes("other files changed too"));
  assert.ok(!(await git(repo, g, "log", "--format=%s")).includes("chore: install"));
  assert.ok((await git(repo, g, "status", "--porcelain")).includes("src.astro"), "the person's files are left as they are");
  fs.rmSync(join(repo, "src.astro"));
  const r = await setup.runFix(fix("package.json", "package-lock.json"), repo, g);
  assert.ok(r.ok, r.output);
  assert.equal(await git(repo, g, "status", "--porcelain"), "", "the project is clean again, so a build can start");
  assert.match(await git(repo, g, "log", "-1", "--format=%s", "--name-only"), /chore: install project dependencies[^]*package-lock\.json/);
}));

test("checks see only the environment they need (I5, I10)", () => {
  assert.deepEqual({ ...gateEnv({ Path: "/bin", HOME: "/home-placeholder", NODE_ENV: "test", NODE_OPTIONS: "--x", NODE_AUTH_TOKEN: "t", GITHUB_TOKEN: "t", EDITOR: "vi", MY_API_KEY: "k" }) },
    { PATH: "/bin", HOME: "/home-placeholder", NODE_ENV: "test", CI: "1", npm_config_yes: "false" });
  const allowed = gateEnv({ MY_API_KEY: "k", NODE_OPTIONS: "--max-old-space-size=4096", CI: "0", npm_config_yes: "true" }, ["MY_API_KEY", "NODE_OPTIONS", "CI", "npm_config_yes"]);
  assert.deepEqual([allowed["MY_API_KEY"], allowed["NODE_OPTIONS"], allowed["CI"], allowed["npm_config_yes"]], ["k", "--max-old-space-size=4096", "1", "false"]);
  const tools = { GEM_HOME: "/gems", VIRTUAL_ENV: "/venv", GOPATH: "/go", CARGO_HOME: "/cargo", LC_ALL: "C.UTF-8" };
  assert.deepEqual({ ...gateEnv({ ...tools, RUBYOPT: "-reval", PYTHONPATH: "/evil", NODE_OPTIONS: "--require x" }) }, { ...tools, CI: "1", npm_config_yes: "false" });
});
