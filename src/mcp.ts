// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { ToolDefinition } from "./agent/toolbox.ts";
import { ModelUnavailableError } from "./errors.ts";
import type { Env } from "./exec.ts";
import type { McpServer } from "./extras.ts";
import { type HttpLike, errorText, isOk } from "./model/http.ts";
import { type Json, isObject } from "./parse.ts";

// Tool servers (Model Context Protocol) over HTTP. The harness talks to addresses only; a server that is a program is
// started by an assistant that supports it, never by the harness (I4).

const PROTOCOL = "2025-06-18";
const TIMEOUT_SEC = 60;
const MAX_TOOLS = 40;
const RESULT_CHARS = 20_000;
const TOOL_NAME = /^[\w.:-]{1,64}$/;

export interface McpTool { name: string; description: string; schema: Json; readOnly: boolean }

/** One server, for one reply. */
export class McpClient {
  readonly server: McpServer;
  readonly #http: HttpLike;
  readonly #headers: Record<string, string>;
  #session: string | null = null;
  #protocol: string = PROTOCOL;
  #initialized = false;
  #id = 0;

  constructor(server: McpServer, http: HttpLike, env: Readonly<Partial<Env>>) {
    this.server = server;
    this.#http = http;
    const key = server.keyEnv === null ? undefined : env[server.keyEnv];
    this.#headers = { Accept: "application/json, text/event-stream", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  }

  /** @returns the tools the user's setting allows. @throws ModelUnavailableError when the server does not answer */
  async tools(): Promise<McpTool[]> {
    const all = await this.allTools();
    return (this.server.tools === "read" ? all.filter((t) => t.readOnly) : all).slice(0, MAX_TOOLS);
  }

  /** @returns every tool advertised by the server (before the read-only filter and cap). @throws ModelUnavailableError */
  async allTools(): Promise<McpTool[]> {
    const init = await this.#request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "vb-harness", version: "1" } });
    if (typeof init["protocolVersion"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(init["protocolVersion"].trim())) {
      this.#protocol = init["protocolVersion"].trim();
    }
    this.#initialized = true;
    await this.#send({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => null);
    const { tools } = await this.#request("tools/list", {});
    return (Array.isArray(tools) ? tools : []).filter(isObject).flatMap((t) => {
      if (typeof t["name"] !== "string" || !TOOL_NAME.test(t["name"])) return [];
      const readOnly = isObject(t["annotations"]) && t["annotations"]["readOnlyHint"] === true;
      return [{ name: t["name"], description: String(t["description"] ?? "").slice(0, 1000), schema: isObject(t["inputSchema"]) ? t["inputSchema"] : { type: "object", properties: {} }, readOnly }];
    });
  }

  /** @returns the text of the result. @throws ModelUnavailableError */
  async call(name: string, args: Json): Promise<{ ok: boolean; text: string }> {
    const r = await this.#request("tools/call", { name, arguments: args });
    const content = Array.isArray(r["content"]) ? r["content"].filter(isObject) : [];
    const text = content.map((c) => (typeof c["text"] === "string" ? c["text"] : `[${String(c["type"] ?? "content")}, not shown]`)).join("\n");
    return { ok: r["isError"] !== true, text: text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}\n[cut off here]` : text || "(no output)" };
  }

  async #request(method: string, params: Json): Promise<Json> {
    this.#id += 1;
    const answer = await this.#send({ jsonrpc: "2.0", id: this.#id, method, params });
    if (isObject(answer?.["error"])) throw new ModelUnavailableError(`${this.server.name}: ${String(answer["error"]["message"] ?? "error").slice(0, 200)}`);
    if (!isObject(answer?.["result"])) throw new ModelUnavailableError(`${this.server.name}: no usable answer to ${method}`);
    return answer["result"];
  }

  async #send(message: Json): Promise<Json | null> {
    const url = this.server.url ?? "";
    const headers = {
      ...this.#headers,
      ...(this.#session === null ? {} : { "Mcp-Session-Id": this.#session }),
      ...(this.#initialized ? { "MCP-Protocol-Version": this.#protocol } : {}),
    };
    let res;
    try {
      res = await this.#http.post(url, message, { headers, timeoutSec: TIMEOUT_SEC });
    } catch (error) {
      if (url.includes("3845/mcp")) {
        throw new ModelUnavailableError(`${this.server.name}: Figma Desktop local MCP did not answer on 127.0.0.1:3845. Open Figma Desktop, switch to Dev Mode (or Preferences), and turn on Enable local MCP server.`);
      }
      throw error;
    }
    if (!isOk(res)) {
      if (res.status === 401 && url.includes("mcp.figma.com")) {
        throw new ModelUnavailableError(`${this.server.name}: Figma's hosted MCP (mcp.figma.com) requires OAuth sign-in. Use Figma Desktop's local MCP (http://127.0.0.1:3845/mcp) instead.`);
      }
      throw new ModelUnavailableError(`${this.server.name}: HTTP ${res.status}${/^\s*</.test(res.body) ? "" : ` ${errorText(res).slice(0, 160)}`}`);
    }
    this.#session ??= res.session ?? null;
    if (isObject(res.json)) return res.json;
    // Or as server-sent events: join multi-line data blocks and return the event matching this request's id.
    for (const block of res.body.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data === "") continue;
      try {
        const event: unknown = JSON.parse(data);
        if (isObject(event) && event["id"] === message["id"] && message["id"] !== undefined) return event;
      } catch {
        // a comment, or part of another message
      }
    }
    return null;
  }
}

/** @returns a tool as the model sees it: named after its server, so two servers cannot clash */
export function mcpDefinition(server: string, tool: McpTool): ToolDefinition {
  return { type: "function", function: { name: mcpName(server, tool.name), description: tool.description, parameters: { required: [], ...tool.schema, type: "object", properties: isObject(tool.schema["properties"]) ? tool.schema["properties"] : {} } } };
}

export function mcpName(server: string, tool: string): string { return `mcp__${server}__${tool}`; }

/** @returns servers in the common mcpServers form an assistant reads. A key stays in its variable, by name (I12). */
export function mcpForAssistant(servers: readonly McpServer[]): Json {
  return Object.fromEntries(servers.map((s) => {
    const secret = s.keyEnv === null ? null : `\${${s.keyEnv}}`;
    if (s.url !== null) return [s.name, { type: "http", url: s.url, ...(secret === null ? {} : { headers: { Authorization: `Bearer ${secret}` } }) }];
    const [command = "", ...args] = s.argv ?? [];
    return [s.name, { command, args, ...(s.keyEnv === null || secret === null ? {} : { env: { [s.keyEnv]: secret } }) }];
  }));
}
