// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as http from "node:http";
import type { Config } from "../../src/config.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { Pipeline } from "../../src/pipeline.ts";
import { App, type AppOptions } from "../../src/ui/app.ts";
import type { EventSink } from "../../src/ui/http.ts";
import { Server } from "../../src/ui/server.ts";
import type { Reply as ModelReply } from "./fake-llm.ts";
import { runClient } from "./run-fixture.ts";

export const TOKEN = "a".repeat(64);

export interface UiReply { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }

/** Plain HTTP, so tests control every header. */
export function request(port: number, method: string, path: string, o: { headers?: Record<string, string>; body?: unknown } = {}): Promise<UiReply> {
  return new Promise((done, fail) => {
    const payload = o.body === undefined ? "" : JSON.stringify(o.body);
    const headers = { Host: `127.0.0.1:${port}`, ...(payload === "" ? {} : { "Content-Length": String(Buffer.byteLength(payload)) }), ...o.headers };
    http.request({ host: "127.0.0.1", port, method, path, headers }, async (res) => {
      const chunks: Buffer[] = [];
      for await (const c of res) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks).toString();
      done({ status: res.statusCode ?? 0, headers: res.headers, body, get json() { return JSON.parse(body); } });
    }).once("error", fail).end(payload);
  });
}

/** @returns [event, data] pairs of a stream */
export function eventsIn(body: string): [name: string, data: any][] {
  return body.split("\n\n").flatMap((block) => {
    const name = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    return name !== undefined && data !== undefined ? [[name, JSON.parse(data)] as [string, any]] : [];
  });
}

/** Collects what a stream sends. */
export class Recorder implements EventSink {
  readonly closed = false;
  readonly sent: [name: string, data: any, id?: number][] = [];
  event(name: string, data: unknown, id?: number): void { this.sent.push(id === undefined ? [name, data] : [name, data, id]); }
}

/** A streamed chat reply; deltas are the pieces the model sends. */
export function streamed(deltas: Json[], finish = "stop"): ModelReply {
  const event = (choice: Json): string => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
  return [200, `${deltas.map((delta) => event({ delta })).join("")}${event({ delta: {}, finish_reason: finish })}data: [DONE]\n\n`];
}

export interface Ui {
  home: string;
  port: number;
  app: App;
  get(path: string, headers?: Record<string, string>): Promise<UiReply>;
  post(path: string, body?: unknown): Promise<UiReply>;
  /** a POST without the token */
  bare(path: string, body?: unknown): Promise<UiReply>;
  events(path: string): Promise<[string, any][]>;
  config(): any;
}

const NOWHERE = { lmstudio: "http://127.0.0.1:9/v1", ollama: "http://127.0.0.1:9" };

/** Run body against the app in <tmp>/home; no provider of this machine is ever asked. */
export async function withUi(tmp: string, o: { config?: unknown; env?: Env; detect?: AppOptions["detect"]; assistantsFile?: string; now?: () => Date; installDir?: string; fetcher?: AppOptions["fetcher"] }, body: (ui: Ui) => Promise<void>): Promise<void> {
  const home = join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  const configPath = join(home, "config.json");
  if (o.config !== undefined) fs.writeFileSync(configPath, JSON.stringify(o.config));
  const env = o.env ?? (process.env as Env);
  const pipelineFor = (config: Config, dir: string, runEnv: Env): Pipeline => new Pipeline({ config, home: dir, env: runEnv, clientFor: (store) => runClient(config, store) });
  const app = new App({ configPath, token: TOKEN, env: { ...env }, pipelineFor, detect: { clis: {}, urls: NOWHERE, ...o.detect }, ...(o.assistantsFile === undefined ? {} : { assistantsFile: o.assistantsFile }), ...(o.now === undefined ? {} : { now: o.now }), ...(o.installDir === undefined ? {} : { installDir: o.installDir }), ...(o.fetcher === undefined ? {} : { fetcher: o.fetcher }) });
  const server = await Server.start({ app, token: TOKEN }, 0);
  const { port } = server;
  const origin = { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" };
  try {
    await body({
      home, port, app,
      get: (path, headers = {}) => request(port, "GET", path, { headers }),
      post: (path, data = {}) => request(port, "POST", path, { headers: { ...origin, "X-Harness-Token": TOKEN }, body: data }),
      bare: (path, data = {}) => request(port, "POST", path, { headers: origin, body: data }),
      events: async (path) => eventsIn((await request(port, "GET", path)).body),
      config: () => JSON.parse(fs.readFileSync(configPath, "utf8")),
    });
  } finally {
    await Promise.all([server.stop(), app.close()]);
  }
}

/** A raw config with one profile and no probing guesses. */
export function rawConfig(baseUrl: string, profile: Json = {}, top: Json = {}): Json {
  return { profiles: { default: { baseUrl, model: "test-model", maxOutputTokens: 1000, timeoutSec: 30, contextTokens: 16384, structuredOutput: "prompt", toolCalls: "none", thinking: { control: "none" }, ...profile } }, ...top };
}
