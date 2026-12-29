// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as http from "node:http";
import { type Json, isObject } from "../parse.ts";
import { ParseError } from "../errors.ts";

/** A request as the app sees it. path has no query and is decoded; headers have lower-case names. */
export interface Request {
  method: string;
  path: string;
  query: Readonly<Record<string, string>>;
  headers: Readonly<Record<string, string | undefined>>;
  body: string;
  /** from a paired phone, not from this computer */
  remote?: boolean;
}

/** Where a stream's events go; closed once the browser goes away. */
export interface EventSink {
  event(name: string, data: unknown, id?: number): void;
  readonly closed: boolean;
}

/** A reply: a body, or a stream of events. */
export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
  stream?: (events: EventSink) => Promise<void>;
}

export function jsonReply(data: unknown, status = 200): Reply {
  return { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, body: JSON.stringify(data) };
}

export function errorReply(status: number, message: string): Reply {
  return jsonReply({ error: message }, status);
}

export function textReply(body: string, type = "text/plain; charset=utf-8"): Reply {
  return { status: 200, headers: { "Content-Type": type, "Cache-Control": "no-cache" }, body };
}

export function streamReply(stream: (events: EventSink) => Promise<void>): Reply {
  return { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" }, body: "", stream };
}

/** @throws ParseError when the body is not a JSON object */
export function bodyOf(request: Request): Json {
  let data: unknown;
  try {
    data = JSON.parse(request.body);
  } catch {
    data = null;
  }
  if (!isObject(data)) throw new ParseError("expected a JSON object");
  return data;
}

const MAX_BODY = 1024 * 1024;
/** Messages can carry pictures and files. */
const MAX_SEND_BODY = 3 * 1024 * 1024;
/** Chats of an export file, some at a time. */
/** A picture for a documentation comes as text, a third larger than it is. */
const PICTURE_PATH = /^\/api\/docs\/[0-9a-f]{12}\/pictures$/;
const MAX_IMPORT_BODY = 16 * 1024 * 1024;
const IMPORT_PATH = "/api/import/chats";
const SEND_PATH = /^\/api\/chats\/[\w-]+\/send$/;

/** A request that cannot be read. */
export class BadRequest extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** @throws BadRequest for a body that is too large or not UTF-8, or a path that cannot be decoded */
export async function readRequest(req: http.IncomingMessage): Promise<Request> {
  if (req.headers["transfer-encoding"] !== undefined) throw new BadRequest(501, "transfer-encoding not supported");
  const [rawPath = "/", query = ""] = splitOnce(req.url ?? "/", "?");
  const path = decodePath(rawPath);
  const limit = req.method === "POST" && SEND_PATH.test(path) ? MAX_SEND_BODY : req.method === "POST" && (path === IMPORT_PATH || PICTURE_PATH.test(path)) ? MAX_IMPORT_BODY : MAX_BODY;
  if (Number(req.headers["content-length"] ?? 0) > limit) throw new BadRequest(413, "body too large");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new BadRequest(400, "invalid UTF-8");
  }
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
  return { method: req.method ?? "", path, query: Object.fromEntries(new URLSearchParams(query)), headers, body };
}

/** Decode percent escapes in a path; "+" stays a plus. @throws BadRequest */
export function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BadRequest(400, "bad request");
  }
}

function splitOnce(text: string, at: string): [string, string] {
  const i = text.indexOf(at);
  return i === -1 ? [text, ""] : [text.slice(0, i), text.slice(i + 1)];
}

/** @param security headers sent on every reply */
export async function writeReply(res: http.ServerResponse, reply: Reply, security: Readonly<Record<string, string>>): Promise<void> {
  const length = reply.stream || reply.status === 304 ? {} : { "Content-Length": String(Buffer.byteLength(reply.body)) };
  res.writeHead(reply.status, { ...security, ...reply.headers, ...length, Connection: "close" });
  if (!reply.stream) {
    res.end(reply.status === 304 ? undefined : reply.body);
    return;
  }
  res.flushHeaders();
  await reply.stream({
    get closed() { return res.closed || res.destroyed; },
    event(name, data, id) {
      if (!this.closed) res.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  });
  res.end();
}
