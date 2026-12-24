// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { type Config, parseConfig } from "./config.ts";
import type { Env } from "./exec.ts";
import { basename, dirname, isDir, isFile, join, readJson, writeJson } from "./fsx.ts";
import { type Json, isObject } from "./parse.ts";
import type { Pipeline, RunResult } from "./pipeline.ts";
import { Git } from "./repo/git.ts";
import { writeReport } from "./report/render.ts";
import { isAlive } from "./state/lock.ts";
import { RunStore, newRunId } from "./state/run-store.ts";

// harness demo and the app's demo: a whole run with no model and no setup. A tiny bundled project and a scripted model
// server on 127.0.0.1 that answers each step the way a good model would: a plan of two tasks, a first edit that fails
// the check, the fix, and a review that finds nothing. Everything else is the real pipeline, so the report, the events
// and the branch are real.

export const DEMO_REQUEST = "Make price() return twice the amount, and add a total() helper in src/total.ts that adds tax using the rate in src/tax.ts.";
const MODEL = "scripted-demo";
const MARKER = "harness-demo.json";
const KEEP_SITES = 2;

/** The project's own check: an error for every line marked BROKEN, in the type checker's format. */
const CHECK = `import * as fs from "node:fs";

const bad = fs.readdirSync("src").sort().flatMap((name) =>
  fs.readFileSync(\`src/\${name}\`, "utf8").split("\\n").flatMap((line, i) =>
    line.includes("BROKEN") ? [\`src/\${name}:\${i + 1}:3 - error ts(2322): Type 'string' is not assignable to type 'number'.\`] : []));
console.log(bad.join("\\n"));
process.exitCode = bad.length > 0 ? 1 : 0;
`;
const FILES: Record<string, string> = {
  [MARKER]: '{"about": "The project vb-harness builds in its demo. Safe to delete."}\n',
  "README.md": "# Demo shop\n\nA tiny project for `harness demo`.\n",
  ".gitignore": "node_modules/\n",
  "src/price.ts": "export function price(n: number): number {\n  return n;\n}\n",
  "src/tax.ts": "export const rate = 0.2;\n",
  "tools/check.mjs": CHECK,
};
const TOTAL = `import { price } from "./price";
import { rate } from "./tax";

export function total(n: number): number {
  return price(n) * (1 + rate);
}
`;
const ACCEPT = [{ kind: "gate", gate: "check" }];
const WRONG = "  return `${n * 2}`; // BROKEN: a string, not a number";
/** The answer for each step. The first T1 edit fails the check on purpose, so the demo shows a fix round. */
const REPLIES: Record<string, Json> = {
  plan: { tasks: [
    { id: "T1", title: "Double the price", intent: "price(n) returns n * 2.", files: { modify: ["src/price.ts"] }, dependsOn: [], acceptance: ACCEPT },
    { id: "T2", title: "Add total() with tax", intent: "src/total.ts exports total(n) = price(n) * (1 + rate).", files: { create: ["src/total.ts"], read: ["src/price.ts", "src/tax.ts"] },
      dependsOn: ["T1"], acceptance: ACCEPT }], questions: [] },
  "T1 implement": { edits: [{ op: "replace", path: "src/price.ts", search: "  return n;", replace: WRONG }], notes: "Double the amount." },
  "T1 fix": { edits: [{ op: "replace", path: "src/price.ts", search: WRONG, replace: "  return n * 2;" }], notes: "Return a number." },
  "T2 implement": { edits: [{ op: "create", path: "src/total.ts", content: TOTAL }], notes: "total() on top of price() and the tax rate." },
  request: { items: [] },
  review: { summary: "A small change.", findings: [], suspicious: [] },
};
/** Steps by the opening of their system prompt. */
const STEPS = [["You plan", "plan"], ["You fix", "fix"], ["You make one small", "implement"], ["You are a careful code reviewer", "review"],
  ["You are a second, independent code reviewer", "review"], ["You compare a code change", "request"], ["You summarize", "summary"]] as const;

/** @returns the scripted model's reply to a chat request; anything but a run's own steps (the capability probe) gets "OK" */
export function demoReply(body: unknown): string {
  const messages = isObject(body) && Array.isArray(body["messages"]) ? body["messages"].filter(isObject) : [];
  const system = String(messages[0]?.["content"] ?? "");
  const user = String(messages.at(-1)?.["content"] ?? "");
  const step = STEPS.find(([opening]) => system.startsWith(opening))?.[1];
  if (step === undefined) return "OK";
  if (step === "summary") return "A source file of the demo project.";
  const task = /^(T\d+(?:R\d+)?): /m.exec(user)?.[1];
  const key = step === "implement" || step === "fix" ? `${task} ${step}` : step;
  return JSON.stringify(REPLIES[key] ?? REPLIES[key.replace(/ fix$/, " implement")] ?? REPLIES["review"]);
}

/** The scripted server, on a port the system picks. */
async function serve(): Promise<{ baseUrl: string; stop(): void }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const send = (status: number, payload: Json): void => void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    if (req.method === "GET" && req.url?.endsWith("/models")) return send(200, { object: "list", data: [{ id: MODEL }] });
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) return send(404, { error: { message: "not found" } });
    try {
      const raw = Buffer.concat(chunks).toString("utf8");
      const content = demoReply(JSON.parse(raw));
      send(200, { model: MODEL, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: Math.floor(raw.length / 4), completion_tokens: Math.floor(content.length / 4) } });
    } catch {
      send(400, { error: { message: "not JSON" } });
    }
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, stop: () => {
    server.closeAllConnections();
    server.close();
  } };
}

// The demo's check runs with the program that runs this. In the desktop app that is Electron, which acts as plain Node.js
// only when told to.
const AS_NODE: Env = process.versions["electron"] === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" };
/** The environment for anything that runs a demo's checks. */
export const demoEnv = (env: Env): Env => ({ ...env, ...AS_NODE });

export interface DemoOptions {
  /** the demo's home: its config, runs/ and the project live here, and it touches nothing else */
  dir: string;
  env: Env;
  pipelineFor: (config: Config, home: string, env: Env) => Pipeline;
  runId?: string;
  /** called with the project's folder before the run starts */
  onReady?: (site: string) => void;
  stop?: () => boolean;
}

/** Make the project, run the request on it, and mark the run so its report says a scripted model answered. */
export async function runDemo(o: DemoOptions): Promise<{ site: string; result: RunResult; store: RunStore }> {
  const server = await serve();
  try {
    // The demo's commits carry their own author, so it works before git knows who the user is.
    const identity = { GIT_AUTHOR_NAME: "vb-harness demo", GIT_AUTHOR_EMAIL: "demo@example.invalid", GIT_COMMITTER_NAME: "vb-harness demo", GIT_COMMITTER_EMAIL: "demo@example.invalid" };
    const env = { ...demoEnv(o.env), ...identity };
    const site = await makeSite(o.dir, env);
    const raw = {
      profiles: { default: { baseUrl: server.baseUrl, model: MODEL, contextTokens: 16_384, maxOutputTokens: 2000, timeoutSec: 60 } },
      stack: "demo", review: "full", gateEnvAllow: Object.keys({ ...identity, ...AS_NODE }),
      stacks: { demo: { detect: [MARKER], gates: { check: { argv: [process.execPath, "tools/check.mjs"], parser: "astro_check" } }, alwaysGates: ["check"], protectedPaths: ["tools/**", MARKER] } },
    };
    writeJson(join(o.dir, "config.json"), raw);
    o.onReady?.(site);
    const result = await o.pipelineFor(parseConfig(raw), o.dir, env).start({ repo: site, request: DEMO_REQUEST, ...(o.runId ? { runId: o.runId } : {}), stop: o.stop });
    const store = new RunStore(join(o.dir, "runs"), result.runId);
    store.updateRun({ demo: true });
    writeReport(store);
    return { site, result, store };
  } finally {
    server.stop();
  }
}

async function makeSite(dir: string, env: Env): Promise<string> {
  const site = join(dir, `site-${newRunId().slice(1)}`);
  for (const [path, text] of Object.entries(FILES)) {
    fs.mkdirSync(dirname(join(site, path)), { recursive: true });
    fs.writeFileSync(join(site, path), text);
  }
  const git = new Git({ env, cacheDir: join(dir, ".cache") });
  await git.run(["init", "-q", "-b", "main"], site);
  await git.run(["add", "-A"], site);
  await git.run(["commit", "--no-verify", "-m", "Demo project"], site);
  pruneSites(dir);
  return site;
}

/** Remove the projects of old demos: only folders this file made, never one a run still works on. */
export function pruneSites(dir: string, keep = KEEP_SITES): void {
  const old = fs.readdirSync(dir).filter((d) => /^site-\d{8}-\d{6}-[0-9a-f]{4}$/.test(d)).sort().reverse().slice(keep);
  if (old.length === 0) return;
  const runs = join(dir, "runs");
  const busy = (isDir(runs) ? fs.readdirSync(runs) : []).flatMap((id) => {
    const store = new RunStore(runs, id);
    try {
      const holder = isFile(store.lockPath) ? readJson(store.lockPath) : null;
      return isObject(holder) && typeof holder["pid"] === "number" && isAlive(holder["pid"]) ? [basename(String(store.readRun()["repo"] ?? ""))] : [];
    } catch {
      return []; // an unreadable lock belongs to no running demo
    }
  });
  for (const name of old) {
    if (busy.includes(name)) continue;
    try {
      fs.rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
      // still open in another program: the next demo removes it
    }
  }
}
