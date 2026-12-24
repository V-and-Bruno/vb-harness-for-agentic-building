// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ModelUnavailableError } from "../errors.ts";
import { type Env, envLookup, isWindows, resolveExecutable } from "../exec.ts";
import { isFile, join } from "../fsx.ts";
import { type HttpLike, errorText, isOk } from "../model/http.ts";
import { isObject } from "../parse.ts";

/** One provider as found on this machine. */
export interface Provider {
  kind: "lmstudio" | "ollama" | "local" | "custom";
  label: string;
  baseUrl: string;
  /** its server answered */
  up: boolean;
  /** ids it serves (LM Studio, custom) or has pulled (Ollama) */
  models: string[];
  /** argv prefix of its command-line tool, or null */
  cli: string[] | null;
  /** why it is not usable, or null */
  error: string | null;
}

const TIMEOUT_SEC = 2;
const LMSTUDIO_URL = "http://127.0.0.1:1234/v1";
const OLLAMA_URL = "http://127.0.0.1:11434";
const LOCAL_URL = "http://127.0.0.1:8080/v1";

export interface DetectOptions {
  http: HttpLike;
  /** PATH, PATHEXT, OLLAMA_HOST and the home folder, to find lms and ollama */
  env: Env;
  /** argv prefixes to use instead of looking */
  clis?: { lms?: string[]; ollama?: string[] };
  /** base URLs to use instead of the defaults */
  urls?: { lmstudio?: string; ollama?: string; local?: string };
}

/**
 * Provider detection for onboarding (DESIGN.md 11.2): LM Studio, Ollama and a server on :8080 are looked for at once,
 * each for two seconds. Nothing is installed or started here.
 * @returns LM Studio, Ollama, and the local server when it answers (or was asked for)
 */
export async function detectLocal({ http, env, clis = {}, urls = {} }: DetectOptions): Promise<Provider[]> {
  const home = envLookup(env, "USERPROFILE") ?? envLookup(env, "HOME");
  const lmsAtHome = home === undefined ? [] : [join(home, ".lmstudio", "bin", isWindows() ? "lms.exe" : "lms")];
  const [lm, ollama, local] = await Promise.all([
    openAi(http, "lmstudio", "LM Studio", urls.lmstudio ?? LMSTUDIO_URL, clis.lms ?? findCli("lms", env, lmsAtHome)),
    findOllama(http, urls.ollama ?? ollamaUrl(envLookup(env, "OLLAMA_HOST")), clis.ollama ?? findCli("ollama", env, ollamaPaths(env, home))),
    openAi(http, "local", "Local server", urls.local ?? LOCAL_URL, null),
  ]);
  return local.up || urls.local !== undefined ? [lm, ollama, local] : [lm, ollama];
}

/** @param key the API key, read by the caller from the variable the user named (I12) */
export async function detectCustom(http: HttpLike, baseUrl: string, key: string | null | undefined = null): Promise<Provider> {
  const found = await listModels(http, stripSlash(baseUrl), key ? { Authorization: `Bearer ${key}` } : {});
  return { kind: "custom", label: "Custom", baseUrl: stripSlash(baseUrl), up: found.error === null, models: found.models, cli: null, error: found.error };
}

async function openAi(http: HttpLike, kind: Provider["kind"], label: string, url: string, cli: string[] | null): Promise<Provider> {
  const baseUrl = stripSlash(url);
  const { models, error } = await listModels(http, baseUrl, {});
  return { kind, label, baseUrl, up: error === null, models, cli, error: error ?? (models.length === 0 ? "no model is loaded" : null) };
}

async function findOllama(http: HttpLike, root: string, cli: string[] | null): Promise<Provider> {
  const url = stripSlash(root);
  const found = await listed(http, `${url}/api/tags`, {}, "models", "name");
  const error = found.error ?? (found.models.length === 0 ? "no model is pulled" : null);
  return { kind: "ollama", label: "Ollama", baseUrl: `${url}/v1`, up: found.error === null, models: found.models, cli, error };
}

const listModels = (http: HttpLike, baseUrl: string, headers: Record<string, string>): Promise<{ models: string[]; error: string | null }> =>
  listed(http, `${baseUrl}/models`, headers, "data", "id");

async function listed(http: HttpLike, url: string, headers: Record<string, string>, list: string, key: string): Promise<{ models: string[]; error: string | null }> {
  try {
    const res = await http.get(url, { headers, timeoutSec: TIMEOUT_SEC });
    if (!isOk(res)) return { models: [], error: `HTTP ${res.status}: ${errorText(res).slice(0, 200)}` };
    const entries = isObject(res.json) ? res.json[list] : null;
    if (!Array.isArray(entries)) return { models: [], error: "unexpected response (expected JSON model list)" };
    return { models: entries.filter(isObject).map((m) => m[key]).filter((id): id is string => typeof id === "string"), error: null };
  } catch (error) {
    if (error instanceof ModelUnavailableError) return { models: [], error: error.message };
    throw error;
  }
}

/** @returns url without the slashes at its end */
export function stripSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** @param host OLLAMA_HOST: a host, host:port or URL. @returns where Ollama is asked */
export function ollamaUrl(host: string | undefined): string {
  const raw = (host ?? "").trim();
  if (raw === "") return OLLAMA_URL;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return OLLAMA_URL;
  }
  if (url.hostname === "") return OLLAMA_URL;
  const name = { "0.0.0.0": "127.0.0.1", "[::]": "[::1]" }[url.hostname] ?? url.hostname;
  const standard = url.protocol === "https:" ? "443" : "80";
  const port = url.port || (/:\d+(?:\/|$)/.test(raw) || url.protocol === "https:" ? standard : "11434");
  return `${url.protocol}//${name}${port === standard ? "" : `:${port}`}${stripSlash(url.pathname)}`;
}

function findCli(name: string, env: Env, elsewhere: readonly string[]): string[] | null {
  const found = resolveExecutable(name, { path: envLookup(env, "PATH"), pathext: envLookup(env, "PATHEXT") }) ?? elsewhere.find(isFile);
  return found ? [found] : null;
}

// Where the installers put it.
function ollamaPaths(env: Env, home: string | undefined): string[] {
  if (!isWindows()) return ["/Applications/Ollama.app/Contents/Resources/ollama", "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama"];
  const local = envLookup(env, "LOCALAPPDATA") ?? (home === undefined ? undefined : join(home, "AppData", "Local"));
  return local === undefined ? [] : [join(local, "Programs", "Ollama", "ollama.exe")];
}
