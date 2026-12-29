// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentSettings, parseAgentSettings } from "./agent/settings.ts";
import { ParseError, codeOf, messageOf } from "./errors.ts";
import { type ChatSettings, type McpServer, type RewardSettings, parseChatSettings, parseMcpServer, parseRewards } from "./extras.ts";
import { type Stack, parseStack, stackDetected, stackIsForProject } from "./gates/gate.ts";
import { withScoot } from "./scoot/stack.ts";
import { ENV_NAME, type Profile, type Role, checkProfileName, parseProfile, parseRoles } from "./model/profiles.ts";
import * as parse from "./parse.ts";
import type { Json } from "./parse.ts";
import { DEFAULT_TRAILER, PLACEHOLDERS } from "./task/commit-message.ts";
import { asciiUpcase } from "./text.ts";

/** Limits with their defaults (DESIGN.md section 14). */
const LIMIT_DEFAULTS = {
  maxFilesPerTask: 3,
  maxFixRounds: 3,
  maxReplanRounds: 2,
  maxDiagnostics: 20,
  maxLookups: 6,
  maxReviewFixTasks: 2,
  wholeFileRewriteMaxBytes: 4096,
  maxGateOutputBytes: 204_800,
  maxVerifierCalls: 60,
  maxRefutedInARow: 3,
};
export type Limits = Readonly<typeof LIMIT_DEFAULTS>;

export const REVIEW_MODES = ["extreme", "full", "light", "off"] as const;
export const RUN_MODES = ["pipeline", "agent"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type RunMode = (typeof RUN_MODES)[number];

const TOP_KEYS = ["profiles", "roles", "stack", "stacks", "gateEnvAllow", "dryRun", "recordTranscripts", "projects", "review",
  "requireGreenBaseline", "mode", "agent", "figmaTokenEnv", "commit", "chat", "helpers", "skills", "mcp", "rewards", ...Object.keys(LIMIT_DEFAULTS)];
export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Validated config.json. */
export interface Config {
  profiles: ReadonlyMap<string, Profile>;
  roles: Readonly<Record<Role, string>>;
  limits: Limits;
  /** "auto", or a key of stacks */
  stack: string;
  stacks: ReadonlyMap<string, Stack>;
  gateEnvAllow: readonly string[];
  dryRun: boolean;
  /** when true, append redacted model prompt/response transcripts to runs/<id>/transcripts.jsonl for local dataset building */
  recordTranscripts: boolean;
  /** folders linked in the app: name -> absolute path; they live only in the local config.json */
  projects: ReadonlyMap<string, string>;
  /**
   * "extreme" is reserved for experimental probe integration (not wired into runs yet; behaves like "full");
   * "full" reviews every task and the whole run; "light" skips the per-task review of a small change whose gates passed
   * first time; "off" skips review
   */
  review: ReviewMode;
  /** stop after intake when a blocking gate already fails, instead of only warning */
  requireGreenBaseline: boolean;
  /** "pipeline": one structured reply per task step; "agent": a tool-using agent per task */
  mode: RunMode;
  agent: AgentSettings;
  /** the env var that holds a Figma token, for requests that link to a design */
  figmaTokenEnv: string;
  /** the text under each task commit's subject (commit-message.ts placeholders) */
  commitTrailer: string;
  chat: ChatSettings;
  /** profiles other models may ask for help */
  helpers: readonly string[];
  /** names of the skills that are on */
  skills: readonly string[];
  mcp: ReadonlyMap<string, McpServer>;
  rewards: RewardSettings;
}

type EnvLike = Readonly<Record<string, string | undefined>>;

/** @returns the profile behind a role */
export function profileFor(config: Config, role: Role): Profile {
  const profile = config.profiles.get(config.roles[role]);
  if (profile === undefined) throw new TypeError(`unknown role ${JSON.stringify(role)}`);
  return profile;
}

/**
 * @param root the project's folder, or a run's copy of it
 * @param project the project's own folder, when root is a copy
 * @returns the stack set up for that folder, else the first stack whose detect files it has, else null
 */
export function stackFor(config: Config, root: string, project: string = root): Stack | null {
  const stacks = [...config.stacks.values()];
  return stacks.find((s) => stackIsForProject(s, project)) ?? stacks.find((s) => stackDetected(s, root)) ?? null;
}

/**
 * Read and validate a config file.
 * @param env for HARNESS_<PROFILE>_BASE_URL and _MODEL overrides
 * @throws ParseError
 */
export function loadConfig(file: string, env: EnvLike = process.env): Config {
  const name = path.basename(file);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (codeOf(error) === "ENOENT") throw new ParseError(`config: ${name} not found (run \`harness init\`)`);
    if (error instanceof SyntaxError) throw new ParseError(`config: ${name} is not valid JSON (${messageOf(error).split("\n")[0]})`);
    throw error;
  }
  return parseConfig(raw, env);
}

/** @param raw the parsed JSON document. @throws ParseError */
export function parseConfig(raw: unknown, env: EnvLike = {}): Config {
  const h = parse.object(raw, "config");
  parse.knownKeys(h, TOP_KEYS, "");
  const get = (key: string, fallback: unknown): unknown => parse.field(h, key, fallback);
  const profiles = parseProfiles(h["profiles"], env);
  return {
    profiles,
    roles: parseRoles(h["roles"], [...profiles.keys()]),
    limits: Object.fromEntries(Object.entries(LIMIT_DEFAULTS).map(([k, d]) => [k, parse.int(get(k, d), k, 1)])) as unknown as Limits,
    stack: parse.str(get("stack", "auto"), "stack"),
    stacks: withScoot(parse.mapOf(get("stacks", {}), "stacks", parseStack)),
    gateEnvAllow: [...parse.strings(get("gateEnvAllow", []), "gateEnvAllow")],
    dryRun: parse.bool(get("dryRun", false), "dryRun"),
    recordTranscripts: parse.bool(get("recordTranscripts", false), "recordTranscripts"),
    projects: parseProjects(get("projects", [])),
    review: parse.oneOf(get("review", "full"), "review", REVIEW_MODES),
    requireGreenBaseline: parse.bool(get("requireGreenBaseline", false), "requireGreenBaseline"),
    mode: parse.oneOf(get("mode", "pipeline"), "mode", RUN_MODES),
    agent: parseAgentSettings(get("agent", {})),
    figmaTokenEnv: parseTokenEnv(get("figmaTokenEnv", "FIGMA_TOKEN"), "figmaTokenEnv"),
    commitTrailer: parseTrailer(get("commit", {})),
    chat: parseChatSettings(get("chat", {})),
    helpers: parse.strings(get("helpers", []), "helpers").map((name, i) => checkProfileName(name, `helpers[${i}]`, [...profiles.keys()])),
    skills: parse.strings(get("skills", []), "skills"),
    mcp: parse.mapOf(get("mcp", {}), "mcp", parseMcpServer),
    rewards: parseRewards(get("rewards", {})),
  };
}

function parseTokenEnv(value: unknown, at: string): string {
  const name = parse.str(value, at);
  if (ENV_NAME.test(name)) return name;
  throw new ParseError(`${at}: expected the name of an environment variable (letters, digits, underscore), not the token itself`);
}

function parseTrailer(raw: unknown): string {
  const h = parse.object(raw, "commit");
  parse.knownKeys(h, ["trailer"], "commit");
  const trailer = parse.str(parse.field(h, "trailer", DEFAULT_TRAILER), "commit.trailer");
  const unknown = [...trailer.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").find((n) => !(PLACEHOLDERS as readonly string[]).includes(n));
  if (unknown !== undefined) parse.fail("commit.trailer", `placeholders from ${PLACEHOLDERS.join(", ")}`, `{${unknown}}`);
  return trailer;
}

function parseProjects(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  parse.array(raw, "projects").forEach((p, i) => {
    const at = `projects[${i}]`;
    const h = parse.object(p, at);
    parse.knownKeys(h, ["name", "path"], at);
    const name = parse.str(h["name"], `${at}.name`);
    if (!PROJECT_NAME.test(name)) parse.fail(`${at}.name`, "a short name of letters, digits, . _ -", name);
    if (out.has(name)) throw new ParseError(`${at}.name: duplicate project name ${JSON.stringify(name)}`);
    const dir = parse.str(h["path"], `${at}.path`);
    if (!path.isAbsolute(dir)) throw new ParseError(`${at}.path: expected an absolute path, got ${JSON.stringify(dir)}`);
    out.set(name, dir);
  });
  return out;
}

function parseProfiles(raw: unknown, env: EnvLike): Map<string, Profile> {
  const profiles = parse.mapOf(raw, "profiles", (name, p) => parseProfile(name, applyEnv(name, p, env)));
  if (profiles.size === 0) throw new ParseError("profiles: at least one profile is required");
  const names = [...profiles.keys()];
  for (const p of profiles.values()) {
    if (p.fallback === null) continue;
    if (p.fallback === p.name) throw new ParseError(`profiles.${p.name}.fallback: cannot name itself`);
    checkProfileName(p.fallback, `profiles.${p.name}.fallback`, names);
  }
  for (const p of profiles.values()) {
    const visited = new Set([p.name]);
    for (let next = p.fallback; next !== null; next = profiles.get(next)?.fallback ?? null) {
      if (visited.has(next)) throw new ParseError(`profiles.${p.name}.fallback: fallback cycle involving ${JSON.stringify(next)}`);
      visited.add(next);
    }
  }
  return profiles;
}

// HARNESS_<NAME>_BASE_URL and HARNESS_<NAME>_MODEL override a profile, NAME upper-cased with other characters as "_".
// Empty values are ignored.
function applyEnv(name: string, raw: unknown, env: EnvLike): unknown {
  if (!parse.isObject(raw)) return raw;
  const key = asciiUpcase(name).replace(/[^A-Z0-9]/g, "_");
  const out: Json = { ...raw };
  const [url, model] = [env[`HARNESS_${key}_BASE_URL`], env[`HARNESS_${key}_MODEL`]];
  if (url) out["baseUrl"] = url;
  if (model) out["model"] = model;
  return out;
}
