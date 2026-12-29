// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { parseConfig } from "../config.ts";
import { HarnessError, ModelUnavailableError } from "../errors.ts";
import { basename, isDir, isFile, join, writeJson } from "../fsx.ts";
import { DEFAULT_MODE, MODES, SECOND_PROFILE, SECOND_ROLES, applyMode, assignSecond, currentMode, primaryProfile, secondProfile } from "../modes.ts";
import { type HttpLike, Http, errorText, isOk } from "../model/http.ts";
import { ENV_NAME } from "../model/profiles.ts";
import { type Json, isObject } from "../parse.ts";
import { type Provider, detectLocal, stripSlash } from "../providers/detect.ts";
import { EXAMPLE_CONFIG, readConfigJson } from "../providers/setup.ts";
import { count } from "../text.ts";
import { type Io, parseFlags } from "./io.ts";

/** Input ended before the questions were answered. */
class Cancelled extends HarnessError {}

export interface InitOptions { http?: HttpLike; detect?: () => Promise<Provider[]> }
type Check = (answer: string) => string | null;

const isContext: Check = (s) => (/^(?:probe|\d{3,7})$/.test(s) ? null : "a number, or probe");
const toContext = (s: string): string | number => (s === "probe" ? s : Number(s));
const oneOf = (n: number): Check => (s) => (/^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= n ? null : `pick 1-${n}`);

/**
 * harness init: write config.json from config.example.json, asking a few questions. LM Studio and Ollama found on this
 * machine are offered first. Keys are never typed in: only the name of the variable that holds one (I12). Then a mode
 * (Careful, Balanced or Quick) and whether a second model takes the planner and reviewers.
 * @returns 0 when written, 1 when not
 */
export async function initCommand(args: readonly string[], io: Io, options: InitOptions = {}): Promise<number> {
  const file = parseFlags(args, { config: { type: "string" } }).value("config") ?? "config.json";
  return new Init(io, file, options).run();
}

class Init {
  readonly #io: Io;
  readonly #file: string;
  readonly #http: HttpLike;
  readonly #detect: () => Promise<Provider[]>;
  /** models the detected servers listed, by address */
  readonly #listed = new Map<string, string[]>();

  constructor(io: Io, file: string, { http = new Http(), detect }: InitOptions) {
    this.#io = io;
    this.#file = file;
    this.#http = http;
    this.#detect = detect ?? (() => detectLocal({ http, env: io.env }));
  }

  async run(): Promise<number> {
    const say = this.#io.out;
    const example = readConfigJson(EXAMPLE_CONFIG);
    let cfg = example;
    let fresh = true;
    if (isFile(this.#file)) {
      const current = readConfigJson(this.#file);
      if (await this.#yes(`${basename(this.#file)} already exists. Use its values as the defaults`)) [cfg, fresh] = [current, false];
    }
    const profiles = isObject(cfg["profiles"]) ? cfg["profiles"] : (cfg["profiles"] = {} as Json) as Json;
    const primary = primaryProfile(cfg);
    const examples = readConfigJson(EXAMPLE_CONFIG)["profiles"] as Record<string, Json>;
    const profile = isObject(profiles[primary]) ? profiles[primary] : (profiles[primary] = { ...examples["default"] }) as Json;

    say("\nModel server (any OpenAI-compatible endpoint, such as LM Studio or Ollama)");
    const detected = await this.#detect();
    const up = detected.filter((p) => p.up);
    for (const p of up) {
      say(`  Found ${p.label} at ${p.baseUrl} (${p.models.length === 0 ? p.error : count(p.models.length, "model")})`);
      this.#listed.set(stripSlash(p.baseUrl), p.models);
    }
    for (const p of detected) if (!p.up && p.cli !== null) say(`  ${p.label} was found, but its server is not running (${p.baseUrl})`);
    const preferred = up.find((p) => p.models.length > 0) ?? up[0];
    if (fresh && preferred) profile["baseUrl"] = preferred.baseUrl;
    await this.#askModel(profile, "Context length in tokens, or \"probe\" to measure it");

    const mode = await this.#pickMode(cfg, fresh);
    const second = await this.#pickSecond(cfg, profiles, profile);
    const docs = await this.#pickDocs(cfg);

    parseConfig(cfg); // raises on anything invalid, before writing
    say("\nSummary");
    say(`  server       ${profile["baseUrl"]}`);
    say(`  model        ${profile["model"]}`);
    say(`  context      ${profile["contextTokens"]}`);
    say(`  api key env  ${profile["apiKeyEnv"] ?? "none"}`);
    if (second !== null) say(`  second model ${second["model"]} at ${second["baseUrl"]} (${SECOND_ROLES.join(", ")})`);
    say(`  mode         ${mode} (review ${cfg["review"] ?? "full"})`);
    say(`  docs         ${docs ?? "none (framework claims will abstain)"}`);
    if (!(await this.#yes(`Write ${basename(this.#file)}`))) return 1;
    writeJson(this.#file, cfg);
    say(`Wrote ${this.#file}`);
    return 0;
  }

  // Server, key variable, model and context of one profile.
  async #askModel(profile: Json, contextQuestion: string): Promise<void> {
    profile["baseUrl"] = stripSlash(await this.#ask("Server URL", profile["baseUrl"], urlProblem));
    const key = await this.#ask("Name of the env var holding an API key (empty if the server needs none)", profile["apiKeyEnv"],
      (s) => (s === "" || ENV_NAME.test(s) ? null : "an env var name such as MY_SERVER_KEY, not the key itself"));
    profile["apiKeyEnv"] = key === "" ? null : key;
    profile["model"] = await this.#pickModel(String(profile["baseUrl"]), String(profile["model"] ?? ""), key);
    profile["contextTokens"] = toContext(await this.#ask(contextQuestion, profile["contextTokens"], isContext));
  }

  async #pickModel(baseUrl: string, current: string, keyEnv: string): Promise<string> {
    const say = this.#io.out;
    const byHand = (why: string): Promise<string> => {
      say(`  ${why} Type the model id the server uses, or auto.`);
      return this.#ask("Model id", current || "auto", (s) => (s === "" ? "required" : null));
    };
    let ids = (keyEnv === "" ? this.#listed.get(baseUrl) : undefined) ?? [];
    if (ids.length === 0) {
      try {
        const key = this.#io.env[keyEnv];
        const res = await this.#http.get(`${baseUrl}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, timeoutSec: 5 });
        const data = isOk(res) && isObject(res.json) ? res.json["data"] : null;
        if (!Array.isArray(data)) return await byHand(`Could not list models (${isOk(res) ? "unexpected response (not an OpenAI JSON model list; does the URL need /v1?)" : errorText(res).slice(0, 200)}).`);
        ids = data.flatMap((m) => (isObject(m) && typeof m["id"] === "string" ? [m["id"]] : []));
      } catch (error) {
        if (!(error instanceof ModelUnavailableError)) throw error;
        return byHand(`Could not reach the server (${error.message.slice(0, 120)}).`);
      }
    }
    if (ids.length === 0) return byHand("Could not list models (none found).");
    say("Models the server has:");
    const n = await this.#pick("Model", [...ids, "auto (whichever model the server has loaded at run time)"], ids.includes(current) ? ids.indexOf(current) + 1 : ids.length + 1);
    return ids[n - 1] ?? "auto";
  }

  // Settings that match no preset can be kept. @returns the mode's name, for the summary
  async #pickMode(cfg: Json, fresh: boolean): Promise<string> {
    const visible = [...MODES.entries()].filter(([, m]) => !m.hidden);
    const names = visible.map(([k]) => k);
    const current = fresh ? DEFAULT_MODE : currentMode(cfg);
    const kept = current === null || !names.includes(current) ? [`Keep the current settings (review ${cfg["review"] ?? "full"})`] : [];
    this.#io.out("\nHow careful should runs be?");
    const n = await this.#pick("Mode", [...visible.map(([, m]) => `${m.label}${m.experimental ? " (Experimental)" : ""}: ${m.text}`), ...kept], current === null || !names.includes(current) ? names.length + 1 : names.indexOf(current) + 1);
    const chosen = names[n - 1];
    if (chosen === undefined) return "current settings";
    applyMode(cfg, chosen);
    return MODES.get(chosen)?.label ?? chosen;
  }

  // One model for every role, or a second one (often larger) for the planner and reviewers. @returns its profile
  async #pickSecond(cfg: Json, profiles: Json, first: Json): Promise<Json | null> {
    const now = secondProfile(cfg);
    const single = (): null => {
      assignSecond(cfg, null);
      const used = isObject(cfg["roles"]) && Object.values(cfg["roles"]).includes(SECOND_PROFILE);
      if (primaryProfile(cfg) !== SECOND_PROFILE && !used) delete profiles[SECOND_PROFILE];
      return null;
    };
    this.#io.out("\nOne model for everything, or a second model for planning and review?");
    if (await this.#pick("Models", ["One model for every role",
      "Two models: the planner and reviewers use the second (often a larger one), the implementer and fixer the first"], now === null ? 1 : 2) === 1) return single();
    const name = now ?? SECOND_PROFILE;
    const second = isObject(profiles[name]) ? profiles[name] : (profiles[name] = { ...structuredClone(first), contextTokens: "probe" }) as Json;
    this.#io.out("\nThe second model (planner, reviewer, verifier and tester)");
    await this.#askModel(second, "Context length in tokens for the second model, or \"probe\" to measure it");
    if (second["baseUrl"] === first["baseUrl"] && second["model"] === first["model"]) {
      this.#io.out("  That is the first model again, so every role uses it.");
      return single();
    }
    assignSecond(cfg, name);
    return second;
  }

  async #pickDocs(cfg: Json): Promise<string | null> {
    const stacks = isObject(cfg["stacks"]) ? cfg["stacks"] : {};
    const names = Object.keys(stacks).filter((n) => isObject(stacks[n]) && isObject(stacks[n]["docs"]));
    const name = names.includes("astro") ? "astro" : names[0];
    if (name === undefined) return null;
    const docs = (stacks[name] as Json)["docs"] as Json;
    this.#io.out("\nDocumentation (optional). Without a local docs checkout, framework claims in reviews abstain instead of\nbeing confirmed, because nothing can check them.");
    const path = await this.#ask("Path to a checkout of the framework docs (empty to skip)", docs["local"], (s) => {
      if (s === "") return null;
      if (name === "astro") return isDir(join(s, "src/content/docs/en")) ? null : "no src/content/docs/en there; check the path";
      return isDir(s) ? null : "directory not found; check the path";
    });
    docs["local"] = path === "" ? null : path;
    return path === "" ? null : path;
  }

  // Asks until the answer has no problem; empty input takes the default.
  async #ask(question: string, fallback: unknown, problemOf: Check = () => null): Promise<string> {
    const preset = String(fallback ?? "");
    for (;;) {
      const line = await this.#io.ask(`${question}${preset === "" ? "" : ` [${preset}]`}: `);
      if (line === null) throw new Cancelled("init cancelled (input ended)");
      const answer = line.trim() === "" ? preset : line.trim();
      const problem = problemOf(answer);
      if (problem === null) return answer;
      this.#io.out(`  ${problem}`);
    }
  }

  async #pick(question: string, options: readonly string[], preset: number): Promise<number> {
    options.forEach((o, i) => this.#io.out(`  ${i + 1}) ${o}`));
    return Number(await this.#ask(question, preset, oneOf(options.length)));
  }

  async #yes(question: string): Promise<boolean> {
    return /^y/i.test(await this.#ask(`${question} (y/n)`, "y", (s) => (/^(?:y|yes|n|no)$/i.test(s) ? null : "answer y or n")));
  }
}

function urlProblem(s: string): string | null {
  const url = /\s/.test(s) ? null : URL.parse(s);
  return url !== null && ["http:", "https:"].includes(url.protocol) && url.hostname !== "" ? null : "an http(s) URL such as http://127.0.0.1:8080/v1";
}
