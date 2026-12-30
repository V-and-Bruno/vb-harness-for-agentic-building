// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CommandNotFoundError, ModelUnavailableError, ParseError, UnsafeArgumentError, messageOf } from "../errors.ts";
import * as exec from "../exec.ts";
import { dirname, isFile, join, readJson, writeAtomic } from "../fsx.ts";
import { gateEnv } from "../gates/env.ts";
import { redact } from "../log.ts";
import { type TokenUse, sumUse, tokenCount } from "../model/usage.ts";
import * as parse from "../parse.ts";
import { type Json, isObject } from "../parse.ts";

// Assistants: command-line tools the user installed and signed in to, used as models. A profile whose baseUrl is
// "tool:<id>" is one of them. assistants.json describes each tool (I1: nothing here knows a vendor); this file only runs
// what is described there. A tool answers with text and never changes a file: only the harness does (I2, I11).

export const ASSISTANTS_FILE = fileURLToPath(new URL("../../assistants.json", import.meta.url));
export const TOOL_URL = /^tool:([a-z][a-z0-9-]{0,30})$/;
/** Goes into argv, so it can never look like an option. */
export const ASSISTANT_MODEL = /^\w[\w.:/@-]{0,199}$/;
/** Fixed npm package name for user-confirmed global install (I4, I10). */
export const INSTALL_PKG = /^(?:@[a-z0-9][\w.-]{0,100}\/)?[a-z0-9][\w.-]{0,100}$/;
const THINKING_LEVEL_SET = new Set(["off", "low", "medium", "high", "max"]);
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USER", "LOGNAME"];
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const SHORT_SEC = 30;
const INSTALL_SEC = 300;
/** Limits are asked for again after this long. */
const LIMITS_TTL_MS = 5 * 60 * 1000;

/** How full one window of a plan is. */
export interface LimitWindow {
  /** its length: 300 is five hours, 10080 seven days */
  minutes: number;
  /** 0 to 100 */
  used: number;
  /** when it starts again: epoch milliseconds, or the tool's own words, or null */
  resets: number | string | null;
}
export interface Limits { windows: LimitWindow[]; at: number }

type Match = Readonly<Json>;
interface WindowRule { minutes: number | string; used: string; resets: string | null; whole: number }
interface EventRule {
  is: Match; each: string | null; eachIs: Match; text: string | null; thinking: string | null; read: string | null; target: readonly string[];
  error: string | null; block: boolean; limits: readonly WindowRule[]; usage: UsageRule | null;
}
/** Where an event counts tokens. Each list is added up, as some tools count reused tokens apart from the others: `in` names all that was read. */
export interface UsageRule { in: readonly string[]; out: readonly string[]; cached: readonly string[] }
interface LimitsRule { argv: readonly string[]; send: readonly unknown[]; answer: Match; windows: readonly WindowRule[]; lines: readonly { minutes: number; match: RegExp }[] }

/** How a tool is given pictures: inside its input, or as files in its working folder. */
export interface ImageRule {
  /** extra arguments when there are pictures */
  argv: readonly string[];
  /** a JSON line that takes the place of the words on its input: "{prompt}" is the words, "{images}" the pictures */
  input: Json | null;
  /** one picture in that line: "{type}" and "{data}" (base64) */
  image: Json | null;
  /** arguments for each file: "{file}" */
  each: readonly string[];
  /** how `end` names a file, for a tool that is told of its files in words */
  say: string | null;
  /** the last arguments when there are pictures, instead of the usual ones: "{files}" */
  end: readonly string[] | null;
}

/** Where a tool keeps its sessions on this computer, one JSON value a line, and which lines were said by someone. */
export interface SessionRule {
  dir: string;
  /** a variable of the tool that moves the folder above dir's last part */
  env: string | null;
  /** how many folders down the files are, counting the last one */
  depth: number;
  messages: readonly { is: Match; at: string }[];
  titles: readonly { is: Match; at: string }[];
  skip: readonly Match[];
  /** what looks like the user's but was added by the tool */
  drop: RegExp | null;
}
/** The file the app's website gives out: a field only it has, and how the user gets it. */
export interface ExportRule { label: string; has: string; site: string; how: string }

export interface Assistant {
  id: string;
  label: string;
  command: string;
  /** npm package installed globally when the user clicks Install (null = link to site only) */
  install: string | null;
  places: readonly string[];
  site: string;
  /** the first version that keeps to what `ask` allows; an older one, or one that does not say, is not used */
  atLeast: string | null;
  /** what the user types in a terminal to sign in */
  signIn: string;
  env: readonly string[];
  contextTokens: number;
  /** care mode recommended out of the box for this assistant (e.g. "quick" to save tokens) */
  recommendedMode: string | null;
  /** model ids (or "*") auto-trusted for Taskmaster by owner decision; user may still untick */
  autoTrust: readonly string[];
  /** in Agent, a command it wrote itself runs without asking the user each time; the user still sees it */
  ownCommands: boolean;
  /** Agent's Quick needs no extra warning with it */
  quick: boolean;
  models: readonly { id: string; label: string }[];
  /** or: what other versions of the tool take instead; images: where the list says, below a model's name, whether it sees pictures */
  listModels: { argv: readonly string[]; or: readonly string[]; images: string | null } | null;
  status: { argv: readonly string[]; is: Match } | null;
  ask: Readonly<Record<"argv" | "model" | "read" | "noRead" | "mcp" | "end", readonly string[]>>;
  /** null when it cannot be given pictures */
  images: ImageRule | null;
  /** or: how other versions of the tool take the level, inside the name of the model */
  thinking: { levels: readonly string[]; default: string; argv: readonly string[]; or: string | null } | null;
  /** settings of this tool in the folder it works in: a project's own are taken away, as they could start programs */
  clear: readonly string[];
  /** settings the harness puts there instead, by path */
  settings: Readonly<Record<string, Json>>;
  /** the settings for its own empty folder, where it has nothing to read */
  alone: Readonly<Record<string, Json>>;
  /** it can only answer: it runs no commands, changes no files and sends nothing. Only then may a reminder use it. */
  onlyAnswers: boolean;
  events: readonly EventRule[];
  limits: LimitsRule | null;
  /** what to say when the tool has no way to report limits */
  noLimits: string | null;
  sessions: SessionRule | null;
  export: ExportRule | null;
}

/** What the page shows about one tool. */
export interface AssistantState { id: string; label: string; site: string; signIn: string; install: string | null; installed: boolean; signedIn: boolean | null; models: readonly { id: string; label: string }[]; takesMcp: boolean; noLimits: string | null }

export interface AskOptions {
  id: string;
  /** "default" leaves the choice to the tool */
  model: string;
  /** thinking/reasoning effort level, when the tool supports one */
  thinking?: string | null;
  prompt: string;
  /** pictures as data URLs, in the order the prompt speaks of them */
  images?: readonly string[];
  /** a folder it may read; without one it works in an empty folder */
  readFrom?: string | null;
  /** MCP servers the user picked, in the common mcpServers form, and the tools of theirs it may use */
  mcp?: { servers: Json; tools: readonly string[]; env: readonly string[] } | null;
  timeoutSec: number;
  signal?: AbortSignal | undefined;
  onText?: (text: string) => void;
  onThinking?: (text: string) => void;
  /** what the answer cost, once, when the tool says so */
  onUsage?: (use: TokenUse) => void;
  onRead?: (tool: string, target: string) => void;
}

/** env names variables passed on besides the usual ones. */
type RunOptions = Pick<exec.ExecOptions, "cwd" | "input" | "keepInputOpen" | "onOutput"> & { timeoutSec: number; env?: readonly string[]; signal?: AbortSignal | undefined };

/** @throws ParseError when assistants.json is wrong */
export function readAssistants(file: string = ASSISTANTS_FILE): Map<string, Assistant> {
  const raw = parse.object(readJson(file), "assistants");
  return new Map(Object.entries(raw).filter(([id]) => !id.startsWith("_")).map(([id, spec]) => [id, parseAssistant(id, spec)]));
}

function parseAssistant(id: string, raw: unknown): Assistant {
  if (!TOOL_URL.test(`tool:${id}`)) parse.fail(`assistants.${id}`, "a name of lower-case letters, digits and -", id);
  const h = parse.object(raw, id);
  parse.knownKeys(h, ["label", "command", "install", "places", "site", "atLeast", "signIn", "env", "contextTokens", "recommendedMode", "autoTrust", "ownCommands", "quick", "models", "listModels", "status", "ask", "thinking", "events", "limits", "noLimits", "sessions", "export"], id);
  const list = (from: Json, key: string, at: string): readonly string[] => parse.strings(from[key] ?? [], `${at}.${key}`);
  const text = (from: Json, key: string, at: string): string | null => (from[key] == null ? null : parse.str(from[key], `${at}.${key}`));
  const match = (value: unknown, at: string): Match => parse.object(value ?? {}, at);
  const windows = (value: unknown, at: string): WindowRule[] => parse.array(value ?? [], at).map((w, i) => {
    const r = parse.object(w, `${at}[${i}]`);
    const minutes = typeof r["minutes"] === "number" ? r["minutes"] : parse.str(r["minutes"], `${at}[${i}].minutes`);
    return { minutes, used: parse.str(r["used"], `${at}[${i}].used`), resets: text(r, "resets", at), whole: parse.int(r["whole"] ?? 100, `${at}[${i}].whole`, 1) };
  });
  const ask = parse.object(h["ask"], `${id}.ask`);
  parse.knownKeys(ask, ["argv", "model", "read", "noRead", "mcp", "end", "images", "clear", "settings", "alone", "onlyAnswers"], `${id}.ask`);
  const settings = parse.object(ask["settings"] ?? {}, `${id}.ask.settings`);
  const alone = parse.object(ask["alone"] ?? settings, `${id}.ask.alone`);
  const sessions = h["sessions"] == null ? null : parse.object(h["sessions"], `${id}.sessions`);
  const exported = h["export"] == null ? null : parse.object(h["export"], `${id}.export`);
  const places = (from: Json, key: string): { is: Match; at: string }[] => parse.array(from[key] ?? [], `${id}.sessions.${key}`).map((m, i) => {
    const o = parse.object(m, `${id}.sessions.${key}[${i}]`);
    return { is: match(o["is"], `${id}.sessions.${key}[${i}].is`), at: parse.str(o["at"], `${id}.sessions.${key}[${i}].at`) };
  });
  const status = h["status"] == null ? null : parse.object(h["status"], `${id}.status`);
  const listModelsRaw = h["listModels"] == null ? null : parse.object(h["listModels"], `${id}.listModels`);
  if (listModelsRaw !== null) parse.knownKeys(listModelsRaw, ["argv", "or", "images"], `${id}.listModels`);
  const limits = h["limits"] == null ? null : parse.object(h["limits"], `${id}.limits`);
  const thinkingRaw = h["thinking"] == null ? null : parse.object(h["thinking"], `${id}.thinking`);
  let thinking: Assistant["thinking"] = null;
  if (thinkingRaw !== null) {
    parse.knownKeys(thinkingRaw, ["levels", "default", "argv", "or"], `${id}.thinking`);
    const levels = list(thinkingRaw, "levels", `${id}.thinking`);
    for (const lv of levels) if (!THINKING_LEVEL_SET.has(lv)) parse.fail(`${id}.thinking.levels`, "one of off, low, medium, high, max", lv);
    const def = parse.str(thinkingRaw["default"], `${id}.thinking.default`);
    if (!levels.includes(def)) parse.fail(`${id}.thinking.default`, "one of the listed thinking levels", def);
    thinking = { levels, default: def, argv: list(thinkingRaw, "argv", `${id}.thinking`), or: text(thinkingRaw, "or", `${id}.thinking`) };
  }
  const pkg = text(h, "install", id);
  if (pkg !== null && !INSTALL_PKG.test(pkg)) parse.fail(`${id}.install`, "a valid npm package name", pkg);
  return {
    id, label: parse.str(h["label"], `${id}.label`), command: parse.str(h["command"], `${id}.command`), install: pkg, places: list(h, "places", id), site: parse.str(h["site"], `${id}.site`), atLeast: text(h, "atLeast", id),
    signIn: parse.str(h["signIn"], `${id}.signIn`), env: list(h, "env", id), contextTokens: parse.int(h["contextTokens"], `${id}.contextTokens`, 1024),
    recommendedMode: text(h, "recommendedMode", id),
    autoTrust: list(h, "autoTrust", id), ownCommands: h["ownCommands"] === true, quick: h["quick"] === true,
    models: parse.array(h["models"], `${id}.models`).map((m, i) => {
      const at = `${id}.models[${i}]`;
      const o = parse.object(m, at);
      return { id: parse.str(o["id"], `${at}.id`), label: parse.str(o["label"], `${at}.label`) };
    }),
    listModels: listModelsRaw === null ? null : { argv: list(listModelsRaw, "argv", `${id}.listModels`), or: list(listModelsRaw, "or", `${id}.listModels`), images: text(listModelsRaw, "images", `${id}.listModels`) },
    status: status === null ? null : { argv: list(status, "argv", `${id}.status`), is: match(status["is"], `${id}.status.is`) },
    ask: { argv: list(ask, "argv", id), model: list(ask, "model", id), read: list(ask, "read", id), noRead: list(ask, "noRead", id), mcp: list(ask, "mcp", id), end: list(ask, "end", id) },
    images: ask["images"] == null ? null : imageRule(ask["images"], `${id}.ask.images`),
    thinking,
    onlyAnswers: ask["onlyAnswers"] === true, clear: list(ask, "clear", id).map(inFolder), ...Object.fromEntries(Object.entries({ settings, alone }).map(([key, files]) => [key, Object.fromEntries(Object.entries(files).map(([path, value]) => [inFolder(path), parse.object(value, `${id}.ask.${key}.${path}`)]))])) as Pick<Assistant, "settings" | "alone">,
    events: parse.array(h["events"], `${id}.events`).map((e, i) => {
      const at = `${id}.events[${i}]`;
      const o = parse.object(e, at);
      parse.knownKeys(o, ["is", "each", "eachIs", "text", "thinking", "read", "target", "error", "block", "limits", "usage"], at);
      const usage = o["usage"] == null ? null : parse.object(o["usage"], `${at}.usage`);
      if (usage !== null) parse.knownKeys(usage, ["in", "out", "cached"], `${at}.usage`);
      return { is: match(o["is"], at), each: text(o, "each", at), eachIs: match(o["eachIs"], at), text: text(o, "text", at), thinking: text(o, "thinking", at), read: text(o, "read", at),
        target: list(o, "target", at), error: text(o, "error", at), block: o["block"] === true, limits: windows(o["limits"], `${at}.limits`),
        usage: usage === null ? null : { in: list(usage, "in", `${at}.usage`), out: list(usage, "out", `${at}.usage`), cached: list(usage, "cached", `${at}.usage`) } };
    }),
    limits: limits === null ? null : {
      argv: list(limits, "argv", `${id}.limits`), send: parse.array(limits["send"] ?? [], `${id}.limits.send`), answer: match(limits["answer"], `${id}.limits.answer`),
      windows: windows(limits["windows"], `${id}.limits.windows`),
      lines: parse.array(limits["lines"] ?? [], `${id}.limits.lines`).map((l, i) => {
        const o = parse.object(l, `${id}.limits.lines[${i}]`);
        return { minutes: parse.int(o["minutes"], `${id}.limits.lines[${i}].minutes`, 1), match: new RegExp(parse.str(o["match"], `${id}.limits.lines[${i}].match`), "m") };
      }),
    },
    noLimits: text(h, "noLimits", id),
    sessions: sessions === null ? null : {
      dir: parse.str(sessions["dir"], `${id}.sessions.dir`), env: text(sessions, "env", `${id}.sessions`), depth: parse.int(sessions["depth"], `${id}.sessions.depth`, 1),
      messages: places(sessions, "messages"), titles: places(sessions, "titles"), skip: parse.array(sessions["skip"] ?? [], `${id}.sessions.skip`).map((s, i) => match(s, `${id}.sessions.skip[${i}]`)),
      drop: sessions["drop"] == null ? null : new RegExp(parse.str(sessions["drop"], `${id}.sessions.drop`)),
    },
    export: exported === null ? null : { label: parse.str(exported["label"], `${id}.export.label`), has: parse.str(exported["has"], `${id}.export.has`), site: parse.str(exported["site"], `${id}.export.site`), how: parse.str(exported["how"], `${id}.export.how`) },
  };
}

function imageRule(raw: unknown, at: string): ImageRule {
  const o = parse.object(raw, at);
  parse.knownKeys(o, ["argv", "input", "image", "each", "say", "end"], at);
  const json = (key: string): Json | null => (o[key] == null ? null : parse.object(o[key], `${at}.${key}`));
  const rule = { argv: parse.strings(o["argv"] ?? [], `${at}.argv`), input: json("input"), image: json("image"), each: parse.strings(o["each"] ?? [], `${at}.each`),
    say: o["say"] == null ? null : parse.str(o["say"], `${at}.say`), end: o["end"] == null ? null : parse.strings(o["end"], `${at}.end`) };
  if ((rule.input === null) !== (rule.image === null) || (rule.end === null) !== (rule.say === null) || (rule.input === null && rule.each.length === 0 && rule.end === null)) {
    throw new ParseError(`${at}: give "input" with "image", or "each", or "say" with "end"`);
  }
  return rule;
}

/** @returns the tool a profile's baseUrl names, or null when it is a server */
export function toolOf(baseUrl: string): string | null { return TOOL_URL.exec(baseUrl)?.[1] ?? null; }

export class Assistants {
  readonly all: ReadonlyMap<string, Assistant>;
  readonly #env: exec.Env;
  readonly #dir: string;
  readonly #limits = new Map<string, Limits>();
  readonly #asking = new Map<string, Promise<Limits | null>>();
  /** which models see pictures, for the tools that say so */
  readonly #sight = new Map<string, ReadonlyMap<string, boolean>>();
  readonly #modelsCache = new Map<string, { at: number; ttl: number; list: readonly { id: string; label: string }[] }>();
  readonly #listing = new Map<string, Promise<readonly { id: string; label: string }[]>>();

  /** @param o.dir where its empty working folder goes, under .cache */
  /** programs whose version was checked */
  readonly #current = new Set<string>();
  /** assistants whose installed CLI rejected the thinking flag (e.g. older opencode without --variant) */
  /** tools whose installed version does not take the level as an option, and models that do not have a level */
  readonly #noThinking = new Set<string>();

  constructor(o: { env: exec.Env; dir: string; file?: string }) {
    this.all = readAssistants(o.file);
    this.#env = o.env;
    this.#dir = join(o.dir, "assistants");
  }

  /** @throws ParseError */
  get(id: string): Assistant {
    const found = this.all.get(id);
    if (found === undefined) throw new ParseError(`no assistant named ${JSON.stringify(id.slice(0, 40))}`);
    return found;
  }

  installed(id: string): boolean { return this.#find(this.get(id)) !== null; }

  /** @returns what is installed, and whether each one is signed in where it can say so */
  states(): Promise<AssistantState[]> {
    return Promise.all([...this.all.values()].map(async (a) => {
      const installed = this.#find(a) !== null;
      return { id: a.id, label: a.label, site: a.site, signIn: a.signIn, install: a.install === null ? null : `npm install -g ${a.install}`, installed, signedIn: installed ? await this.#signedIn(a) : null, models: installed ? await this.modelsOf(a.id) : a.models, takesMcp: a.ask.mcp.length > 0, noLimits: a.noLimits };
    }));
  }

  /** @returns static models plus any models reported by the tool's read-only listModels command (cached 5 min; failures 30 s) */
  modelsOf(id: string): Promise<readonly { id: string; label: string }[]> {
    const a = this.get(id);
    if (a.listModels === null || this.#find(a) === null) return Promise.resolve(a.models);
    const cached = this.#modelsCache.get(id);
    if (cached && Date.now() - cached.at < cached.ttl) return Promise.resolve(cached.list);
    let listing = this.#listing.get(id);
    if (listing === undefined) {
      const { argv, or } = a.listModels;
      listing = (async () => {
        try {
          let res = await this.#run(a, argv, { cwd: this.#empty(), timeoutSec: SHORT_SEC });
          if (!res.success && or.length > 0 && !res.timedOut) res = await this.#run(a, or, { cwd: this.#empty(), timeoutSec: SHORT_SEC });
          if (!res.success) {
            this.#modelsCache.set(id, { at: Date.now(), ttl: 30_000, list: a.models });
            return a.models;
          }
          const seen = new Set(a.models.map((m) => m.id));
          const dynamic = res.stdout.split(/\r?\n/)
            .map((line) => line.trim().split(/\s+/)[0] ?? "")
            .filter((m) => /^[a-z0-9_.-]+\/[a-z0-9_.:/-]+$/i.test(m) && ASSISTANT_MODEL.test(m) && !seen.has(m) && (seen.add(m), true))
            .slice(0, 40)
            .map((m) => ({ id: m, label: m }));
          const list = [...a.models, ...dynamic];
          if (a.listModels?.images != null) this.#sight.set(id, sightOf(res.stdout, a.listModels.images));
          this.#modelsCache.set(id, { at: Date.now(), ttl: LIMITS_TTL_MS, list });
          return list;
        } catch {
          this.#modelsCache.set(id, { at: Date.now(), ttl: 30_000, list: a.models });
          return a.models;
        }
      })().finally(() => this.#listing.delete(id));
      this.#listing.set(id, listing);
    }
    return listing;
  }

  /**
   * Whether this model of a tool can be given pictures. Where the tool lists what its models can do, that decides; a model
   * it does not list may be given them, and the tool itself says when that does not work.
   */
  async seesImages(id: string, model: string): Promise<boolean> {
    const a = this.get(id);
    if (a.images === null) return false;
    if (a.listModels?.images == null) return true;
    await this.modelsOf(id);
    return this.#sight.get(id)?.get(model) ?? true;
  }

  /** @returns the last limits a tool reported in this session */
  known(id: string): Limits | null { return this.#limits.get(id) ?? null; }

  /** Ask a tool how much of its plan is used. It asks no model, so it costs nothing. @returns null when it does not say */
  limits(id: string, refresh = false): Promise<Limits | null> {
    const a = this.get(id);
    const known = this.known(id);
    if (a.limits === null || (known !== null && !refresh && Date.now() - known.at < LIMITS_TTL_MS)) return Promise.resolve(known);
    let asking = this.#asking.get(id);
    if (asking === undefined) {
      asking = this.#readLimits(a, a.limits).catch((error: unknown) => {
        if (error instanceof ModelUnavailableError) return null;
        throw error;
      }).finally(() => this.#asking.delete(id));
      this.#asking.set(id, asking);
    }
    return asking;
  }

  /**
   * Ask a tool, and pass its answer on as it is written.
   * @returns the whole answer
   * @throws ModelUnavailableError when it cannot run, is not signed in, is at its limit, or gives no answer
   */
  async ask(o: AskOptions): Promise<string> {
    const a = this.get(o.id);
    if (!ASSISTANT_MODEL.test(o.model)) throw new ParseError(`model name ${JSON.stringify(o.model.slice(0, 60))} is not allowed`);
    const mcp = o.mcp && o.mcp.tools.length > 0 && a.ask.mcp.length > 0 ? o.mcp : null;
    const fill = (args: readonly string[], values: Record<string, string>): string[] => args.map((arg) => arg.replace(/\{(model|files?|tools|thinking)\}/g, (all, key: string) => values[key] ?? all));
    const pictures = a.images === null ? [] : (o.images ?? []).flatMap(pictureOf);
    const inFiles = a.images !== null && a.images.input === null ? pictures : [];
    const drop = `vb-pictures-${randomBytes(6).toString("hex")}`;
    const names = inFiles.map((p, i) => `${drop}/${i + 1}.${p.type.slice("image/".length).replace("jpeg", "jpg")}`);
    const shown = pictures.length === 0 ? null : a.images;
    const file = join(this.#dir, "mcp.json");
    if (mcp !== null) writeAtomic(file, JSON.stringify({ mcpServers: mcp.servers }));
    const [level, isOwnChoice] = [o.thinking != null && a.thinking?.levels.includes(o.thinking) ? o.thinking : null, o.model === "default"];
    // The ways to say how much to think: as an option, in the name of the model, or not at all.
    const inName = `${a.id} ${o.model} ${level}`;
    const ways: ("option" | "name" | "none")[] = level === null ? ["none"] : [...(this.#noThinking.has(a.id) ? [] : ["option" as const]), ...(a.thinking?.or == null || isOwnChoice || this.#noThinking.has(inName) ? [] : ["name" as const]), "none"];
    const buildArgs = (way: "option" | "name" | "none"): string[] => {
      const thinkingArgs = way === "option" && a.thinking !== null && level !== null ? fill(a.thinking.argv, { thinking: level }) : [];
      const model = way === "name" ? fill([a.thinking?.or ?? "{model}"], { model: o.model, thinking: level ?? "" })[0]! : o.model;
      return [...a.ask.argv, ...(shown?.argv ?? []), ...names.flatMap((name) => fill(shown?.each ?? [], { file: name })), ...(isOwnChoice ? [] : fill(a.ask.model, { model })), ...thinkingArgs, ...(o.readFrom ? a.ask.read : a.ask.noRead),
        ...(mcp === null ? [] : fill(a.ask.mcp, { file, tools: mcp.tools.join(",") })), ...(shown?.end == null ? a.ask.end : fill(shown.end, { files: names.map((name) => fill([shown.say ?? "{file}"], { file: name })[0]).join(" ") }))];
    };
    await this.#checkVersion(a);
    const folder = this.#workIn(a, o.readFrom ?? null);
    const input = shown?.input == null ? o.prompt : `${JSON.stringify(filled(shown.input, { "{prompt}": o.prompt, "{images}": pictures.map((p) => filled(shown.image, { "{type}": p.type, "{data}": p.data })) }))}\n`;
    const runOnce = async (way: "option" | "name" | "none") => {
      let [text, failure] = ["", ""];
      let used = null as TokenUse | null;
      const take = (event: unknown): void => {
        for (const rule of a.events) {
          if (!matches(event, rule.is)) continue;
          for (const item of rule.each === null ? [event] : listOf(at(event, rule.each)).filter((i) => matches(i, rule.eachIs))) {
            const say = (path: string | null, before: boolean): string => {
              const value = path === null ? undefined : at(item, path);
              return typeof value !== "string" || value === "" ? "" : `${rule.block && before ? "\n\n" : ""}${value}`;
            };
            const [words, thought] = [say(rule.text, text !== ""), say(rule.thinking, true)];
            if (words !== "") {
              text += words;
              o.onText?.(words);
            }
            if (thought !== "") o.onThinking?.(thought);
            if (rule.read !== null) o.onRead?.(String(at(item, rule.read) ?? "").slice(0, 60), String(rule.target.map((p) => at(item, p)).find((v) => typeof v === "string") ?? "").slice(0, 120));
            if (rule.error !== null) failure = String(at(item, rule.error) ?? (failure || "it reported an error"));
            if (rule.usage !== null) used = sumUse([used, useOf(item, rule.usage)]);
            if (rule.limits.length > 0) this.#keep(a.id, rule.limits.flatMap((w) => windowOf(event, w) ?? []));
          }
        }
      };
      const lines = new Lines(take);
      const r = await this.#run(a, buildArgs(way), { cwd: folder, timeoutSec: o.timeoutSec, input, onOutput: (chunk) => lines.feed(chunk), env: mcp?.env ?? [], signal: o.signal });
      lines.end();
      return { r, text, failure, used };
    };
    let attempt;
    try {
      // The files are there only while it answers. The folder is its own, or a copy of a project: never the user's.
      if (names.length > 0) fs.mkdirSync(join(folder, drop), { recursive: true });
      names.forEach((name, i) => fs.writeFileSync(join(folder, name), Buffer.from(inFiles[i]?.data ?? "", "base64")));
      attempt = await runOnce(ways[0]!);
      for (const [i, way] of ways.slice(1).entries()) {
        const refused = attempt.failure || attempt.r.stderr;
        if (o.signal?.aborted || attempt.r.success || attempt.text.trim() !== "" || !/unrecognized (?:flag|option)|unknown (?:flag|option)|variant (?:unavailable|not found)/i.test(refused)) break;
        this.#noThinking.add(ways[i] === "option" ? a.id : inName);
        attempt = await runOnce(way);
      }
      // Some models now and then end without a word. Asking once more helps, and the user need not do it.
      if (!o.signal?.aborted && attempt.r.success && attempt.failure === "" && attempt.text.trim() === "") {
        const [last, before] = [ways.find((w) => w === "none" || !this.#noThinking.has(w === "option" ? a.id : inName))!, attempt.used];
        attempt = await runOnce(last);
        attempt.used = sumUse([before, attempt.used]);
      }
    } finally {
      if (names.length > 0) fs.rmSync(join(folder, drop), { recursive: true, force: true });
    }
    const { r, text, failure, used } = attempt;
    if (o.signal?.aborted) return text;
    if (r.timedOut) throw new ModelUnavailableError(`${a.label} gave no answer in ${o.timeoutSec} s`);
    if (failure !== "" || (!r.success && text.trim() === "")) {
      const why = failure || r.stderr.trim().split("\n").slice(-3).join(" ") || `it ended with status ${r.exitCode}`;
      throw new ModelUnavailableError(`${a.label} could not answer: ${redact(why).slice(0, 300)}`);
    }
    if (text.trim() === "") throw new ModelUnavailableError(`${a.label} gave an empty answer`);
    if (used !== null) o.onUsage?.(used);
    return text;
  }

  async #signedIn(a: Assistant): Promise<boolean | null> {
    if (a.status === null) return null;
    try {
      const r = await this.#run(a, a.status.argv, { cwd: this.#empty(), timeoutSec: SHORT_SEC });
      // Only the yes or no is used: the answer may also hold the account's name.
      return r.success && (Object.keys(a.status.is).length === 0 || matches(jsonIn(r.stdout), a.status.is));
    } catch (error) {
      if (error instanceof ModelUnavailableError) return null;
      throw error;
    }
  }

  async #readLimits(a: Assistant, rule: LimitsRule): Promise<Limits | null> {
    const found: LimitWindow[] = [];
    const answered = new AbortController();
    const lines = new Lines((event) => {
      if (rule.send.length === 0 || !matches(event, rule.answer)) return;
      found.push(...rule.windows.flatMap((w) => windowOf(event, w) ?? []));
      answered.abort(); // a tool that serves requests would wait for the next one
    });
    const r = await this.#run(a, rule.argv, { cwd: this.#empty(), timeoutSec: SHORT_SEC, onOutput: (chunk) => lines.feed(chunk), signal: answered.signal,
      ...(rule.send.length === 0 ? {} : { input: rule.send.map((m) => `${JSON.stringify(m)}\n`).join(""), keepInputOpen: true }) });
    for (const { minutes, match } of rule.lines) {
      const [, used, resets] = match.exec(r.stdout.replaceAll("\r", "")) ?? [];
      if (used !== undefined) found.push({ minutes, used: Math.min(100, Number(used)), resets: resets ?? null });
    }
    return this.#keep(a.id, found);
  }

  #keep(id: string, windows: LimitWindow[]): Limits | null {
    if (windows.length === 0) return this.known(id);
    // A reply may bring only one of the windows along: the others stay as they were.
    const others = (this.known(id)?.windows ?? []).filter((w) => !windows.some((n) => n.minutes === w.minutes));
    const limits = { windows: [...windows, ...others], at: Date.now() };
    this.#limits.set(id, limits);
    return limits;
  }

  // An old version may not know the settings that keep it to reading, and would go on without them.
  async #checkVersion(a: Assistant): Promise<void> {
    const cli = this.#find(a);
    if (a.atLeast === null || cli === null || this.#current.has(cli)) return;
    const version = /\d+(?:\.\d+)+/.exec((await this.#run(a, ["--version"], { cwd: this.#empty(), timeoutSec: SHORT_SEC })).stdout)?.[0];
    if (version === undefined || isOlder(version, a.atLeast)) {
      throw new ModelUnavailableError(`${a.label} ${version ?? "(unknown version)"} cannot be kept from running commands. Update it to ${a.atLeast} or newer: ${a.site}`);
    }
    this.#current.add(cli);
  }

  /** Install an assistant's CLI globally via npm, only after the user clicks Install (I4, I10). */
  async install(id: string): Promise<{ ok: boolean; output: string; installed: boolean }> {
    const a = this.get(id);
    if (a.install === null || !INSTALL_PKG.test(a.install)) throw new ParseError(`${a.label} must be installed from ${a.site}`);
    const options: exec.ExecOptions = { cwd: this.#empty(), env: gateEnv(this.#env, PROXY_ENV), timeoutSec: INSTALL_SEC, maxOutput: 262_144 };
    try {
      const r = await this.#exec(["npm", "install", "-g", a.install], options);
      const output = redact(`${r.stdout}\n${r.stderr}`).trim().slice(-4000);
      return { ok: r.success, output, installed: this.#find(a) !== null };
    } catch (error) {
      if (error instanceof CommandNotFoundError || error instanceof UnsafeArgumentError) return { ok: false, output: redact(error.message), installed: false };
      throw error;
    }
  }

  async #run(a: Assistant, args: readonly string[], { env = [], signal, ...rest }: RunOptions): Promise<exec.ExecResult> {
    const cli = this.#find(a);
    if (cli === null) throw new ModelUnavailableError(`${a.label} is not installed on this computer`);
    const options: exec.ExecOptions = { ...rest, env: gateEnv(this.#env, [...PROXY_ENV, ...a.env, ...env]), maxOutput: MAX_OUTPUT, ...(signal ? { signal } : {}) };
    try {
      return await this.#exec([cli, ...args], options);
    } catch (error) {
      if (error instanceof CommandNotFoundError || error instanceof UnsafeArgumentError) throw new ModelUnavailableError(`${a.label} could not be started: ${messageOf(error)}`);
      throw error;
    }
  }

  // The one place a tool (or its user-confirmed installer) is started. Arguments come from assistants.json only.
  #exec(argv: readonly string[], options: exec.ExecOptions): Promise<exec.ExecResult> {
    return exec.run(argv, options);
  }

  #find(a: Assistant): string | null {
    const onPath = exec.resolveExecutable(a.command, { path: exec.envLookup(this.#env, "PATH"), pathext: exec.envLookup(this.#env, "PATHEXT") });
    if (onPath !== null) return onPath;
    const names = exec.isWindows() ? [`${a.command}.exe`, `${a.command}.cmd`] : [a.command];
    const dirs: string[] = [];
    const home = exec.envLookup(this.#env, "USERPROFILE") ?? exec.envLookup(this.#env, "HOME");
    if (home !== undefined) {
      for (const place of a.places) dirs.push(join(home, place));
      if (exec.isWindows()) dirs.push(join(home, "AppData", "Roaming", "npm"));
    }
    if (exec.isWindows()) {
      const appdata = exec.envLookup(this.#env, "APPDATA");
      if (appdata !== undefined && appdata !== "") dirs.push(join(appdata, "npm"));
    }
    return dirs.flatMap((dir) => [dir, ...names.map((n) => join(dir, n))]).find(isFile) ?? null;
  }

  // The copy it reads, or an empty folder of its own, with only the harness's settings for this tool in it.
  #workIn(a: Assistant, readFrom: string | null): string {
    // A tool may keep the settings of a folder in mind, so other settings get another folder.
    const settings = readFrom === null ? a.alone : a.settings;
    const dir = readFrom ?? join(this.#dir, "work", `${a.id}-${createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 8)}`);
    // The settings are written first and never missing for a moment: another question may be starting in the same folder.
    const kept = Object.keys(settings);
    for (const [path, value] of Object.entries(settings)) {
      fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeAtomic(join(dir, path), JSON.stringify(value));
    }
    for (const path of a.clear) clearExcept(dir, path, kept);
    if (readFrom === null) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  #empty(): string {
    const dir = join(this.#dir, "empty");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
}

function isOlder(version: string, than: string): boolean {
  const [a, b] = [version, than].map((v) => v.split(".").map(Number)) as [number[], number[]];
  const at = b.findIndex((n, i) => (a[i] ?? 0) !== n);
  return at !== -1 && (a[at] ?? 0) < (b[at] ?? 0);
}

/** Deletes a file or folder, but not the files in `kept`. */
function clearExcept(dir: string, path: string, kept: readonly string[]): void {
  if (kept.includes(path)) return;
  if (kept.some((k) => k.startsWith(`${path}/`))) for (const name of fs.readdirSync(join(dir, path))) clearExcept(dir, `${path}/${name}`, kept);
  else fs.rmSync(join(dir, path), { recursive: true, force: true });
}

/** @throws ParseError for a path that leaves the folder */
function inFolder(path: string): string {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").some((p) => p === "." || p === "..")) throw new ParseError(`${JSON.stringify(path)}: not a path inside the folder`);
  return path;
}

/** Puts chunks of output together into lines, and reads each as JSON. Lines that are not JSON are ignored. */
class Lines {
  readonly #take: (event: unknown) => void;
  #rest = "";

  constructor(take: (event: unknown) => void) {
    this.#take = take;
  }

  feed(chunk: string): void {
    const lines = (this.#rest + chunk).split("\n");
    this.#rest = lines.pop() ?? "";
    if (this.#rest.length > MAX_LINE) this.#rest = "";
    lines.forEach((l) => this.#line(l));
  }

  end(): void {
    this.#line(this.#rest);
    this.#rest = "";
  }

  #line(line: string): void {
    const event = jsonIn(line);
    if (event !== null) this.#take(event);
  }
}

/** @returns a data URL's parts; nothing for anything else */
function pictureOf(url: string): { type: string; data: string }[] {
  const [, type, data] = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url) ?? [];
  return type === undefined || data === undefined ? [] : [{ type, data }];
}

/** @returns value with each string that is a key of `values` replaced; a list put in a list becomes part of it */
function filled(value: unknown, values: Json): unknown {
  if (typeof value === "string") return Object.hasOwn(values, value) ? values[value] : value;
  if (Array.isArray(value)) return value.flatMap((v) => filled(v, values));
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(v, values)])) : value;
}

/** Reads a list of models where each name is followed by what is known of it, as JSON. */
function sightOf(output: string, path: string): Map<string, boolean> {
  const parts = output.replaceAll("\r", "").split(/^(?=[\w.-]+\/[\w.:/-]+$)/m);
  return new Map(parts.flatMap((part): [string, boolean][] => {
    const end = part.indexOf("\n");
    const sees = end < 0 ? undefined : at(jsonIn(part.slice(end)), path);
    return typeof sees === "boolean" ? [[part.slice(0, end).trim(), sees]] : [];
  }));
}

function jsonIn(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const at = parse.valueAt;

function matches(value: unknown, wanted: Match): boolean { return Object.entries(wanted).every(([path, want]) => at(value, path) === want); }

function listOf(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

// Null when the event does not count what was read; a tool that names no reuse has none.
export function useOf(event: unknown, rule: UsageRule): TokenUse | null {
  const add = (paths: readonly string[]): number | null => {
    const found = paths.flatMap((p) => tokenCount(at(event, p)) ?? []);
    return found.length === 0 ? null : found.reduce((a, b) => a + b, 0);
  };
  const read = add(rule.in);
  return read === null ? null : { in: read, out: add(rule.out) ?? 0, cached: Math.min(add(rule.cached) ?? 0, read) };
}

function windowOf(event: unknown, rule: WindowRule): LimitWindow | null {
  const used = at(event, rule.used);
  const minutes = typeof rule.minutes === "number" ? rule.minutes : at(event, rule.minutes);
  if (typeof used !== "number" || !Number.isFinite(used) || typeof minutes !== "number") return null;
  const resets = rule.resets === null ? null : at(event, rule.resets);
  return { minutes, used: Math.max(0, Math.min(100, Math.round((100 * used) / rule.whole))), resets: typeof resets === "number" ? resets * 1000 : null };
}
