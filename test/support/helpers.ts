// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Config, parseConfig } from "../../src/config.ts";
import * as exec from "../../src/exec.ts";
import type { Env } from "../../src/exec.ts";
import { dirname, join, realpath, slash } from "../../src/fsx.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { Log } from "../../src/log.ts";
import { Client, type ClientOptions } from "../../src/model/client.ts";
import { Http } from "../../src/model/http.ts";
import type { Capabilities } from "../../src/model/probe.ts";
import type { Json } from "../../src/parse.ts";
import { Records } from "../../src/state/records.ts";

export const ROOT = slash(fileURLToPath(new URL("../..", import.meta.url))).replace(/\/$/, "");
export const NODE = process.execPath;

/** Run body with a new temporary folder (real path), removed afterwards. */
export async function withDir<T>(body: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = realpath(fs.mkdtempSync(join(os.tmpdir(), "harness-test-")));
  try {
    return await body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** A minimal environment for test subprocesses. */
export function childEnv(extra: Env = {}): Env {
  const keys = ["PATH", "PATHEXT", "SystemRoot", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL"];
  const env: Env = {};
  for (const k of keys) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return { ...env, ...extra };
}

/** The gate environment for git in tests, with the user's global and system git config ignored. */
export function gitEnv(dir: string): Env {
  const empty = join(dir, "empty.gitconfig");
  if (!fs.existsSync(empty)) fs.writeFileSync(empty, "");
  return { ...gateEnv(process.env), GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1" };
}

/** @returns stdout. @throws when git fails */
export async function git(dir: string, env: Env, ...args: string[]): Promise<string> {
  const r = await exec.run(["git", ...args], { cwd: dir, env, timeoutSec: 60 });
  if (!r.success) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** Write files (relative path -> content) below dir. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
    fs.writeFileSync(join(dir, path), content, path.includes("/.bin/") ? { mode: 0o755 } : {});
  }
}

/** Committed repositories by content: a test copies one instead of running git three times. */
const templates = new Map<string, Promise<string>>();

/** A committed fixture repository at <parent>/repo. */
export async function makeRepo(parent: string, files: Record<string, string> = { "README.md": "# fixture\n" }): Promise<{ repo: string; env: Env }> {
  const key = JSON.stringify(files);
  const template = templates.get(key) ?? makeTemplate(files);
  templates.set(key, template);
  const repo = join(parent, "repo");
  fs.cpSync(await template, repo, { recursive: true, preserveTimestamps: true });
  return { repo, env: gitEnv(parent) };
}

async function makeTemplate(files: Record<string, string>): Promise<string> {
  const parent = realpath(fs.mkdtempSync(join(os.tmpdir(), "harness-template-")));
  process.once("exit", () => fs.rmSync(parent, { recursive: true, force: true }));
  const repo = join(parent, "repo");
  fs.mkdirSync(repo);
  const env = gitEnv(parent);
  await git(repo, env, "init", "-q", "-b", "main");
  fs.appendFileSync(join(repo, ".git/config"),
    "[user]\n\tname = Harness Test\n\temail = test@example.invalid\n[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n");
  writeFiles(repo, files);
  await git(repo, env, "add", "-A");
  await git(repo, env, "commit", "-q", "-m", "init");
  return repo;
}

let waiting: { name: string; body: () => unknown }[] = [];
/**
 * Like test(), for tests that mostly wait for other programs: a file's tests run a few at a time. Each has its own
 * folder and server, so they do not depend on each other.
 */
export function parallelTest(name: string, body: () => unknown): void {
  if (waiting.length === 0) {
    queueMicrotask(() => {
      const tests = waiting;
      waiting = [];
      void describe("in parallel", { concurrency: 3 }, () => tests.forEach((t) => void test(t.name, async () => void (await t.body()))));
    });
  }
  waiting.push({ name, body });
}

/** Collects the lines a command prints. */
export class Sink {
  text = "";
  readonly line = (text = ""): void => {
    this.text += `${text}\n`;
  };
}

/** Capabilities a test client starts with. */
export const CAPS: Capabilities = {
  modelId: "test-model", contextTokens: 16_384, contextSource: "models", structuredOutput: "json_schema", toolCalls: "native",
  thinkingControl: "chat_template_kwargs", reasoning: "separate", promptTps: null, genTps: null, continuation: "none", images: "none", streamUsage: "none",
};

/** A config with one "default" profile behind every role. */
export function testConfig(baseUrl: string, profile: Json = {}): Config {
  return parseConfig({ profiles: { default: { baseUrl, ...profile } } });
}

/** A client with fixed capabilities (no probing) that records and logs under dir and never waits. */
export function testClient(baseUrl: string, dir: string, o: { caps?: Partial<Capabilities>; profile?: Json; env?: Env } & Partial<ClientOptions> = {}): Client {
  const { caps, profile, env = {}, ...rest } = o;
  return new Client({
    config: testConfig(baseUrl, profile), probe: async () => ({ ...CAPS, ...caps }), http: new Http({ connectTimeoutSec: 2 }), env,
    records: new Records(join(dir, "records")), log: new Log(join(dir, "logs")), sleep: async () => {}, ...rest,
  });
}
