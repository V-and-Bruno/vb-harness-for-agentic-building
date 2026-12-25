// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../config.ts";
import { ConfigError, ParseError, messageOf } from "../errors.ts";
import { basename, isFile, writeJson } from "../fsx.ts";
import { DEFAULT_MODE, SECOND_PROFILE, applyMode, assignSecond, primaryProfile } from "../modes.ts";
import { ENV_NAME, ROLES } from "../model/profiles.ts";
import { SERVER_NAME } from "../extras.ts";
import { type Json, isObject } from "../parse.ts";
import { toolOf } from "./assistants.ts";
import { stripSlash } from "./detect.ts";

export const EXAMPLE_CONFIG = fileURLToPath(new URL("../../config.example.json", import.meta.url));
const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const PROBE_FIELDS = ["contextTokens", "structuredOutput", "toolCalls", "continuation"];
const MAX_CONFIG_BYTES = 512 * 1024;

export interface ModelChoice {
  /** profile name, e.g. "lmstudio" */
  name: string;
  baseUrl: string;
  /** an id the server listed, or "auto" */
  model: string;
  /** the environment variable holding the key (never the key, I12) */
  keyEnv?: string | null;
  /** write it as the second model, for the planner and reviewers */
  second?: boolean;
  /** switch the primary model roles to this profile when config already exists */
  primary?: boolean;
}

/**
 * Write a chosen provider and model into config.json as a profile (DESIGN.md 11.2). The model id comes from the server;
 * nothing about specific models is built in (I1). The first provider set up takes every role, in the default mode.
 * @returns the written config
 * @throws ParseError when the result is not a valid config, or a second model comes before a first
 */
export function useModel(file: string, choice: ModelChoice): Json {
  const { baseUrl, model, keyEnv = null, second = false } = choice;
  if (!PROFILE_NAME.test(choice.name)) throw new ParseError(`profile name ${JSON.stringify(choice.name)}`);
  if (keyEnv !== null && !ENV_NAME.test(keyEnv)) throw new ParseError("apiKeyEnv must name an env var, not hold a key");
  const fresh = !isFile(file);
  if (fresh && second) throw new ParseError("set up a first model before a second one");
  const name = second ? SECOND_PROFILE : choice.name;
  const cfg = readConfigJson(fresh ? EXAMPLE_CONFIG : file);
  const profiles = cfg["profiles"];
  if (!isObject(profiles)) throw new ParseError(`${basename(file)}: profiles must be a JSON object`);
  if (second && primaryProfile(cfg) === SECOND_PROFILE) {
    throw new ParseError(`second model profile cannot overwrite the implementer profile (${SECOND_PROFILE})`);
  }
  const example = readConfigJson(EXAMPLE_CONFIG)["profiles"];
  const existing = isObject(profiles[name]) ? profiles[name] : null;
  const profile: Json = { ...(existing ?? (isObject(example) && isObject(example["default"]) ? example["default"] : {})), baseUrl: stripSlash(baseUrl), model, apiKeyEnv: keyEnv };
  if (existing !== null && (stripSlash(String(existing["baseUrl"] ?? "")) !== profile["baseUrl"] || existing["model"] !== model)) {
    for (const k of PROBE_FIELDS) profile[k] = "probe"; // settings found for the previous model
    profile["thinking"] = { ...(isObject(profile["thinking"]) ? profile["thinking"] : {}), control: "probe" };
  }
  if (fresh) {
    cfg["profiles"] = { [name]: profile };
    cfg["roles"] = Object.fromEntries(Object.keys(isObject(cfg["roles"]) ? cfg["roles"] : {}).map((role) => [role, name]));
    applyMode(cfg, DEFAULT_MODE);
  } else {
    const previous = primaryProfile(cfg);
    profiles[name] = profile;
    if (choice.primary && !second && isObject(cfg["roles"])) {
      for (const [role, current] of Object.entries(cfg["roles"])) if (current === previous) cfg["roles"][role] = name;
    }
  }
  if (second) assignSecond(cfg, name);
  return write(file, cfg);
}

/**
 * Change the mode, or which profile plans and reviews, from the app's Settings.
 * @param change.second a profile name; null for the implementer's own
 * @param change.runMode "pipeline" or "agent"
 * @throws ParseError for an unknown mode or profile, ConfigError when there is no config yet
 */
export function updateSettings(file: string, change: { mode?: string | undefined; second?: string | null | undefined; runMode?: string | undefined }): Json {
  if (!isFile(file)) throw new ConfigError("set up a model provider first (Settings)");
  const cfg = readConfigJson(file);
  if (change.mode !== undefined) applyMode(cfg, change.mode);
  if (change.second !== undefined) assignSecond(cfg, change.second);
  if (change.runMode !== undefined) cfg["mode"] = change.runMode;
  return write(file, cfg);
}

/**
 * Add an assistant as a profile of its own name. The first model set up takes every role; later ones only join the list.
 * @param change.model a model name for it, "default" for the tool's own choice
 * @param change.helper whether other models may ask it
 * @param change.everything give it every role
 * @throws ParseError
 */
export function connectAssistant(file: string, id: string, change: { model?: string | undefined; helper?: boolean | undefined; everything?: boolean | undefined; recommendedMode?: string | null | undefined }): Json {
  const known = isFile(file) ? readConfigJson(file) : null;
  const existing = known !== null && isObject(known["profiles"]) && isObject(known["profiles"][id]) ? known["profiles"][id] : null;
  if (existing !== null && toolOf(String(existing["baseUrl"])) !== id) throw new ParseError(`the config already has a profile named ${id} for something else: rename it first`);
  const cfg = useModel(file, { name: id, baseUrl: `tool:${id}`, model: change.model ?? String(existing?.["model"] ?? "default") });
  const helper = change.helper ?? (existing === null || namesIn(cfg["helpers"]).includes(id));
  cfg["helpers"] = [...namesIn(cfg["helpers"]).filter((n) => n !== id), ...(helper ? [id] : [])];
  if (change.everything) cfg["roles"] = Object.fromEntries(ROLES.map((role) => [role, id]));
  if ((known === null || change.everything) && change.recommendedMode) applyMode(cfg, change.recommendedMode);
  return write(file, cfg);
}

/** Take an assistant's profile out; its roles go to the first other model. @throws ParseError when it is the only one */
export function disconnectAssistant(file: string, id: string): Json {
  const cfg = readConfigJson(file);
  const profiles = isObject(cfg["profiles"]) ? cfg["profiles"] : {};
  if (!isObject(profiles[id]) || toolOf(String(profiles[id]["baseUrl"])) !== id) throw new ParseError(`${id} is not connected`);
  const others = Object.keys(profiles).filter((n) => n !== id);
  const roles = isObject(cfg["roles"]) ? cfg["roles"] : {};
  const next = [primaryProfile(cfg), ...others].find((n) => n !== id);
  if (next === undefined) throw new ParseError("this is your only model: connect another one first");
  delete profiles[id];
  for (const p of Object.values(profiles)) if (isObject(p) && p["fallback"] === id) p["fallback"] = null;
  for (const [role, name] of Object.entries(roles)) if (name === id) roles[role] = next;
  cfg["roles"] = Object.keys(roles).length > 0 ? roles : Object.fromEntries(ROLES.map((role) => [role, next]));
  cfg["helpers"] = namesIn(cfg["helpers"]).filter((n) => n !== id);
  return write(file, cfg);
}

/**
 * Change what the app's Connections and Progress pages show: only the parts given.
 * @param change.server a tool server to add or replace, or to remove when its value is null
 * @throws ParseError, ConfigError
 */
export function updateExtras(file: string, change: { chat?: Json | undefined; rewards?: Json | undefined; helpers?: readonly string[] | undefined; skill?: { name: string; on: boolean } | undefined; server?: { name: string; value: Json | null } | undefined }): Json {
  if (!isFile(file)) throw new ConfigError("set up a model provider first (Settings)");
  const cfg = readConfigJson(file);
  for (const key of ["chat", "rewards"] as const) if (change[key] !== undefined) cfg[key] = { ...(isObject(cfg[key]) ? cfg[key] : {}), ...change[key] };
  if (change.helpers !== undefined) cfg["helpers"] = [...change.helpers];
  if (change.skill !== undefined) {
    const { name, on } = change.skill;
    cfg["skills"] = [...namesIn(cfg["skills"]).filter((n) => n !== name), ...(on ? [name] : [])];
  }
  if (change.server !== undefined) {
    const { name, value } = change.server;
    if (!SERVER_NAME.test(name)) throw new ParseError("a server's name is lower-case letters, digits and -");
    const servers = isObject(cfg["mcp"]) ? cfg["mcp"] : {};
    if (value === null) delete servers[name];
    else servers[name] = value;
    cfg["mcp"] = servers;
  }
  return write(file, cfg);
}

const namesIn = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * Replace the whole config with text from Settings, Advanced configuration. Nothing is written unless it is a valid
 * config, so a typo never leaves the harness unable to start.
 * @throws ParseError saying where the problem is
 */
export function replaceConfig(file: string, text: string, env: Readonly<Record<string, string | undefined>> = {}): Json {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new ParseError("the config is too large");
  let cfg: unknown;
  try {
    cfg = JSON.parse(text);
  } catch (error) {
    throw new ParseError(`not valid JSON: ${messageOf(error).slice(0, 200)}`);
  }
  if (!isObject(cfg)) throw new ParseError("the config must be a JSON object ({ ... })");
  return write(file, cfg, env);
}

/** @throws ParseError when the file is not a JSON object */
export function readConfigJson(file: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ParseError(`${basename(file)} is not valid JSON (${error.message.slice(0, 200)})`);
  }
  if (!isObject(value)) throw new ParseError(`${basename(file)} must be a JSON object ({ ... })`);
  return value;
}

function write(file: string, cfg: Json, env: Readonly<Record<string, string | undefined>> = {}): Json {
  parseConfig(cfg, env);
  writeJson(file, cfg);
  return cfg;
}
