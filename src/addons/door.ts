// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolDefinition } from "../agent/toolbox.ts";
import { type Json, isObject } from "../parse.ts";

// An assistant such as a signed-in program calls tools only at an address (MCP over HTTP). For one reply it gets one: on this
// computer only, with a secret in it, and closed when the reply is over. It offers the tools of add-ons and nothing else.

const HOST = "127.0.0.1";
const MAX_BODY = 200_000;
const VERSION = "2025-06-18";
/** The name of this door in the assistant. A server of the user cannot have it: their names hold no "_". */
export const DOOR = "vbh_addons";

export interface Door {
  /** in the common mcpServers form */
  readonly server: Json;
  /** what the assistant may call, by its names for them */
  readonly tools: string[];
  close(): Promise<void>;
}

/** @param call runs one tool and gives what the model may read, never throwing for a bad request */
export async function openDoor(tools: readonly ToolDefinition[], call: (name: string, args: unknown) => Promise<{ ok: boolean; text: string }>): Promise<Door> {
  const path = `/${randomBytes(16).toString("hex")}`;
  const offered = tools.map(({ function: f }) => ({ name: f.name, description: f.description, inputSchema: f.parameters, annotations: { readOnlyHint: true } }));

  const answer = async (method: unknown, params: Json): Promise<Json | null> => {
    switch (method) {
      case "initialize": return { protocolVersion: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : VERSION, capabilities: { tools: {} }, serverInfo: { name: DOOR, version: "1" } };
      case "ping": return {};
      case "tools/list": return { tools: offered };
      case "tools/call": {
        const name = String(params["name"] ?? "");
        if (!offered.some((t) => t.name === name)) return { content: [{ type: "text", text: "error: there is no such tool" }], isError: true };
        const { ok, text } = await call(name, params["arguments"] ?? {});
        return { content: [{ type: "text", text }], isError: !ok };
      }
      default: return null;
    }
  };

  const server = http.createServer(async (request, response) => {
    const { port } = server.address() as AddressInfo;
    const send = (status: number, body?: Json): void => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body === undefined ? "" : JSON.stringify(body));
    };
    // A website cannot come in: it would send an Origin, and it does not know the path.
    if (request.headers.host !== `${HOST}:${port}` || request.headers.origin !== undefined || request.url !== path) return send(404);
    if (request.method !== "POST") return send(405);
    try {
      const asked = await readJson(request);
      if (asked === null) return send(400);
      const { id, method, params } = asked;
      if (id === undefined || id === null) return send(202); // a notice, which needs no answer
      const result = await answer(method, isObject(params) ? params : {});
      send(200, { jsonrpc: "2.0", id, ...(result === null ? { error: { code: -32601, message: "method not found" } } : { result }) });
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((done, fail) => void server.once("error", fail).listen(0, HOST, done));
  server.unref();
  return {
    server: { type: "http", url: `http://${HOST}:${(server.address() as AddressInfo).port}${path}` },
    tools: offered.map((t) => `mcp__${DOOR}__${t.name}`),
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => void server.close(() => done()));
    },
  };
}

/** @returns null when it is no JSON object, or too long */
async function readJson(request: http.IncomingMessage): Promise<Json | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
}
