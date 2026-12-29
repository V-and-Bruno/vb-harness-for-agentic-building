// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe, test } from "node:test";
import { join, realpath } from "../../src/fsx.ts";
import { intake } from "../../src/intake.ts";
import { contentSkipReason, skipReason } from "../../src/repo/filters.ts";
import { Git, gitAllowed } from "../../src/repo/git.ts";
import { mirror } from "../../src/repo/mirror.ts";
import { OUTSIDE, PROTECTED, resolveInWorktree } from "../../src/repo/paths.ts";
import { Worktree } from "../../src/repo/worktree.ts";
import { readEvents } from "../../src/state/events.ts";
import type { Env } from "../../src/exec.ts";
import type { Json } from "../../src/parse.ts";
import { git, makeRepo, parallelTest, withDir, writeFiles } from "../support/helpers.ts";
import { FILES, NODE_CHECK, storeOf, withFixture } from "../support/run-fixture.ts";

// --- paths (I2) ---

const RULES = [".git/**", ".env*", "**/*.lock", "package-lock.json", "pnpm-lock.yaml", ".github/**"];
const withRoot = (body: (root: string, resolve: (p: unknown) => string, reason: (p: unknown) => string) => void) => withDir((tmp) => {
  const root = join(tmp, "wt");
  fs.mkdirSync(join(root, "src"), { recursive: true });
  fs.mkdirSync(join(tmp, "outside"));
  const resolve = (p: unknown): string => resolveInWorktree(root, p, RULES);
  body(root, resolve, (p) => {
    try {
      return resolve(p);
    } catch (error) {
      return (error as { reason: string }).reason;
    }
  });
});

test("paths stay inside the worktree (I2)", () => withRoot((root, resolve, reason) => {
  assert.equal(resolve("src/a.ts"), join(realpath(root), "src/a.ts"));
  assert.equal(resolve("src/../a.ts"), join(realpath(root), "a.ts"));
  assert.equal(resolve("./src\\new/deep.ts"), join(realpath(root), "src/new/deep.ts"));
  for (const p of ["../x", "src/../../x", "/etc/passwd", "C:\\Windows\\x", "c:x", "\\\\server\\share\\x", "~/x", "", "  ", "a\0b", "file.txt:stream", ".", "src/..", null]) {
    assert.equal(reason(p), OUTSIDE, JSON.stringify(p));
  }
}));

test("protected paths, git folders and Windows aliases are refused", () => withRoot((root, resolve, reason) => {
  for (const p of [".git/config", ".GIT/hooks/pre-commit", ".env", ".env.local", "yarn.lock", "packages/a/yarn.lock", ".github/workflows/ci.yml", "package-lock.json"]) assert.equal(reason(p), PROTECTED, p);
  for (const p of ["src/environment.ts", "docs/locking.md", "src/v1.2/a.ts"]) assert.ok(resolve(p));
  fs.writeFileSync(join(root, "plain.txt"), "x");
  for (const p of ["plain.txt/new.ts", "plain.txt/a/new.ts"]) assert.throws(() => resolveInWorktree(root, p), /below a file/, p);
  for (const p of [".git/HEAD", ".husky/pre-commit"]) assert.throws(() => resolveInWorktree(root, p), { name: "PathError" }, p);
  for (const [p, why] of [[".git./config", /dot or a space/], [".git /config", /dot or a space/], ["src/a.ts.", /dot or a space/], [".husky /pre-commit", /dot or a space/],
    ["GIT~1/config", /short name/], ["src/PROGRA~1/x.ts", /short name/]] as const) assert.throws(() => resolveInWorktree(root, p), why, p);
}));

test("links that lead outside are refused", (t) => withRoot((root, resolve, reason) => {
  try {
    // A junction needs no special rights on Windows.
    fs.symlinkSync(join(root, "../outside"), join(root, "escape"), "junction");
    fs.symlinkSync(join(root, "src"), join(root, "alias"), "junction");
  } catch {
    return t.skip("links are not available here");
  }
  assert.equal(reason("escape/new.ts"), OUTSIDE);
  assert.ok(resolve("alias/a.ts"), "a link inside the root is fine");
}));

// --- what is left out of prompts ---

test("generated, minified and binary files are left out", () => {
  const generated = "generated/build output";
  for (const [path, reason] of Object.entries({
    "dist/index.js": generated, "packages/a/dist/x.js": generated, "build/out.js": generated, "src/build/helper.ts": null, "assets/app.min.js": "minified", "assets/app.js.map": "minified",
    "yarn.lock": "lockfile", "Gemfile.lock": "lockfile", "db/schema.rb": "generated", "drizzle/meta/0017_snapshot.json": "generated", ".astro/types.d.ts": generated, "node_modules/x/index.js": generated,
    "public/logo.png": "binary", "src/Logo.SVG": null, ".venv/lib/site.py": generated, "venv/bin/python": generated, "pkg/__pycache__/mod.cpython-312.pyc": generated,
    ".pytest_cache/v/cache/nodeids": generated, ".mypy_cache/3.12/cache.db": "binary", ".ruff_cache/0.5/x": generated, ".bundle/config": generated, ".tox/py312/x.py": generated,
    "app/models/user.rb": null, "src/pages/index.astro": null })) assert.equal(skipReason(path), reason, path);
  const wide = "minified (very long lines)";
  assert.deepEqual([contentSkipReason("src/a.js", "x".repeat(5000)), contentSkipReason("docs/readme.md", "word ".repeat(400)), contentSkipReason("src/logo.svg", `<svg>${"M0 0 ".repeat(300)}</svg>`),
    contentSkipReason("src/big.svg", "x".repeat(5000)), contentSkipReason("src/a.dat2", "a\0b"), contentSkipReason("pnpm-lock.yaml", "ok"), contentSkipReason("src/a.js", "const a = 1;\n")],
  [wide, null, null, wide, "binary", "lockfile", null]);
});

// --- the run's own working copy (I11) ---

describe("git", () => {
  test("only listed git commands run (I4)", async () => {
    for (const a of ["status --porcelain", "diff HEAD", "add -A", "commit --no-verify -m msg", "commit --no-verify --no-gpg-sign -m msg", "reset -q HEAD --", "checkout -- .", "clean -fd",
      "rev-parse HEAD", "log --oneline", "worktree add -b harness/r1 /path/to/wt HEAD", "worktree remove --force /path/to/wt"]) assert.ok(gitAllowed(a.split(" ")), a);
    for (const a of ["push origin main", "fetch", "pull", "reset --hard", "checkout main", "clean -fdx", "config user.name x", "-c core.pager=x log", "remote add x y", "merge x",
      "worktree add /path/to/wt", "diff --output=/tmp/x", "commit -m m --amend", "commit -m m", "log --exec=x", "status ignored-path"]) assert.ok(!gitAllowed(a.split(" ")), a);
    await withDir((dir) => assert.rejects(new Git({ env: {} }).run(["push", "origin", "main"], dir), { name: "GitError" }));
  });
});

interface W { tmp: string; repo: string; env: Env; git: Git; create(id?: string): Promise<Worktree> }
const withRepo = (body: (w: W) => Promise<void>) => withDir(async (tmp) => {
  const { repo, env } = await makeRepo(tmp, { "README.md": "# fixture\n", "src/a.ts": "export const a = 1;\n", ".gitignore": "dist/\n" });
  const g = new Git({ env, cacheDir: join(tmp, "cache") });
  await body({ tmp, repo, env, git: g, create: (runId = "r1") => Worktree.create({ repo, runId, git: g, workspaces: join(tmp, "home/workspaces") }) });
});

parallelTest("a run works in its own folder and branch, and commits stay there", () => withRepo(async ({ tmp, repo, env, create }) => {
  const wt = await create();
  const head = async () => (await git(repo, env, "rev-parse", "HEAD")).trim();
  assert.deepEqual([wt.branch, wt.root, wt.baseSha, await wt.isDirty()], ["harness/r1", realpath(join(tmp, "home/workspaces/r1")), await head(), false]);
  writeFiles(wt.root, { "src/b.ts": "export const b = 2;\n" });
  const sha = await wt.commit("T1: add b\n\nGates passed: lint");
  assert.equal(sha, await wt.head());
  assert.deepEqual([sha === wt.baseSha, await head()], [false, wt.baseSha], "the user's branch did not move");
  assert.ok(!fs.existsSync(join(repo, "src/b.ts")));
  await wt.remove();
  assert.ok(!fs.existsSync(wt.root));
  assert.match(await git(repo, env, "branch", "--list", "harness/r1"), /harness\/r1/);
}));

parallelTest("a repository with changes, a plain folder and bad run ids are refused", () => withRepo(async ({ tmp, repo, git: g, create }) => {
  for (const id of ["../x", "a b", "", "-x", "a/b"]) await assert.rejects(create(id), TypeError, id);
  fs.mkdirSync(join(tmp, "plain"));
  await assert.rejects(Worktree.create({ repo: join(tmp, "plain"), runId: "r1", git: g, workspaces: join(tmp, "w") }), { name: "GitError" });
  writeFiles(repo, { "notes.txt": "untracked" });
  await assert.rejects(create(), /uncommitted changes/);
}));

parallelTest("revert goes back to the last commit, ignored files of the task included", () => withRepo(async ({ git: g, create }) => {
  const wt = await create();
  writeFiles(wt.root, { "src/a.ts": "changed", "src/new/c.ts": "new", "dist/out.js": "ignored but created by the task" });
  fs.rmSync(join(wt.root, "README.md"));
  await wt.revert(["dist/out.js"]);
  assert.equal(fs.readFileSync(join(wt.root, "src/a.ts"), "utf8"), "export const a = 1;\n");
  assert.deepEqual(["README.md", "src/new/c.ts", "dist/out.js"].map((p) => fs.existsSync(join(wt.root, p))), [true, false, false]);
  writeFiles(wt.root, { "src/a.ts": "staged change" });
  await g.run(["add", "-A"], wt.root);
  await wt.revert();
  assert.equal(await wt.isDirty(), false);
}));

parallelTest("a patch has changed and new files", () => withRepo(async ({ create }) => {
  const wt = await create();
  writeFiles(wt.root, { "src/a.ts": "export const a = 2;\n", "src/new file.ts": "export const n = 3;\n", "src/no_nl.ts": "no newline", "src/bin.dat": "a\0b" });
  const patch = await wt.patch();
  for (const part of ["-export const a = 1;", "+export const a = 2;", "+export const n = 3;", "new file mode", "\\ No newline at end of file", "Binary files /dev/null and b/src/bin.dat differ"]) assert.ok(patch.includes(part), part);
}));

// Hooks are code from the repository, or from a model's edit, that git would run outside the checks (I3).
parallelTest("no git hook runs", () => withRepo(async ({ tmp, repo, env, create }) => {
  const marker = join(tmp, "hook-ran");
  const hook = `#!/bin/sh\necho ran > '${marker}'\n`;
  const names = ["pre-commit", "post-checkout", "commit-msg"];
  writeFiles(repo, Object.fromEntries(names.flatMap((n) => [[`.husky/${n}`, hook], [`.git/hooks/${n}`, hook]])));
  for (const n of names) for (const d of [".husky", ".git/hooks"]) fs.chmodSync(join(repo, d, n), 0o755);
  await git(repo, env, "add", "-A");
  await git(repo, env, "commit", "-q", "--no-verify", "-m", "husky");
  await git(repo, env, "config", "core.hooksPath", ".husky");
  fs.rmSync(marker, { force: true }); // the fixture's own git calls may run hooks
  const wt = await create();
  writeFiles(wt.root, { "src/b.ts": "export const b = 2;\n" });
  await wt.commit("T1: add b");
  await wt.revert();
  assert.ok(!fs.existsSync(marker), "a git hook ran");
  assert.deepEqual(fs.readdirSync(join(tmp, "cache/no-hooks")), []);
}));

// --- dependencies ---

test("dependencies are mirrored, without tool caches, and never over what is there", () => withDir(async (tmp) => {
  const from = join(tmp, "repo/node_modules");
  writeFiles(from, { "astro/bin/astro.mjs": "run()", ".package-lock.json": "{}", ".vite/deps/chunk.js": "cache" });
  const to = join(tmp, "wt/node_modules");
  assert.deepEqual(await mirror(from, to), { files: 2, skipped: [] });
  assert.ok(!fs.existsSync(join(to, ".vite")));
  assert.equal(fs.readFileSync(join(to, "astro/bin/astro.mjs"), "utf8"), "run()");
  assert.deepEqual([await mirror(from, to), await mirror(join(tmp, "missing"), join(tmp, "x"))], [null, null]);
  fs.mkdirSync(join(tmp, "partial/node_modules"), { recursive: true });
  assert.deepEqual(await mirror(from, join(tmp, "partial/node_modules")), { files: 2, skipped: [] }, "an empty folder is filled");
  const linked = join(tmp, "wt2/node_modules");
  fs.mkdirSync(join(tmp, "wt2"), { recursive: true });
  fs.symlinkSync(from, linked, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await mirror(linked, join(tmp, "wt3/node_modules")), { files: 2, skipped: [] }, "a linked dependency folder is mirrored");
}));

const DEPS: { stack: Json; files: Record<string, string> } = { stack: { dependencyDirs: ["node_modules"] }, files: { ".gitignore": "node_modules/\n" } };

parallelTest("a run's checks see the project's dependencies", () => withFixture({ stack: { ...DEPS.stack, gates: { typecheck: NODE_CHECK("node_modules/tool/index.js") } }, files: DEPS.files }, async (f) => {
  writeFiles(f.repo, { "node_modules/tool/index.js": "module.exports = 1;\n" });
  const store = storeOf(f, "m1");
  const setup = await intake({ config: f.config, repo: f.repo, store, env: f.env, cacheDir: join(f.tmp, ".cache") });
  assert.equal(setup.baseline.get("typecheck")?.status, "passed");
  assert.equal(await setup.worktree.isDirty(), false);
  assert.ok(readEvents(store.eventsPath).some((e) => e.subject === "node_modules" && e.detail === "1 files linked into the worktree"));
}));

parallelTest("a run stops at the start when dependencies are missing, and names every problem", () => withFixture({ ...DEPS, files: { ...DEPS.files, "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" } }, async (f) => {
  const start = () => intake({ config: f.config, repo: f.repo, store: storeOf(f, "m3"), env: f.env, cacheDir: join(f.tmp, ".cache") });
  await assert.rejects(start(), (e: Error) => e.name === "ConfigError" && /^node_modules is missing in .+: the project's dependencies are not installed/.test(e.message) &&
    e.message.includes("Run `pnpm install` there, then start the run again"));
  assert.ok(!fs.existsSync(join(f.tmp, "home/workspaces/m3")));
  writeFiles(f.repo, { "notes.txt": "uncommitted" });
  await assert.rejects(start(), (e: Error) => /uncommitted changes/.test(e.message) && /node_modules is missing/.test(e.message));
  assert.ok(FILES[".gitignore"] === undefined);
}));

test("a commit works on a computer where git was never told a name, and never replaces one it was", () => withDir(async (tmp) => {
  const base = { ...process.env, HOME: tmp, USERPROFILE: tmp, GIT_CONFIG_GLOBAL: join(tmp, "none"), GIT_CONFIG_NOSYSTEM: "1", USERNAME: "Ada B" };
  const config = (entries: Record<string, string>): Record<string, string> => Object.fromEntries([["GIT_CONFIG_COUNT", String(Object.keys(entries).length)],
    ...Object.entries(entries).flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])]);
  const author = async (dir: string, entries: Record<string, string>): Promise<string> => {
    const git = new Git({ env: { ...base, ...config({ "user.useConfigOnly": "true", ...entries }) } });
    const at = join(tmp, dir);
    fs.mkdirSync(at);
    fs.writeFileSync(join(at, "a.txt"), "a");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "--no-verify", "-m", "One"]]) await git.run(args, at);
    return (await git.run(["log", "-1", "--format=%an <%ae>"], at)).trim();
  };
  assert.equal(await author("unnamed", {}), "Ada B <Ada.B@localhost>");
  assert.equal(await author("named", { "user.name": "Grace", "user.email": "grace@example.invalid" }), "Grace <grace@example.invalid>");
}));

test("a file as the last commit has it: changed, unchanged, new, and with brackets in its name", () => withDir(async (tmp) => {
  const { repo, env } = await makeRepo(tmp, { "a.js": "one\n\ntwo\n", "[id].js": "id\n", "i.js": "i\n" });
  const worktree = await Worktree.create({ repo, runId: "r1", git: new Git({ env }), workspaces: join(tmp, "workspaces") });
  fs.writeFileSync(join(worktree.root, "a.js"), "one\nthree\n");
  fs.writeFileSync(join(worktree.root, "new.js"), "new\n");
  fs.writeFileSync(join(worktree.root, "i.js"), "changed\n");
  const text = async (rel: string) => (await worktree.committed(rel))?.trimEnd() ?? null;
  assert.deepEqual([await text("a.js"), await text("[id].js"), await text("i.js"), await text("new.js")], ["one\n\ntwo", "id", "i", null]);
}));
