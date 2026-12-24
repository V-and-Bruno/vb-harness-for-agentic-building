// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as net from "node:net";
import { ConfigError } from "../errors.ts";
import * as exec from "../exec.ts";
import { serveFolder } from "./static-files.ts";

const MAX = 3;
const HOST = "127.0.0.1";
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export interface PreviewView { key: string; label: string; url: string; alive: boolean; ready: boolean; output: string }
/** A dev server that runs until it is stopped. */
export interface DevServer { readonly alive: boolean; readonly output: string; stop(): Promise<void> }
/** argv null: a plain website without a dev server, shown as it is. */
export interface PreviewStart { argv: readonly string[] | null; cwd: string; env: exec.Env; label: string }
type Starter = (argv: readonly string[], options: { cwd: string; env: exec.Env }) => Promise<DevServer>;

const startServer: Starter = (argv, options) => exec.start(argv, options);

/**
 * Preview: a project's own dev server (the stack's "preview" argv), on a free port on 127.0.0.1, for the project or for
 * what a build made. The command comes from config only; the port is its one placeholder. A plain website needs none. Only the computer running the
 * harness can start one, and every preview stops with the app.
 */
export class Previews {
  readonly #starter: Starter;
  readonly #freePort: () => Promise<number>;
  readonly #running = new Map<string, { server: DevServer; port: number; label: string }>();

  constructor(starter: Starter = startServer, port: () => Promise<number> = freePort) {
    this.#starter = starter;
    this.#freePort = port;
  }

  /** @param key what is previewed, "project:<name>" or "run:<id>"; a running one is reused. @throws ConfigError when too many run */
  async start(key: string, { argv, cwd, env, label }: PreviewStart): Promise<PreviewView> {
    if (this.#running.get(key)?.server.alive !== true) {
      this.#running.delete(key);
      if (this.#running.size >= MAX) throw new ConfigError(`${MAX} previews are running already: stop one first`);
      const port = await this.#freePort();
      const server = argv === null ? await serveFolder(cwd, port) : await this.#starter(argv.map((a) => (a === "{port}" ? String(port) : a)), { cwd, env });
      this.#running.set(key, { server, port, label });
    }
    return this.#view(key);
  }

  /** @returns whether one was running */
  async stop(key: string): Promise<boolean> {
    const entry = this.#running.get(key);
    this.#running.delete(key);
    await entry?.server.stop();
    return entry !== undefined;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((k) => this.stop(k)));
  }

  list(): Promise<PreviewView[]> {
    return Promise.all([...this.#running.keys()].map((k) => this.#view(k)));
  }

  async #view(key: string): Promise<PreviewView> {
    const entry = this.#running.get(key);
    if (entry === undefined) return { key, label: "", url: "", alive: false, ready: false, output: "" };
    const { server, port, label } = entry;
    return { key, label, url: `http://${HOST}:${port}/`, alive: server.alive, ready: server.alive && await answers(port),
      output: server.output.replace(ANSI, "").trimEnd().split("\n").slice(-12).join("\n") };
  }
}

// A port nothing listens on right now.
function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = net.createServer().once("error", fail).listen(0, HOST, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ port, host: HOST, timeout: 300 });
    const finish = (up: boolean): void => {
      socket.destroy();
      done(up);
    };
    socket.once("connect", () => finish(true)).once("error", () => finish(false)).once("timeout", () => finish(false));
  });
}
