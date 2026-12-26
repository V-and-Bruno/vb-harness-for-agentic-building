// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ConfigError, ParseError } from "../../src/errors.ts";
import type { ExecOptions, ExecResult } from "../../src/exec.ts";
import { Git } from "../../src/repo/git.ts";
import { App } from "../../src/ui/app.ts";
import { Publisher, type PublishRunner, deployArgv, onlineOf, pressOf, publishEnv } from "../../src/ui/publish.ts";
import { childEnv } from "../support/helpers.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeScootDir(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "vbs.json"), JSON.stringify({ name: "tidewater", mode: "static" }) + "\n");
  return root;
}

function okResult(argv: readonly string[], stdout = "", stderr = "", exitCode: number | null = 0): ExecResult {
  return { argv: [...argv], exitCode, stdout, stderr, timedOut: false, truncated: false, ms: 5, success: exitCode === 0 };
}

async function waitIdle(pub: Publisher, project: string, dir: string): Promise<ReturnType<Publisher["view"]>> {
  for (let i = 0; i < 60; i += 1) {
    const v = pub.view(project, dir);
    if (!v.busy) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pub.view(project, dir);
}

test("pressOf accepts only known structured actions and rejects bad inputs", () => {
  assert.deepEqual(pressOf({ press: "start" }), { kind: "start" });
  assert.deepEqual(pressOf({ press: "signIn" }), { kind: "signIn" });
  assert.deepEqual(pressOf({ press: "repair" }), { kind: "repair" });
  assert.deepEqual(pressOf({ press: "yes" }), { kind: "yes" });
  assert.deepEqual(pressOf({ press: "stop" }), { kind: "stop" });
  assert.deepEqual(pressOf({ press: "account", account: "0123456789abcdef0123456789abcdef" }), { kind: "account", account: "0123456789abcdef0123456789abcdef" });
  assert.deepEqual(pressOf({ press: "name", name: "  TideWater-Clay  ", same: true }), { kind: "name", name: "tidewater-clay", same: true });
  assert.deepEqual(pressOf({ press: "admin", email: " me@site.test ", password: "long-secret-password" }), { kind: "admin", email: "me@site.test", password: "long-secret-password" });

  assert.throws(() => pressOf("start"), ParseError);
  assert.throws(() => pressOf({ press: "shell" }), ParseError);
  assert.throws(() => pressOf({ press: "account", account: "not-hex" }), ParseError);
  assert.throws(() => pressOf({ press: "name", name: 42 }), ParseError);
  assert.throws(() => pressOf({ press: "admin", email: "a@b.c", password: null }), ParseError);
});

test("deployArgv builds fixed argv, requires one-time confirm for yes, and passes admin password on stdin only", () => {
  const start = deployArgv({ kind: "start" }, { account: "a".repeat(32), name: "old", same: true });
  assert.deepEqual(start.argv, ["npx", "--offline", "--no", "--", "vbs", "deploy", "--json"]);
  assert.deepEqual(start.nextKept, {});

  assert.throws(() => deployArgv({ kind: "yes" }, {}), ParseError);
  const code = "0123456789abcdef01234567";
  const confirmed = deployArgv({ kind: "yes" }, { name: "tidewater", confirm: code });
  assert.deepEqual(confirmed.argv, ["npx", "--offline", "--no", "--", "vbs", "deploy", "--json", "--name", "tidewater", "--confirm", code]);
  assert.equal("confirm" in confirmed.nextKept, false, "confirm code is single-use");

  const admin = deployArgv({ kind: "admin", email: "owner@example.com", password: "super-secret-password" }, { name: "tidewater" });
  assert.deepEqual(admin.argv, ["npx", "--offline", "--no", "--", "vbs", "deploy", "--json", "--name", "tidewater", "--admin"]);
  assert.ok(!admin.argv.join(" ").includes("super-secret-password"), "password must never enter argv");
  assert.equal(admin.input, JSON.stringify({ email: "owner@example.com", password: "super-secret-password" }));
});

test("publishEnv scrubs secrets and unsets CI while keeping npm_config_yes=false", () => {
  const env = publishEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    HTTPS_PROXY: "http://127.0.0.1:8888",
    OPENAI_API_KEY: "sk-secret",
    CLOUDFLARE_API_TOKEN: "cf-secret",
    CI: "1",
  });
  assert.equal(env["CI"], undefined);
  assert.equal(env["npm_config_yes"], "false");
  assert.equal(env["HTTPS_PROXY"], "http://127.0.0.1:8888");
  assert.equal(env["OPENAI_API_KEY"], undefined);
  assert.equal(env["CLOUDFLARE_API_TOKEN"], undefined);
});

test("onlineOf reads valid cloudflare.json and ignores non-http URLs", () => {
  const dir = makeTempDir("vbh-pub-online-");
  try {
    assert.equal(onlineOf(dir), null);
    fs.mkdirSync(path.join(dir, "context"), { recursive: true });
    fs.writeFileSync(path.join(dir, "context", "cloudflare.json"), JSON.stringify({ address: "javascript:alert(1)", at: "2026-12-26T10:00:00Z" }));
    assert.equal(onlineOf(dir), null);
    fs.writeFileSync(path.join(dir, "context", "cloudflare.json"), JSON.stringify({ address: "https://tidewater.pages.dev", at: "2026-12-26T10:00:00Z" }));
    assert.deepEqual(onlineOf(dir), { address: "https://tidewater.pages.dev", at: "2026-12-26T10:00:00Z" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Publisher drives full step flow, strips confirm code from view, validates bad names inline, and handles stop/busy/fallback", async () => {
  const dir = makeScootDir(makeTempDir("vbh-pub-flow-"));
  const calls: { argv: readonly string[]; input: string | undefined }[] = [];
  const confirmCode = "abcdef0123456789abcdef01";
  let blockResolve: (() => void) | undefined;

  const runner: PublishRunner = async (argv, opts: ExecOptions) => {
    calls.push({ argv, input: opts.input });
    const emit = (obj: Record<string, unknown>) => opts.onOutput?.(`${JSON.stringify(obj)}\n`);
    if (argv.includes("--sign-in")) {
      emit({ step: "waiting", link: "https://dash.cloudflare.com/oauth" });
      await new Promise<void>((resolve) => {
        blockResolve = resolve;
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return okResult(argv, "", "", opts.signal?.aborted ? null : 0);
    }
    if (argv.includes("--confirm")) {
      emit({ step: "working", steps: ["Building", "Uploading"], now: 0 });
      emit({ step: "working", steps: ["Building", "Uploading"], now: 1 });
      emit({ step: "admin", address: "https://tidewater.pages.dev", wrong: null });
      return okResult(argv);
    }
    if (argv.includes("--admin")) {
      emit({ step: "online", address: "https://tidewater.pages.dev", at: "2026-12-26T12:00:00Z", panel: "https://tidewater.pages.dev/admin", web: true, first: true });
      return okResult(argv);
    }
    if (argv.includes("--name")) {
      emit({ step: "yes", name: "tidewater", likely: "https://tidewater.pages.dev", web: true, pages: 1, online: null, nobody: false, confirm: confirmCode });
      return okResult(argv);
    }
    emit({ step: "name", name: "tidewater", before: "https://", after: ".pages.dev", wrong: null, taken: false });
    return okResult(argv);
  };

  try {
    const pub = new Publisher(runner);
    pub.press("tidewater", dir, { press: "start" }, childEnv());
    let view = await waitIdle(pub, "tidewater", dir);
    assert.equal(view.state?.step, "name");

    // Bad site name returns inline feedback without spawning a subprocess.
    const countBefore = calls.length;
    view = pub.press("tidewater", dir, { press: "name", name: "Bad Name!" }, childEnv());
    assert.equal(calls.length, countBefore);
    assert.equal(view.busy, false);
    assert.equal(view.state?.step, "name");
    assert.match(String(view.state?.["wrong"]), /lowercase letters/);

    // Valid name -> yes step, with confirm code kept server-side only.
    pub.press("tidewater", dir, { press: "name", name: "tidewater" }, childEnv());
    view = await waitIdle(pub, "tidewater", dir);
    assert.equal(view.state?.step, "yes");
    assert.equal("confirm" in (view.state ?? {}), false, "confirm token must not be exposed to browser");

    // Confirm yes -> admin step, passing one-time confirm code to vbs.
    pub.press("tidewater", dir, { press: "yes" }, childEnv());
    view = await waitIdle(pub, "tidewater", dir);
    assert.equal(view.state?.step, "admin");
    assert.ok(calls.at(-1)?.argv.includes(confirmCode));

    // Admin step sends password via stdin only -> online.
    pub.press("tidewater", dir, { press: "admin", email: "owner@example.com", password: "my-secret-password" }, childEnv());
    view = await waitIdle(pub, "tidewater", dir);
    assert.equal(view.state?.step, "online");
    assert.equal(view.state?.["address"], "https://tidewater.pages.dev");
    assert.equal(calls.at(-1)?.input, JSON.stringify({ email: "owner@example.com", password: "my-secret-password" }));

    // Busy refusal & stop abort during waiting step.
    pub.press("tidewater", dir, { press: "signIn" }, childEnv());
    assert.throws(() => pub.press("tidewater", dir, { press: "go" }, childEnv()), ConfigError);
    pub.press("tidewater", dir, { press: "stop" }, childEnv());
    const release = blockResolve as (() => void) | undefined;
    release?.();
    view = await waitIdle(pub, "tidewater", dir);
    assert.equal(view.state?.step, "problem");
    assert.equal(view.state?.["code"], "stopped");

    // Older vb-scoot fallback scrubs secrets from error details; generic exit and timeout get distinct codes.
    const oldPub = new Publisher(async (argv) => okResult(argv, "", "unknown option --json Authorization: Bearer secret-token-12345", 1));
    oldPub.press("tidewater", dir, { press: "start" }, childEnv());
    const oldView = await waitIdle(oldPub, "tidewater", dir);
    assert.equal(oldView.state?.step, "problem");
    assert.equal(oldView.state?.["code"], "old-scoot");
    assert.ok(!String(oldView.state?.["detail"]).includes("secret-token-12345"));

    const failPub = new Publisher(async (argv) => okResult(argv, "", "network hiccup", 1));
    failPub.press("tidewater", dir, { press: "start" }, childEnv());
    const failView = await waitIdle(failPub, "tidewater", dir);
    assert.equal(failView.state?.["code"], "unknown");

    const slowPub = new Publisher(async (argv) => ({ ...okResult(argv, "", "", null), timedOut: true }));
    slowPub.press("tidewater", dir, { press: "start" }, childEnv());
    const slowView = await waitIdle(slowPub, "tidewater", dir);
    assert.equal(slowView.state?.["code"], "slow");

    // Malformed confirm fields and secrets inside event details are stripped/scrubbed.
    const scrubPub = new Publisher(async (argv, opts) => {
      opts.onOutput?.(`${JSON.stringify({ step: "yes", name: "tidewater", confirm: "bad!", detail: "Bearer secret-token-99999" })}\n`);
      return okResult(argv);
    });
    scrubPub.press("tidewater", dir, { press: "start" }, childEnv());
    const scrubView = await waitIdle(scrubPub, "tidewater", dir);
    assert.equal("confirm" in (scrubView.state ?? {}), false);
    assert.ok(!String(scrubView.state?.["detail"]).includes("secret-token-99999"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("App /api/publish routes enforce localhost-only, Scoot-only, and detect kept vs unmerged branches", async () => {
  const home = makeTempDir("vbh-pub-app-");
  const scootRepo = makeScootDir(path.join(home, "projects", "site"));
  const plainRepo = path.join(home, "projects", "plain");
  fs.mkdirSync(plainRepo, { recursive: true });
  fs.writeFileSync(path.join(plainRepo, "index.html"), "<h1>Plain</h1>\n");

  const env = childEnv();
  const git = new Git({ env });
  for (const dir of [scootRepo, plainRepo]) {
    await git.run(["init", "-q", "-b", "main"], dir);
    await git.run(["add", "-A"], dir);
    await git.run(["commit", "--no-verify", "-m", "init"], dir);
  }
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    profiles: { default: { baseUrl: "http://127.0.0.1:19999/v1", model: "local-model" } },
    roles: { planner: "default", implementer: "default", fixer: "default", reviewer: "default", verifier: "default", summarizer: "default", rescuer: "default", tester: "default" },
  }));

  const app = new App({
    configPath: path.join(home, "config.json"),
    token: "tok",
    env,
    pipelineFor: () => { throw new Error("unused"); },
    publishRunner: async (argv, opts) => {
      opts.onOutput?.(`${JSON.stringify({ step: "account" })}\n`);
      return okResult(argv);
    },
  });

  try {
    // Projects list marks Scoot project as publishable and plain HTML as not.
    const projectsRes = await app.call({ method: "GET", path: "/api/projects", query: {}, headers: {}, body: "", remote: false });
    assert.equal(projectsRes.status, 200);
    const projects = JSON.parse(String(projectsRes.body)) as { name: string; publish: boolean }[];
    assert.equal(projects.find((p) => p.name === "site")?.publish, true);
    assert.equal(projects.find((p) => p.name === "plain")?.publish, false);

    // Remote/LAN requests are refused even at the app layer.
    const remoteGet = await app.call({ method: "GET", path: "/api/publish", query: { project: "site" }, headers: {}, body: "", remote: true });
    assert.equal(remoteGet.status, 403);
    const remotePost = await app.call({ method: "POST", path: "/api/publish/press", query: {}, headers: {}, body: JSON.stringify({ project: "site", press: "start" }), remote: true });
    assert.equal(remotePost.status, 403);

    // Non-Scoot project is refused.
    const plainRes = await app.call({ method: "GET", path: "/api/publish", query: { project: "plain" }, headers: {}, body: "", remote: false });
    assert.equal(plainRes.status, 400);

    // Scoot project publishes cleanly via mocked runner.
    const pressRes = await app.call({ method: "POST", path: "/api/publish/press", query: {}, headers: {}, body: JSON.stringify({ project: "site", press: "start" }), remote: false });
    assert.equal(pressRes.status, 200);
    let state: { busy: boolean; state: { step: string } | null } = { busy: true, state: null };
    for (let i = 0; i < 40 && state.busy; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      const pollRes = await app.call({ method: "GET", path: "/api/publish", query: { project: "site" }, headers: {}, body: "", remote: false });
      assert.equal(pollRes.status, 200);
      state = JSON.parse(String(pollRes.body));
    }
    assert.equal(state.state?.step, "account");
    // Create a fake finished run on an unmerged branch vs a branch already in HEAD to verify kept detection.
    const wtDir = path.join(home, "wt-unmerged");
    await git.run(["worktree", "add", "-b", "run/unmerged", wtDir, "HEAD"], scootRepo);
    fs.writeFileSync(path.join(wtDir, "page.txt"), "new build\n");
    await git.run(["add", "-A"], wtDir);
    await git.run(["commit", "--no-verify", "-m", "build change"], wtDir);

    const idUnmerged = "r20261226-120000-0001";
    const idMerged = "r20261226-120000-0002";
    const runUnmerged = path.join(home, "runs", idUnmerged);
    const runMerged = path.join(home, "runs", idMerged);
    fs.mkdirSync(runUnmerged, { recursive: true });
    fs.mkdirSync(runMerged, { recursive: true });
    fs.writeFileSync(path.join(runUnmerged, "run.json"), JSON.stringify({ id: idUnmerged, repo: scootRepo, worktree: wtDir, branch: "run/unmerged", status: "done" }));
    fs.writeFileSync(path.join(runMerged, "run.json"), JSON.stringify({ id: idMerged, repo: scootRepo, worktree: scootRepo, branch: "main", status: "done" }));

    const unmergedRes = await app.call({ method: "GET", path: "/api/publish", query: { project: "site", run: idUnmerged }, headers: {}, body: "", remote: false });
    assert.equal(unmergedRes.status, 200);
    const unmergedState = JSON.parse(String(unmergedRes.body)) as { kept: boolean; branch: string | null };
    assert.equal(unmergedState.kept, false);
    assert.equal(unmergedState.branch, "run/unmerged");

    const mergedRes = await app.call({ method: "GET", path: "/api/publish", query: { project: "site", run: idMerged }, headers: {}, body: "", remote: false });
    assert.equal(mergedRes.status, 200);
    const mergedState = JSON.parse(String(mergedRes.body)) as { kept: boolean; branch: string | null };
    assert.equal(mergedState.kept, true);
    assert.equal(mergedState.branch, "main");
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("App.close aborts and awaits an in-flight publish session", async () => {
  const home = makeTempDir("vbh-pub-close-");
  const scootRepo = makeScootDir(path.join(home, "projects", "site"));
  const env = childEnv();
  const git = new Git({ env });
  await git.run(["init", "-q", "-b", "main"], scootRepo);
  await git.run(["add", "-A"], scootRepo);
  await git.run(["commit", "--no-verify", "-m", "init"], scootRepo);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    profiles: { default: { baseUrl: "http://127.0.0.1:19999/v1", model: "local-model" } },
    roles: { planner: "default", implementer: "default", fixer: "default", reviewer: "default", verifier: "default", summarizer: "default", rescuer: "default", tester: "default" },
  }));

  let aborted = false;
  let finished = false;
  const app = new App({
    configPath: path.join(home, "config.json"),
    token: "tok",
    env,
    pipelineFor: () => { throw new Error("unused"); },
    publishRunner: async (argv, opts) => {
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => {
          aborted = true;
          setTimeout(() => { finished = true; resolve(); }, 25);
        }, { once: true });
      });
      return okResult(argv, "", "", null);
    },
  });

  try {
    const res = await app.call({ method: "POST", path: "/api/publish/press", query: {}, headers: {}, body: JSON.stringify({ project: "site", press: "start" }), remote: false });
    assert.equal(res.status, 200);
    await app.close();
    assert.equal(aborted, true);
    assert.equal(finished, true, "close() should wait for active publish teardown");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
