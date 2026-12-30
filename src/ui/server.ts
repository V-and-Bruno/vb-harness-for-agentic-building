// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { ConfigError, codeOf, messageOf } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
import { BadRequest, type Reply, type Request, errorReply, jsonReply, readRequest, textReply, writeReply } from "./http.ts";
import { Lan, NO_ADDRESS, SESSION_COOKIE, privateAddresses, sameSecret } from "./lan.ts";

export const HOST = "127.0.0.1";
export const PUBLIC_DIR = fileURLToPath(new URL("public/", import.meta.url));
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; " +
  "img-src 'self' data:; frame-src 'self' http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const SECURITY = {
  "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
};
/** What a paired device may POST: chats, replies, builds, answers, notes, stop and resume, the demo. */
const LAN_POST = [/^\/api\/chats$/, /^\/api\/chats\/[\w-]+\/(?:rename|delete|archive|model|send|compact|clear)$/, /^\/api\/streams\/[0-9a-f]{16}\/stop$/,
  /^\/api\/runs\/[\w-]+\/(?:answer|stop|note|resume)$/, /^\/api\/demo$/];
/** What it may not even read: model servers, settings, the setup check, and a project's code. */
const LAN_GET_DENIED = /^\/api\/(?:(?:providers|assistants|limits|connections|settings|config|doctor|lan|previews|import|taskmaster|reminders|progress|collection|design|publish|addons|addon-tools)(?:\/|$)|runs\/[^/]+\/(?:changes|files?|still)$)/;
/** What an unpaired device may load: the pairing page and what it needs. */
const PAIRING_FILES = ["/pair.js", "/app.css", "/theme.css", "/favicon.svg", "/logo.svg", "/fonts/InterVariable.woff2",
  "/app.webmanifest", "/icon-small.png", "/icon-large.png", "/icon-touch.png"];
const MAX_CONNECTIONS = 64;
const ONLY_HERE = "only on the computer running the harness";

export interface AppLike { call(request: Request): Promise<Reply>; readonly look?: string }
export interface ServerOptions { app: AppLike; token: string; log?: (message: string) => void; lan?: Lan | null; listenLan?: boolean }

/**
 * The local app's server (DESIGN.md 11.3, I15): bound to 127.0.0.1; requests for another Host are refused (DNS rebinding);
 * every POST needs the per-start token and the app's own Origin; no CORS headers; a strict CSP on every reply.
 *
 * LAN mode adds a second listener on this computer's private address. A device there must pair before it gets anything but
 * the pairing page. It may chat and run builds, but never run model-server commands, add projects, read or edit code or
 * change settings: those requests are refused before the app sees them.
 */
export class Server {
  readonly #o: ServerOptions;
  readonly #local: http.Server;
  #lanServer: http.Server | null = null;
  #lan: Lan | null;

  private constructor(options: ServerOptions) {
    this.#o = options;
    this.#lan = options.lan ?? null;
    this.#local = this.#listener("local");
  }

  /** Listen. @param port 0 picks a free one. @throws the system's error when the port is taken */
  static async start(options: ServerOptions, port = 4567): Promise<Server> {
    const server = new Server(options);
    await listen(server.#local, port, HOST);
    if (server.#lan !== null) {
      server.#lan.port = server.port;
      try {
        await server.#openLan(server.#lan);
      } catch (error) {
        await server.stop();
        throw error;
      }
    }
    return server;
  }

  get port(): number { return (this.#local.address() as AddressInfo).port; }
  /** e.g. http://127.0.0.1:4567/ */
  get url(): string { return `http://${HOST}:${this.port}/`; }
  get lan(): Lan | null { return this.#lan; }

  async stop(): Promise<void> {
    await Promise.all([close(this.#local), this.#stopLan()]);
  }

  /** The I15 checks, then the app. @param via which listener the request came in on */
  async respond(request: Request, via: "local" | "lan" = "local"): Promise<Reply> {
    if (via === "lan") return this.#respondLan(request);
    const hosts = [`${HOST}:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`];
    if (!hosts.includes(request.headers["host"]?.toLowerCase() ?? "")) return errorReply(421, "unknown host");
    return this.#refusal(request, hosts) ?? await this.#lanControls(request) ?? this.#o.app.call(request);
  }

  // What every state-changing request needs, on both listeners.
  #refusal(request: Request, hosts: readonly string[]): Reply | null {
    if (request.method === "GET") return null;
    if (request.method !== "POST") return errorReply(405, "method not allowed");
    if (!sameSecret(request.headers["x-harness-token"], this.#o.token)) return errorReply(403, "missing or wrong token");
    return badOrigin(request, hosts);
  }

  async #respondLan(request: Request): Promise<Reply> {
    const lan = this.#lan;
    const { method, path, headers } = request;
    if (lan === null || !lan.on) return errorReply(403, "LAN mode is off");
    if (headers["host"]?.toLowerCase() !== lan.host) return errorReply(421, "unknown host");
    if (method === "POST" && path === "/api/lan/pair") return pair(request, lan);
    const paired = lan.isPaired(headers["cookie"]);
    if (method === "GET") {
      if (!paired && path === "/") return textReply(page("pair.html").replace("{{MODE}}", this.#o.app.look ?? "system"), "text/html; charset=utf-8");
      if (path === "/pair.js") return textReply(page("pair.js"), "text/javascript; charset=utf-8");
      if (!paired && !PAIRING_FILES.includes(path)) return errorReply(401, "pair this device first");
      return LAN_GET_DENIED.test(path) ? errorReply(403, ONLY_HERE) : this.#o.app.call({ ...request, remote: true });
    }
    if (method === "POST" && !paired) return errorReply(401, "pair this device first");
    const refused = this.#refusal(request, [lan.host]);
    if (refused !== null) return refused;
    if (!LAN_POST.some((re) => re.test(path))) return errorReply(403, ONLY_HERE);
    // Chat on a paired device talks; it does not read the computer's project files.
    if ("reads" in objectIn(request.body)) return errorReply(403, `reading a project's files is ${ONLY_HERE}`);
    return this.#o.app.call({ ...request, remote: true });
  }

  // The computer's own LAN controls; the caller has already checked Host, token and Origin.
  async #lanControls({ method, path, body }: Request): Promise<Reply | null> {
    const view = (): Reply => jsonReply(this.#lan?.on ? this.#lan.view() : { on: false });
    if (path === "/api/lan" && method === "GET") return view();
    if (method !== "POST" || !path.startsWith("/api/lan/")) return null;
    switch (path) {
      case "/api/lan/start": return this.#lan?.on ? view() : await this.#startLan(objectIn(body)["ip"]) ?? view();
      case "/api/lan/stop":
        await this.#stopLan();
        return view();
      case "/api/lan/code":
        if (!this.#lan?.on) return errorReply(409, "LAN mode is off");
        this.#lan.renewCode();
        return view();
      default: return null;
    }
  }

  // @returns why it cannot start, or null
  async #startLan(chosen: unknown): Promise<Reply | null> {
    const ip = typeof chosen === "string" && chosen.trim() !== "" ? chosen.trim() : privateAddresses()[0];
    if (ip === undefined) return errorReply(400, NO_ADDRESS);
    try {
      const lan = new Lan(ip, this.port);
      await this.#openLan(lan);
      this.#lan = lan;
      return null;
    } catch (error) {
      if (error instanceof ConfigError) return errorReply(400, error.message);
      if (codeOf(error) !== undefined) return errorReply(400, `cannot listen on ${ip}:${this.port} (${codeOf(error)})`);
      throw error;
    }
  }

  async #openLan(lan: Lan): Promise<void> {
    if (this.#o.listenLan === false) return;
    const server = this.#listener("lan");
    await listen(server, lan.port, lan.ip);
    this.#lanServer = server;
  }

  async #stopLan(): Promise<void> {
    this.#lan?.stop();
    if (this.#lanServer !== null) await close(this.#lanServer);
    this.#lanServer = null;
  }

  #listener(via: "local" | "lan"): http.Server {
    const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 16 * 1024 }, (req, res) => void this.#handle(req, res, via));
    server.maxConnections = MAX_CONNECTIONS;
    return server;
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse, via: "local" | "lan"): Promise<void> {
    let reply: Reply;
    try {
      reply = await this.respond(await readRequest(req), via);
    } catch (error) {
      if (!(error instanceof BadRequest)) this.#o.log?.(`ui: ${messageOf(error)}`);
      reply = error instanceof BadRequest ? errorReply(error.status, error.message) : errorReply(500, "internal error");
    }
    try {
      await writeReply(res, reply, SECURITY);
    } catch (error) {
      this.#o.log?.(`ui: ${messageOf(error)}`);
      res.destroy();
    }
  }
}

// POST /api/lan/pair {"code": "123456"} from the pairing page: same Origin and a JSON body; there is no token yet.
function pair(request: Request, lan: Lan): Reply {
  const refused = badOrigin(request, [lan.host]);
  if (refused !== null) return refused;
  try {
    const session = lan.pair(objectIn(request.body)["code"]);
    const reply = jsonReply({ paired: true });
    return { ...reply, headers: { ...reply.headers, "Set-Cookie": `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict` } };
  } catch (error) {
    if (error instanceof ConfigError) return errorReply(403, error.message);
    throw error;
  }
}

function badOrigin({ headers }: Request, hosts: readonly string[]): Reply | null {
  if (!hosts.some((h) => headers["origin"]?.toLowerCase() === `http://${h}`)) return errorReply(403, "cross-origin request");
  return headers["content-type"]?.startsWith("application/json") ? null : errorReply(400, "expected a JSON body");
}

function objectIn(body: string): Json {
  try {
    const data: unknown = JSON.parse(body);
    return isObject(data) ? data : {};
  } catch {
    return {};
  }
}

/** @returns a text file of the page */
export function page(name: "index.html" | "pair.html" | "pair.js"): string {
  return fs.readFileSync(`${PUBLIC_DIR}${name}`, "utf8");
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      done();
    });
  });
}

function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((done) => server.close(() => done()));
}
