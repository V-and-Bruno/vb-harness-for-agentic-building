// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { $, button, el, sentence } from "./dom.js";

const TOKEN = /** @type {HTMLMetaElement | null} */ (document.querySelector('meta[name="harness-token"]'))?.content ?? "";
/** A phone in LAN mode: models, projects, code and settings stay on the computer. */
export const REMOTE = !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

export class ApiError extends Error {
  /** @param {string} message @param {number} status @param {any} [data] */
  constructor(message, status, data) {
    super(sentence(message));
    this.status = status;
    this.data = data;
  }
}

/** @param {string} path @param {any} [options] @returns {Promise<any>} */
async function call(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new ApiError("The harness is not running any more. Start it again, then reload this page.", 0);
  }
  if (res.status === 401) location.replace("/"); // this device is not paired any more
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  if (res.ok && options?.bytes) return res.blob();
  const data = isJson ? await res.json() : await res.text();
  if (res.ok) return data;
  if (res.status === 403 && String(data?.error).includes("token")) banner("The harness was started again. Reload the page to go on.", button("Reload", () => location.reload(), { primary: true }));
  throw new ApiError(data?.error ?? `The harness answered ${res.status}`, res.status, data);
}

export const get = (path) => call(path);
export const post = (path, body = {}, more = {}) => call(path, { ...more, method: "POST", headers: { "Content-Type": "application/json", "X-Harness-Token": TOKEN }, body: JSON.stringify(body) });

/**
 * A reply that comes in pieces.
 * @param {string} path @param {any} body @param {{signal?: AbortSignal, on: (event: string, data: any) => void}} options
 */
export async function pieces(path, body, { signal, on }) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Harness-Token": TOKEN }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new ApiError((await res.json().catch(() => null))?.error ?? `The harness answered ${res.status}`, res.status);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    const all = (rest + part.value).split("\n\n");
    rest = all.pop() ?? "";
    for (const one of all) {
      const [, event, data] = /^event: (\w+)\ndata: (.*)$/s.exec(one) ?? [];
      if (event) on(event, JSON.parse(data));
    }
  }
}

/**
 * For actions that first show the exact command.
 * @returns {Promise<{done?: any, confirm?: any}>} the plan to confirm, or the result
 */
export async function ask(path, body) {
  try {
    return { done: await post(path, body) };
  } catch (e) {
    if (e.status === 409 && e.data?.confirm) return { confirm: e.data.confirm };
    throw e;
  }
}

/** One line above everything; no text takes it away. */
export function banner(text, ...more) {
  $("banner").replaceChildren(...(text ? [el("span", { text }), ...more] : []));
  $("banner").hidden = !text;
}

/**
 * What the whole page shares; the server decides the shape of state, chat and projects. views is filled by app.js, so the parts need not import each other.
 * @type {{state: any, projects: any[], chat: any, views: Record<string, (...args: any[]) => any>}}
 */
export const app = { state: { chats: [], models: [], efforts: [], configured: false }, projects: [], chat: null, views: {} };
/** "A, B or C": every assistant that can be connected. */
export const assistantNames = (type = /** @type {Intl.ListFormatType} */ ("disjunction")) => new Intl.ListFormat("en-GB", { type }).format(app.state.assistantNames ?? []);
export const go = (view, ...args) => app.views[view](...args);

let stateSeq = 0;

export async function loadState({ fast = false } = {}) {
  const seq = ++stateSeq;
  const next = await get(fast ? "/api/state?fast=1" : "/api/state");
  if (seq !== stateSeq) return;
  app.state = next;
  if (!fast && next.configured) {
    const projects = await get("/api/projects").catch(() => []);
    if (seq === stateSeq) app.projects = projects;
  }
}

/** Wait until the check of a newly chosen model ended. */
export async function probed() {
  for (;;) {
    const p = await get("/api/probe");
    if (p.status !== "probing") return p;
    await new Promise((r) => setTimeout(r, 700));
  }
}
