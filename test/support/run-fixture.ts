// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { type Config, parseConfig } from "../../src/config.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { type Setup, intake, observe } from "../../src/intake.ts";
import { Client } from "../../src/model/client.ts";
import { Http, type HttpLike } from "../../src/model/http.ts";
import type { Json } from "../../src/parse.ts";
import { Pipeline } from "../../src/pipeline.ts";
import { parsePlan } from "../../src/plan/plan.ts";
import { Run, type RunOutcome, type TaskOutcome } from "../../src/run.ts";
import { type RunEvent, readEvents } from "../../src/state/events.ts";
import { Records } from "../../src/state/records.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { type ChatBody, FakeLlm, type Reply, ok } from "./fake-llm.ts";
import { CAPS, NODE, git, makeRepo, withDir } from "./helpers.ts";

export const PRICE = "src/lib/price.ts";
export const TAX = "src/lib/tax.ts";
/** A type checker of its own, so tests need no packages: a line with BROKEN is an error. */
const TYPECHECK = `import * as fs from "node:fs";
const bad = [];
for (const f of fs.readdirSync("src", { recursive: true }).map((p) => "src/" + p.replaceAll("\\\\", "/")).filter((p) => p.endsWith(".ts")).sort()) {
  fs.readFileSync(f, "utf8").split("\\n").forEach((line, i) => {
    if (!line.includes("BROKEN")) return;
    const tag = /BROKEN (\\d+)/.exec(line)?.[1];
    bad.push(\`\${f}:\${i + 1}:3 - error ts(2322): \${tag ? \`Value \${tag} is not a number.\` : "Type 'string' is not assignable to type 'number'."}\`);
    if (line.includes("SYNTAX")) bad.push(\`\${f}:\${i + 1}:1 - error expected a closing tag\`); // no code, like astro's own
    if (line.includes("IMPORT")) bad.push(\`\${f}:\${i + 1}:1 - error ts(2307): Cannot find module '../wrong/tax' or its corresponding type declarations.\`);
  });
}
console.log(bad.join("\\n"));
process.exitCode = bad.length > 0 ? 1 : 0;
`;
/** A tiny Astro-like repository. */
export const FILES: Record<string, string> = {
  "package.json": '{"name": "astro-mini", "private": true}\n', "astro.config.mjs": "export default {};\n",
  [PRICE]: "export function price(n: number): number {\n  return n;\n}\n", [TAX]: "export const rate = 0.2;\n", "tools/typecheck.mjs": TYPECHECK,
};
export const DOUBLED = "export function price(n: number): number {\n  return n * 2;\n}\n";

export interface ConfigParts { gates?: Json; always?: string[]; top?: Json; stack?: Json }

export function runConfig(baseUrl: string, { gates = {}, always = [], top = {}, stack = {} }: ConfigParts = {}): Config {
  return parseConfig({
    review: "full", profiles: { default: { baseUrl, maxOutputTokens: 1000, timeoutSec: 30 } }, gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    stacks: { astro: {
      detect: ["astro.config.mjs"], alwaysGates: ["typecheck", ...always], protectedPaths: [".env*", "tools/**"],
      gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"], parser: "astro_check", costRank: 3 }, build: { argv: ["hostname"], when: "integration", costRank: 8 }, ...gates },
      ...stack } },
    ...top,
  });
}

/** A plan task in its JSON form. */
export function task(id: string, title: string, files: string[] | Json, over: Json = {}): Json {
  return { id, title, intent: `${title}.`, files: Array.isArray(files) ? { modify: files } : files, acceptance: [{ kind: "gate", gate: "typecheck" }], ...over };
}

export const editReply = (...edits: Json[]): Reply => ok(JSON.stringify({ edits, notes: "edit" }));
/** A reply holding one replace edit. */
export const replace = (path: string, search: string, text: string): Reply => editReply({ op: "replace", path, search, replace: text });
export const planReply = (tasks: Json[], questions: Json[] = []): Reply => ok(JSON.stringify({ tasks, questions }));
/** A reply that calls one tool. */
export const toolReply = (name: string, args: Json): Reply => ok("", { tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
export const finish = (summary = "Done."): Reply => toolReply("finish", { summary });

export type Script = Record<string, Reply | Reply[]>;
export const NO_FINDINGS = ok(JSON.stringify({ summary: "A change.", findings: [], suspicious: [] }));
/** Which step a request belongs to, by how its system prompt starts. Reviews find nothing unless a test scripts them. */
const STEPS: [string, string][] = [
  ["You summarize", "summary"], ["You are a careful code reviewer", "review"], ["You are a second, independent code reviewer", "review"], ["You are an independent verifier", "verify"],
  ["You are the author of the code", "challenge"], ["You check whether a documentation passage", "support"], ["You write one automated test", "confirm"], ["You compare a code change", "request"],
  ["You plan", "plan"], ["You are a careful software engineer", "agent"], ["You write acceptance tests", "tester"], ["You work out which results", "examples"], ["You work out the result of some", "examples again"], ["You investigate a code repository", "investigate"],
];
const DEFAULTS: Script = { summary: ok("A source file."), review: NO_FINDINGS, request: ok(JSON.stringify({ items: [] })), examples: ok(JSON.stringify({ examples: [] })) };

export const systemOf = (b: ChatBody): string => String(b.messages[0]?.content);
export const lastOf = (b: ChatBody): string => String(b.messages.at(-1)?.content);

/** @returns the script key of a request: one of STEPS, or "<task> implement", "<task> fix", "<task> retry" */
export function stepOf(body: ChatBody): string {
  const named = STEPS.find(([start]) => systemOf(body).startsWith(start));
  if (named !== undefined) return named[1];
  const step = lastOf(body).includes("could not be applied") ? "retry" : systemOf(body).startsWith("You fix") ? "fix" : "implement";
  return `${/^(T\d+(?:R\d+)?): /m.exec(lastOf(body))?.[1]} ${step}`;
}

/** Answers by step; a list is used in order and its last reply repeats. */
export function scripted(script: Script): (body: ChatBody) => Reply {
  const used = new Map<string, number>();
  return (body) => {
    const step = stepOf(body);
    const given = script[step] ?? DEFAULTS[step];
    if (given === undefined) throw new Error(`no reply for ${step}`);
    const list = (typeof given[0] === "number" ? [given] : given) as Reply[];
    const n = used.get(step) ?? 0;
    used.set(step, n + 1);
    return list[Math.min(n, list.length - 1)] ?? NO_FINDINGS;
  };
}

/** A client with fixed capabilities that keeps its records in the run's folder. */
export function runClient(config: Config, store: RunStore, caps = {}): Client {
  return new Client({ config, probe: async () => ({ ...CAPS, ...caps }), http: new Http(), records: new Records(store.recordsDir), env: {}, sleep: async () => {} });
}

export interface Fixture {
  tmp: string;
  repo: string;
  env: Env;
  llm: FakeLlm;
  config: Config;
}

export interface FixtureOptions extends ConfigParts { files?: Record<string, string>; script?: Script; chat?: (body: ChatBody) => Reply }

/** Run body with a committed repository and a scripted model. */
export function withFixture<T>(o: FixtureOptions, body: (f: Fixture) => Promise<T>): Promise<T> {
  return withDir(async (tmp) => {
    const { repo, env } = await makeRepo(tmp, { ...FILES, ...o.files });
    const llm = await FakeLlm.start({ chat: o.chat ?? scripted(o.script ?? {}) });
    try {
      return await body({ tmp, repo, llm, env: { ...(process.env as Env), ...env }, config: runConfig(llm.baseUrl, o) });
    } finally {
      llm.stop();
    }
  });
}

export interface Ran extends Fixture {
  outcome: RunOutcome;
  tasks: TaskOutcome[];
  store: RunStore;
  setup: Setup;
  events: RunEvent[];
  /** @returns a file of the run's worktree */
  read(path: string): string;
  /** @returns requests whose step matches */
  asked(step: string): ChatBody[];
  git(...args: string[]): Promise<string>;
}

/** Run a plan end to end, then check it. */
export function withRun(tasks: Json[], o: FixtureOptions & { request?: string }, check: (r: Ran) => void | Promise<void>): Promise<void> {
  return withFixture(o, async (f) => {
    const store = new RunStore(join(f.tmp, "runs"), "r1");
    if (o.request !== undefined) store.writeRequest(o.request);
    const setup = await intake({ config: f.config, repo: f.repo, store, env: f.env, cacheDir: join(f.tmp, ".cache") });
    const client = observe(runClient(f.config, store), setup.events);
    const outcome = await new Run({ config: f.config, client, setup, cacheDir: null }).execute(parsePlan({ tasks }));
    await check({ ...f, outcome, tasks: outcome.tasks, store, setup, events: readEvents(store.eventsPath), asked: (step) => f.llm.chats.filter((b) => stepOf(b) === step),
      read: (path) => fs.readFileSync(join(setup.worktree.root, path), "utf8"), git: (...args) => git(setup.worktree.root, f.env, ...args) });
  });
}

/** @returns a Pipeline over a fixture, with its runs in <tmp>/home */
export function pipelineFor(f: Fixture, o: { figmaHttp?: HttpLike; env?: Env } = {}): Pipeline {
  return new Pipeline({ config: f.config, home: join(f.tmp, "home"), env: { ...f.env, ...o.env }, clientFor: (store) => runClient(f.config, store), ...(o.figmaHttp ? { figmaHttp: o.figmaHttp } : {}) });
}

export function storeOf(f: Fixture, runId: string): RunStore {
  return new RunStore(join(f.tmp, "home/runs"), runId);
}

/** A check that passes when a file is there. */
export const NODE_CHECK = (path: string): Json => ({ argv: [NODE, "-e", `process.exitCode = require("node:fs").existsSync(${JSON.stringify(path)}) ? 0 : 1`] });
