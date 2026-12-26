// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Json } from "../../src/parse.ts";
import type { ChatMessage } from "../../src/model/wire.ts";

/** [status, body]; a string body is sent as it is. */
export type Reply = [status: number, body: unknown];
export interface ChatBody extends Json { messages: ChatMessage[]; model: string; max_tokens: number }
export interface SeenRequest { method: string; path: string; headers: http.IncomingHttpHeaders; body: ChatBody }

export interface FakeOptions {
  /** entries of GET /models "data" */
  models?: unknown[];
  /** answers for chat completions in order, the last one repeats; or a function of the body and its 0-based number */
  chat?: Reply[] | ((body: ChatBody, n: number) => Reply | Promise<Reply>);
  /** fixed answers for other paths, e.g. "/api/tags" */
  routes?: Record<string, Reply>;
}

/** A successful chat reply. */
export function ok(content: string | null, extra: { finish?: string; usage?: Json } & Json = {}): Reply {
  const { finish = "stop", usage = { prompt_tokens: 10, completion_tokens: 5 }, ...message } = extra;
  return [200, { choices: [{ message: { role: "assistant", content, ...message }, finish_reason: finish }], usage }];
}

/** An error reply in the OpenAI shape. */
export function error(status: number, message: string): Reply {
  return [status, { error: { message } }];
}

/** A fake OpenAI-compatible server on 127.0.0.1 with a port the system picks. Every request is recorded. */
export class FakeLlm {
  readonly requests: SeenRequest[] = [];
  readonly #server: http.Server;

  private constructor(options: FakeOptions) {
    let n = 0;
    const answer = async (req: SeenRequest): Promise<Reply> => {
      const fixed = options.routes?.[req.path];
      if (fixed) return fixed;
      if (req.method === "GET" && req.path.endsWith("/models")) return [200, { object: "list", data: options.models ?? [{ id: "test-model" }] }];
      if (!req.path.endsWith("/chat/completions")) return error(404, "not found");
      const { chat = [ok("OK")] } = options;
      const i = n++;
      return typeof chat === "function" ? chat(req.body, i) : (chat[Math.min(i, chat.length - 1)] ?? ok("OK"));
    };
    this.#server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString();
      const seen: SeenRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: (text === "" ? {} : JSON.parse(text)) as ChatBody };
      this.requests.push(seen);
      // A broken test handler fails the request at once rather than leaving the client waiting.
      const [status, body] = await answer(seen).catch((e: unknown): Reply => error(500, `fake server handler failed: ${String(e)}`));
      res.writeHead(status, { "Content-Type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
    });
  }

  static async start(options: FakeOptions = {}): Promise<FakeLlm> {
    const fake = new FakeLlm(options);
    await new Promise<void>((resolve) => fake.#server.listen(0, "127.0.0.1", resolve));
    fake.#server.unref();
    return fake;
  }

  /** @returns e.g. http://127.0.0.1:54321/v1 */
  get baseUrl(): string { return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`; }

  /** @returns bodies of the chat requests, in order */
  get chats(): ChatBody[] { return this.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body); }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

/** Run body against a fake server, stopped afterwards. */
export async function withLlm<T>(options: FakeOptions, body: (llm: FakeLlm) => Promise<T>): Promise<T> {
  const llm = await FakeLlm.start(options);
  try {
    return await body(llm);
  } finally {
    llm.stop();
  }
}

/** @returns whether it asks for a chat reply: the probe tries a stream once too */
export function isChatStream(b: ChatBody): boolean {
  return b["stream"] === true && textOf(b.messages[0]) !== "Say OK";
}

/** @returns the text of a message, for assertions */
export function textOf(message: ChatMessage | undefined): string {
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
}
