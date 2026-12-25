// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ConfigError, ModelUnavailableError } from "../errors.ts";
import type { Env } from "../exec.ts";
import { AnswerTooLargeError, type HttpLike, type HttpResponse, isOk } from "../model/http.ts";
import { type Json, isObject } from "../parse.ts";
import { type Download, download } from "./download.ts";

const API = "https://api.figma.com/v1";
export const NODE_ID = /^I?\d+:\d+(?:;\d+:\d+)*$/;
const TIMEOUT_SEC = 30;
/** A design is read whole when it is no larger than this, else only its top layers. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
const TOP_LAYERS = 4;
/** Figma allows few reads on some plans, so what was read is used again for a while. */
const KEEP_MS = 5 * 60 * 1000;
const KEEP = 4;

export const PICTURE_FORMATS = ["png", "jpg", "svg"] as const;
export type PictureFormat = (typeof PICTURE_FORMATS)[number];

export interface FigmaSourceOptions {
  env: Env;
  /** the name of the variable that holds the token */
  tokenEnv: string;
  http: HttpLike;
  /** fetches a picture from the address Figma gave */
  download?: Download | undefined;
  /** milliseconds */
  clock?: () => number;
}

/**
 * Reads designs from Figma's API. Only GET requests are made. The token is read from the named env var (I12) and goes
 * nowhere but the header of requests to the API: a picture is fetched without it.
 */
export class FigmaSource {
  readonly #o: FigmaSourceOptions;
  readonly #clock: () => number;
  readonly #kept = new Map<string, { file: string; node: Json; whole: boolean; at: number }>();

  constructor(options: FigmaSourceOptions) {
    this.#o = options;
    this.#clock = options.clock ?? (() => performance.now());
  }

  /**
   * @param url the user's link, for messages
   * @returns a node with everything below it
   * @throws ConfigError, in words a newcomer can act on
   */
  async node(file: string, id: string, url: string): Promise<Json> {
    for (const [key, k] of this.#kept) if (this.#clock() - k.at > KEEP_MS) this.#kept.delete(key);
    for (const k of this.#kept.values()) {
      const found = k.file !== file ? null : k.whole ? within(k.node, id) : k.node["id"] === id ? k.node : null;
      if (found !== null) return found;
    }
    const path = `files/${file}/nodes?ids=${encodeURIComponent(id)}`;
    let answer: unknown;
    let whole = true;
    try {
      answer = await this.#get(path, url);
    } catch (error) {
      if (!(error instanceof AnswerTooLargeError)) throw error;
      whole = false;
      answer = await this.#get(`${path}&depth=${TOP_LAYERS}`, url).catch((again: unknown) => {
        throw again instanceof AnswerTooLargeError ? new ConfigError(`the design at ${url} is too large to read. In Figma, select a smaller frame and use Copy link`) : again;
      });
    }
    const { node } = parseAnswer(answer, id);
    if (node === null) throw new ConfigError(`Figma has no frame at ${url}`);
    // Of a design that was cut off below its top layers, only the frame itself can be used again.
    this.#kept.set(`${file} ${id}`, { file, node, whole, at: this.#clock() });
    for (const key of [...this.#kept.keys()].slice(0, -KEEP)) this.#kept.delete(key);
    return node;
  }

  /** @returns a picture of one node. @throws ConfigError */
  async picture(file: string, id: string, url: string, format: PictureFormat): Promise<Buffer> {
    const scale = format === "svg" ? "" : "&scale=2";
    const { picture } = parseAnswer(await this.#get(`images/${file}?ids=${encodeURIComponent(id)}&format=${format}${scale}`, url), id);
    if (picture === null) throw new ConfigError(`Figma could not make a picture of ${id}: it may be empty or hidden. Choose another node`);
    try {
      return await (this.#o.download ?? download)(picture);
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      throw new ConfigError(`the picture could not be downloaded from Figma: ${error.message}`);
    }
  }

  async #get(path: string, url: string): Promise<unknown> {
    const { env, tokenEnv, http } = this.#o;
    const token = env[tokenEnv] ?? "";
    if (token === "") {
      throw new ConfigError(`this links to a Figma design, but ${tokenEnv} is not set, so it cannot be read. In VB Harness, open Settings → Models and follow the steps under Figma, or remove the link`);
    }
    let res: HttpResponse;
    try {
      res = await http.get(`${API}/${path}`, { headers: { "X-Figma-Token": token }, timeoutSec: TIMEOUT_SEC, maxBytes: MAX_ANSWER_BYTES });
    } catch (error) {
      if (!(error instanceof ModelUnavailableError) || error instanceof AnswerTooLargeError) throw error;
      throw new ConfigError(`could not reach Figma for ${url}; check the connection and try again`);
    }
    if (!isOk(res)) throw new ConfigError(this.#refusal(res, url));
    return res.json;
  }

  #refusal({ status, retryAfter }: HttpResponse, url: string): string {
    const { tokenEnv } = this.#o;
    const again = `make a new one: Settings → Models → Figma shows how`;
    switch (status) {
      case 401: return `Figma did not accept the token in ${tokenEnv} for ${url}: it may be mistyped or expired. If so, ${again}`;
      case 403: return `Figma refused the token in ${tokenEnv} for ${url}: it may have expired, or it cannot read this file. If it expired, ${again}`;
      case 404: return `Figma found nothing at ${url}: check the link, and that the token can see this file`;
      case 429: return `Figma's rate limit was reached: your Figma plan allows only so many reads. Wait ${waitOf(retryAfter)}, then try again`;
      default: return `Figma answered HTTP ${status} for ${url}`;
    }
  }
}

/**
 * The one place an answer of Figma's API is taken apart.
 * @param id the node that was asked for
 * @returns null for what the answer does not have
 * @throws ConfigError when a picture's address is not one of Figma's
 */
export function parseAnswer(raw: unknown, id: string): { node: Json | null; picture: string | null } {
  const entry = (key: string): unknown => (isObject(raw) && isObject(raw[key]) && Object.hasOwn(raw[key], id) ? raw[key][id] : null);
  const [holder, picture] = [entry("nodes"), entry("images")];
  const node = isObject(holder) ? holder["document"] : null;
  if (typeof picture === "string" && !isPictureAddress(picture)) throw new ConfigError("Figma gave an address for the picture that is not one of its own, so it was not opened");
  return { node: isObject(node) ? node : null, picture: typeof picture === "string" ? picture : null };
}

/** Figma's own hosts, and the storage its API hands out addresses of. */
export function isPictureAddress(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname, port, username, password } = new URL(address);
  return protocol === "https:" && port === "" && username === "" && password === "" &&
    (/^(?:[a-z0-9-]+\.)+figma\.com$/.test(hostname) || /^figma-[a-z0-9-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(hostname));
}

function within(node: Json, id: string): Json | null {
  if (node["id"] === id) return node;
  for (const child of Array.isArray(node["children"]) ? node["children"] : []) {
    const found = isObject(child) ? within(child, id) : null;
    if (found !== null) return found;
  }
  return null;
}

function waitOf(retryAfter: string | null): string {
  const sec = /^\d{1,8}$/.test(retryAfter ?? "") ? Number(retryAfter) : 0;
  if (sec <= 0) return "a while";
  if (sec < 90) return `${sec} seconds`;
  if (sec < 5400) return `about ${Math.round(sec / 60)} minutes`;
  return sec < 129_600 ? `about ${Math.round(sec / 3600)} hours` : `about ${Math.round(sec / 86_400)} days`;
}
