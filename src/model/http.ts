// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as http from "node:http";
import * as https from "node:https";
import { ModelUnavailableError, codeOf } from "../errors.ts";
import { isObject } from "../parse.ts";
import type { Capabilities } from "./probe.ts";
import type { Profile } from "./profiles.ts";
import { tryJson } from "./wire.ts";

/** A server's complete answer; error statuses are for the caller to classify. */
export interface HttpResponse {
  status: number;
  body: string;
  /** the parsed body, or undefined */
  json: unknown;
  /** the Retry-After header */
  retryAfter: string | null;
  /** the Mcp-Session-Id header of a tool server */
  session?: string | null;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  /** seconds without any answer from the server */
  timeoutSec?: number;
  /** aborting it closes the connection */
  signal?: AbortSignal | undefined;
  /** a longer answer is given up */
  maxBytes?: number;
}

/** The answer was longer than the caller takes. */
export class AnswerTooLargeError extends ModelUnavailableError {}

/** What the probe and the client need of HTTP; tests give their own. */
export interface HttpLike {
  get(url: string, options?: RequestOptions): Promise<HttpResponse>;
  post(url: string, payload: unknown, options?: RequestOptions): Promise<HttpResponse>;
  /** what a profile's model can do when that is known without asking; null when it must be probed */
  capabilities?(profile: Profile): Capabilities | null;
}

export function isOk(res: HttpResponse): boolean {
  return res.status >= 200 && res.status <= 299;
}

/** @returns the server's error message, or the start of the body */
export function errorText(res: HttpResponse): string {
  const error = isObject(res.json) ? res.json["error"] : null;
  const message = isObject(error) ? error["message"] : error;
  return (typeof message === "string" ? message : res.body).slice(0, 2000);
}

/**
 * JSON over HTTP for OpenAI-compatible servers. Connection problems become ModelUnavailableError. Uses node:http rather
 * than fetch, which gives up on a reply that takes longer than five minutes to start, as a slow local model's can.
 */
export class Http implements HttpLike {
  readonly #connectTimeoutMs: number;
  readonly #agents = {
    "http:": new http.Agent({ keepAlive: true, maxFreeSockets: 8 }),
    "https:": new https.Agent({ keepAlive: true, maxFreeSockets: 8 }),
  };

  constructor(options: { connectTimeoutSec?: number } = {}) {
    this.#connectTimeoutMs = (options.connectTimeoutSec ?? 5) * 1000;
  }

  /** @throws ModelUnavailableError on connection failure or timeout */
  async get(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.#whole("GET", url, null, { timeoutSec: 10, ...options });
  }

  /** @param payload sent as JSON. @throws ModelUnavailableError on connection failure or timeout */
  async post(url: string, payload: unknown, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.#whole("POST", url, JSON.stringify(payload), { timeoutSec: 900, ...options });
  }

  /**
   * Start a POST and hand over the response as it arrives (streaming).
   * @throws the network error as it is
   */
  async open(url: string, payload: unknown, options: RequestOptions = {}): Promise<http.IncomingMessage> {
    return this.#send("POST", url, JSON.stringify(payload), options);
  }

  /** Close idle connections. */
  close(): void {
    Object.values(this.#agents).forEach((a) => a.destroy());
  }

  async #whole(method: string, url: string, body: string | null, options: RequestOptions): Promise<HttpResponse> {
    try {
      const res = await this.#send(method, url, body, options);
      const text = await readText(res, options.maxBytes);
      return { status: res.statusCode ?? 0, body: text, json: tryJson(text), retryAfter: res.headers["retry-after"] ?? null, session: [res.headers["mcp-session-id"]].flat()[0] ?? null };
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof AnswerTooLargeError) throw error;
      const { protocol, host, pathname } = new URL(url);
      // A server that stops when its client goes away stops here; one that does not may keep generating.
      const why = error instanceof TimeoutError
        ? error.connecting
          ? `connection timed out after ${this.#connectTimeoutMs / 1000}s`
          : `timed out after ${options.timeoutSec}s; the connection was closed, but a server that does not notice a closed ` +
            "connection may keep working on the request"
        : `failed (${codeOf(error) ?? "connection error"})`;
      throw new ModelUnavailableError(`request to ${protocol}//${host}${pathname} ${why}`, { cause: error });
    }
  }

  async #send(method: string, url: string, body: string | null, options: RequestOptions): Promise<http.IncomingMessage> {
    try {
      return await this.#once(method, url, body, options);
    } catch (error) {
      // The server closed a kept connection just as it was used again: once more, on a new one.
      if (error instanceof StaleSocketError) return this.#once(method, url, body, options);
      throw error;
    }
  }

  #once(method: string, url: string, body: string | null, options: RequestOptions): Promise<http.IncomingMessage> {
    const target = new URL(url);
    const secure = target.protocol === "https:";
    return new Promise((resolve, reject) => {
      const headers = { ...(body === null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }), ...options.headers };
      const req = (secure ? https : http).request(target, { method, headers, agent: this.#agents[secure ? "https:" : "http:"], signal: options.signal });
      let connecting = true;
      const connectTimer = setTimeout(() => req.destroy(new TimeoutError(true)), this.#connectTimeoutMs);
      const connected = (): void => {
        connecting = false;
        clearTimeout(connectTimer);
      };
      req.once("socket", (socket) => {
        if (socket.connecting) socket.once(secure ? "secureConnect" : "connect", connected);
        else connected();
      });
      if (options.timeoutSec) req.setTimeout(options.timeoutSec * 1000, () => { if (!connecting) req.destroy(new TimeoutError(false)); });
      req.once("response", resolve);
      req.on("error", (error) => {
        clearTimeout(connectTimer);
        const stale = req.reusedSocket && ["ECONNRESET", "EPIPE"].includes(codeOf(error) ?? "");
        reject(stale ? new StaleSocketError("stale connection", { cause: error }) : error);
      });
      req.end(body ?? undefined);
    });
  }
}

/** @returns the whole body as text. @throws AnswerTooLargeError */
export async function readText(stream: AsyncIterable<unknown>, maxBytes = Infinity): Promise<string> {
  return (await readBytes(stream, maxBytes)).toString("utf8");
}

/** @throws AnswerTooLargeError as soon as there is more than maxBytes; the connection is then closed */
export async function readBytes(stream: AsyncIterable<unknown>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new AnswerTooLargeError(`the answer is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

class TimeoutError extends Error {
  readonly connecting: boolean;

  constructor(connecting: boolean) {
    super("timed out");
    this.connecting = connecting;
  }
}

class StaleSocketError extends Error {}
