// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import * as parse from "../parse.ts";

export const ROLES = ["planner", "implementer", "fixer", "reviewer", "verifier", "summarizer", "rescuer", "tester"] as const;
export type Role = (typeof ROLES)[number];

/** Roles that fall back to another role when config "roles" does not name them (DESIGN.md 4.1). */
const ROLE_DEFAULTS: Partial<Record<Role, Role>> = {
  fixer: "implementer", verifier: "reviewer", summarizer: "implementer", rescuer: "implementer", tester: "reviewer",
};

const THINKING_CONTROLS = ["probe", "chat_template_kwargs", "reasoning_effort", "budget", "none"] as const;
const THINKING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
const STRUCTURED_MODES = ["probe", "json_schema", "json_object", "prompt"] as const;
const TOOL_MODES = ["probe", "native", "none"] as const;
const CONTINUE_MODES = ["probe", "prefill", "continue_final_message", "none"] as const;
const PROFILE_KEYS = ["baseUrl", "model", "apiKeyEnv", "contextTokens", "maxOutputTokens", "temperature", "thinking",
  "structuredOutput", "toolCalls", "continuation", "concurrency", "timeoutSec", "promptNotes", "swap", "fallback"] as const;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface Thinking {
  control: (typeof THINKING_CONTROLS)[number];
  effort: (typeof THINKING_EFFORTS)[number];
  budgetTokens: number | null;
}

/** Optional commands that start and stop the model's server: argv arrays from config, never model output. */
export interface Swap {
  start: readonly string[] | null;
  stop: readonly string[] | null;
  readyTimeoutSec: number;
}

/** One model endpoint and how to talk to it (DESIGN.md 4.2). Values set to "probe" come from the probe. */
export interface Profile {
  name: string;
  baseUrl: string;
  model: string;
  apiKeyEnv: string | null;
  contextTokens: number | "probe";
  maxOutputTokens: number;
  temperature: number | null;
  thinking: Thinking;
  structuredOutput: (typeof STRUCTURED_MODES)[number];
  toolCalls: (typeof TOOL_MODES)[number];
  continuation: (typeof CONTINUE_MODES)[number];
  concurrency: number;
  timeoutSec: number;
  promptNotes: string | null;
  swap: Swap;
  fallback: string | null;
}

/** Parse one entry of config "profiles". @throws ParseError */
export function parseProfile(name: string, raw: unknown): Profile {
  const path = `profiles.${name}`;
  const h = parse.object(raw, path);
  parse.knownKeys(h, PROFILE_KEYS, path);
  const get = (key: string, fallback: unknown): unknown => parse.field(h, key, fallback);
  return {
    name,
    baseUrl: parseUrl(h["baseUrl"], `${path}.baseUrl`),
    model: parse.str(get("model", "auto"), `${path}.model`),
    apiKeyEnv: parseKeyEnv(h["apiKeyEnv"] ?? null, `${path}.apiKeyEnv`),
    contextTokens: probeOrInt(get("contextTokens", "probe"), `${path}.contextTokens`, 256),
    maxOutputTokens: parse.int(get("maxOutputTokens", 4000), `${path}.maxOutputTokens`, 16),
    temperature: parseTemperature(h["temperature"] ?? null, `${path}.temperature`),
    thinking: parseThinking(get("thinking", {}), `${path}.thinking`),
    structuredOutput: parse.oneOf(get("structuredOutput", "probe"), `${path}.structuredOutput`, STRUCTURED_MODES),
    toolCalls: parse.oneOf(get("toolCalls", "probe"), `${path}.toolCalls`, TOOL_MODES),
    continuation: parse.oneOf(get("continuation", "probe"), `${path}.continuation`, CONTINUE_MODES),
    concurrency: parse.int(get("concurrency", 1), `${path}.concurrency`, 1),
    timeoutSec: parse.int(get("timeoutSec", 900), `${path}.timeoutSec`, 1),
    promptNotes: h["promptNotes"] == null ? null : parse.str(h["promptNotes"], `${path}.promptNotes`),
    swap: parseSwap(get("swap", {}), `${path}.swap`),
    fallback: h["fallback"] == null ? null : parse.str(h["fallback"], `${path}.fallback`),
  };
}

/** @returns the URL without trailing slashes, or "tool:<id>" for an assistant (assistants.json). @throws ParseError */
export function parseUrl(value: unknown, path: string): string {
  if (typeof value === "string" && /^tool:[a-z][a-z0-9-]{0,30}$/.test(value)) return value;
  const ok = typeof value === "string" && /^https?:\/\/[^\s/]/i.test(value) && !/\s/.test(value) && URL.canParse(value);
  return ok ? value.replace(/\/+$/, "") : parse.fail(path, "http(s) URL", value);
}

// The NAME of an environment variable (I12), never the key itself; the error does not echo what may be a key.
function parseKeyEnv(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value === "string" && ENV_NAME.test(value)) return value;
  throw new ParseError(`${path}: expected the name of an environment variable that holds the key (letters, digits, underscore), not the key itself`);
}

function probeOrInt(value: unknown, path: string, min: number): number | "probe" {
  return value === "probe" ? value : parse.int(value, path, min);
}

function parseTemperature(value: unknown, path: string): number | null {
  if (value === null) return null;
  return typeof value === "number" && value >= 0 && value <= 2 ? value : parse.fail(path, "number between 0 and 2, or null", value);
}

function parseThinking(raw: unknown, path: string): Thinking {
  const h = parse.object(raw, path);
  parse.knownKeys(h, ["control", "effort", "budgetTokens"], path);
  return {
    control: parse.oneOf(parse.field(h, "control", "probe"), `${path}.control`, THINKING_CONTROLS),
    effort: parse.oneOf(parse.field(h, "effort", "low"), `${path}.effort`, THINKING_EFFORTS),
    budgetTokens: h["budgetTokens"] == null ? null : parse.int(h["budgetTokens"], `${path}.budgetTokens`, 0),
  };
}

function parseSwap(raw: unknown, path: string): Swap {
  const h = parse.object(raw, path);
  parse.knownKeys(h, ["start", "stop", "readyTimeoutSec"], path);
  const argv = (key: string): string[] | null => {
    if (h[key] == null) return null;
    const list = parse.strings(h[key], `${path}.${key}`);
    return list.length > 0 ? [...list] : parse.fail(`${path}.${key}`, "non-empty argv array", list);
  };
  return { start: argv("start"), stop: argv("stop"), readyTimeoutSec: parse.int(parse.field(h, "readyTimeoutSec", 300), `${path}.readyTimeoutSec`, 1) };
}

/**
 * Resolve every role to an existing profile's name (DESIGN.md 4.1). Code never branches on which model is behind a role.
 * @throws ParseError
 */
export function parseRoles(raw: unknown, profileNames: readonly string[]): Record<Role, string> {
  const h = parse.object(raw ?? {}, "roles");
  parse.knownKeys(h, ROLES, "roles");
  for (const [role, name] of Object.entries(h)) {
    if (!role.startsWith("_")) checkProfileName(name, `roles.${role}`, profileNames);
  }
  const resolve = (role: Role): string => {
    const named = h[role];
    if (typeof named === "string") return named;
    const fallback = ROLE_DEFAULTS[role];
    if (fallback !== undefined) return resolve(fallback);
    if (profileNames.includes("default")) return "default";
    throw new ParseError(`roles.${role}: not set, and there is no profile named "default"`);
  };
  return Object.fromEntries(ROLES.map((role) => [role, resolve(role)])) as Record<Role, string>;
}

/** @throws ParseError unless name is one of profileNames */
export function checkProfileName(name: unknown, path: string, profileNames: readonly string[]): string {
  const text = parse.str(name, path);
  if (profileNames.includes(text)) return text;
  throw new ParseError(`${path}: no profile named ${JSON.stringify(text)} (profiles: ${profileNames.join(", ")})`);
}
