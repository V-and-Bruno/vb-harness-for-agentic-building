// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { ConfigError, ParseError } from "../../src/errors.ts";
import * as exec from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { HARNESS_BRANCH, keepBranch } from "../../src/ui/keep.ts";
import { App } from "../../src/ui/app.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";

const env = { ...process.env } as exec.Env;
const git = (cwd: string, ...args: string[]) => exec.run(["git", ...args], { cwd, env });

async function initRepo(dir: string): Promise<void> {
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  fs.writeFileSync(join(dir, "index.html"), "<h1>Hello</h1>\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-q", "-m", "initial");
}

test("keepBranch: rejects non-harness branch names and dirty checkouts, merges clean harness branch", () => withDir(async (dir) => {
  await initRepo(dir);
  assert.equal(HARNESS_BRANCH.test("harness/r20261226-120000-abcd"), true);
  assert.equal(HARNESS_BRANCH.test("main"), false);
  assert.equal(HARNESS_BRANCH.test("harness/../../bad"), false);

  await assert.rejects(() => keepBranch(dir, "main", env), ParseError);
  await assert.rejects(() => keepBranch(dir, "--exec=evil", env), ParseError);

  const branch = "harness/r20261226-120000-abcd";
  await git(dir, "checkout", "-q", "-b", branch);
  fs.writeFileSync(join(dir, "index.html"), "<h1>Updated</h1>\n");
  await git(dir, "commit", "-q", "-am", "build update");
  await git(dir, "checkout", "-q", "main");

  // Dirty checkout is refused so user edits are never clobbered.
  fs.writeFileSync(join(dir, "scratch.txt"), "unsaved\n");
  await assert.rejects(() => keepBranch(dir, branch, env), (e: Error) => e instanceof ConfigError && /unsaved changes/.test(e.message));
  fs.unlinkSync(join(dir, "scratch.txt"));

  // Clean checkout merges cleanly.
  const kept = await keepBranch(dir, branch, env);
  assert.equal(kept.kept, true);
  assert.equal(kept.alreadyKept, false);
  assert.match(fs.readFileSync(join(dir, "index.html"), "utf8"), /Updated/);

  // Re-running is idempotent.
  const again = await keepBranch(dir, branch, env);
  assert.equal(again.alreadyKept, true);

  // Merge conflict aborts cleanly so the checkout is never left mid-merge.
  const conflictBranch = "harness/r20261226-120100-cafe";
  await git(dir, "checkout", "-q", "-b", conflictBranch);
  fs.writeFileSync(join(dir, "index.html"), "<h1>From build</h1>\n");
  await git(dir, "commit", "-q", "-am", "build edit");
  await git(dir, "checkout", "-q", "main");
  fs.writeFileSync(join(dir, "index.html"), "<h1>From main</h1>\n");
  await git(dir, "commit", "-q", "-am", "main edit");
  await assert.rejects(() => keepBranch(dir, conflictBranch, env), ConfigError);
  const st = await git(dir, "status", "--porcelain");
  assert.equal(st.stdout.trim(), "", "checkout must remain clean after aborted conflict");
}));

test("POST /api/runs/:id/keep: requires confirmation and rejects remote/LAN requests", () => withDir(async (dir) => {
  const cfg = join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({
    profiles: { local: { baseUrl: "http://127.0.0.1:19999/v1", model: "demo" } },
    roles: { planner: "local", implementer: "local", fixer: "local", reviewer: "local", verifier: "local", summarizer: "local", rescuer: "local", tester: "local" },
  }));
  const app = new App({ configPath: cfg, token: "tok", env: { PATH: "" }, pipelineFor: () => { throw new Error("unused"); } });
  try {
    const remote = await app.call({ method: "POST", path: "/api/runs/r20261226-120000-abcd/keep", query: {}, headers: {}, body: JSON.stringify({ confirm: true }), remote: true });
    assert.equal(remote.status, 403);
    const noConfirm = await app.call({ method: "POST", path: "/api/runs/r20261226-120000-abcd/keep", query: {}, headers: {}, body: JSON.stringify({}), remote: false });
    assert.equal(noConfirm.status, 400);
  } finally {
    await app.close();
  }
}));
