// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { checkSetup, isReady } from "../../doctor.ts";
import { ConfigError, ParseError, messageOf } from "../../errors.ts";
import { isFile } from "../../fsx.ts";
import { placeOf } from "../../model/place.ts";
import { describeCapabilities } from "../../model/probe.ts";
import { type Profile, ENV_NAME } from "../../model/profiles.ts";
import { SECOND_PROFILE, SECOND_ROLES, currentMode, primaryProfile, secondProfile } from "../../modes.ts";
import { type Json, isObject } from "../../parse.ts";
import { actionArgv, lmStudioModels, runAction } from "../../providers/actions.ts";
import { type Assistants, toolOf } from "../../providers/assistants.ts";
import { type DetectOptions, type Provider, detectCustom, detectLocal, stripSlash } from "../../providers/detect.ts";
import { readConfigJson, replaceConfig, updateSettings, useModel } from "../../providers/setup.ts";
import { type Reply, bodyOf, jsonReply } from "../http.ts";
import { MODEL_ID, defaultThinkingFor } from "../model-choice.ts";
import { type Core, type Routes, modeList } from "./core.ts";

export interface ModelRouteNeeds extends Pick<Core, "env" | "file" | "home" | "http" | "load" | "loaded" | "ready"> {
  assistants: Assistants;
  detect: Pick<DetectOptions, "clis" | "urls"> | undefined;
  onlyAnswers: (profile: Profile) => boolean;
}

function keyName(given: unknown): string | null {
  const name = String(given ?? "");
  if (name !== "" && !ENV_NAME.test(name)) throw new ParseError("give the name of an env var, not a key");
  return name === "" ? null : name;
}

/** Models and settings: where a model runs, which one is used, how careful runs are, and the check of the setup. */
export class ModelRoutes {
  readonly #p: ModelRouteNeeds;
  /** the last model check: probing, done or error */
  probing: Json | null = null;

  constructor(needs: ModelRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/probe$/, () => jsonReply(this.probing ?? {})],
    ["GET", /^\/api\/providers$/, async () => jsonReply(await this.#providers())],
    ["POST", /^\/api\/providers\/custom$/, async (r) => jsonReply(await this.#custom(bodyOf(r)))],
    ["POST", /^\/api\/providers\/action$/, async (r) => jsonReply(await this.#providerAction(bodyOf(r)))],
    ["POST", /^\/api\/providers\/use$/, async (r) => jsonReply(await this.#useProvider(bodyOf(r)))],
    ["GET", /^\/api\/settings$/, () => jsonReply(this.#settings())],
    ["POST", /^\/api\/settings$/, (r) => this.#saveSettings(bodyOf(r))],
    ["GET", /^\/api\/config$/, () => jsonReply({ text: isFile(this.#p.file) ? fs.readFileSync(this.#p.file, "utf8") : "" })],
    ["POST", /^\/api\/config$/, (r) => {
      const { text } = bodyOf(r);
      if (typeof text !== "string") throw new ParseError("the config comes as text");
      replaceConfig(this.#p.file, text, this.#p.env);
      this.#p.load();
      return jsonReply(this.#settings());
    }],
    ["GET", /^\/api\/doctor$/, async (r) => jsonReply(await this.#doctor(r.query["project"]))],
  ];

  // Each model, with where it runs, whether a reminder may use it, and what thinking levels it accepts.
  async modelList(fast = false): Promise<Json[]> {
    const { config, conversation } = this.#p.loaded() ?? {};
    const list = fast ? (conversation?.cachedModels() ?? []) : (await conversation?.models() ?? []);
    return list.map((m) => {
      const profile = config!.profiles.get(m.profile)!;
      const tool = toolOf(profile.baseUrl);
      const a = tool === null ? null : this.#p.assistants.get(tool);
      const thinkingLevels = a !== null ? [...(a.thinking?.levels ?? [])] : ["off", "low", "medium", "high"];
      const defaultThinking = defaultThinkingFor(profile, a !== null ? (a.thinking?.default ?? null) : undefined);
      return { ...m, place: placeOf(profile, m.model), reminds: m.model !== "auto" && this.#p.onlyAnswers(profile), thinkingLevels, defaultThinking };
    });
  }

  #providers(): Promise<Provider[]> { return detectLocal({ http: this.#p.http, env: this.#p.env, ...this.#p.detect }); }

  #custom(data: Json): Promise<Provider> {
    const url = String(data["baseUrl"] ?? "").trim();
    if (!/^https?:\/\/[\w.:[\]-]+(?:\/[\w./-]*)?$/.test(url)) throw new ParseError("an http(s) URL such as http://127.0.0.1:8080/v1");
    const key = keyName(data["keyEnv"]);
    return detectCustom(this.#p.http, url, key === null ? null : this.#p.env[key]);
  }

  async #providerAction(data: Json): Promise<Json> {
    const [kind, action, model] = [String(data["kind"]), String(data["action"]), data["model"] ?? null];
    actionArgv(kind, action, model); // refuses anything not on the list, before looking for the tool
    const cli = (await this.#providers()).find((p) => p.kind === kind)?.cli;
    if (!cli) throw new ParseError(`${kind.slice(0, 20)} was not found on this machine`);
    const outcome = await runAction({ cli, kind, action, model, env: this.#p.env, cwd: this.#p.home });
    return { ...outcome, ...(kind === "lmstudio" && action === "ls" ? { models: lmStudioModels(outcome.output) } : {}) };
  }

  // Write the chosen model into the config, then find out what it can do. With "async": true the page asks for progress.
  async #useProvider(data: Json): Promise<Json> {
    const kind = ["lmstudio", "ollama"].find((k) => k === data["kind"]) ?? "custom";
    const model = String(data["model"] ?? "");
    if (!MODEL_ID.test(model)) throw new ParseError("choose a model");
    const second = data["as"] === "second";
    const baseUrl = kind === "custom" ? stripSlash(String(data["baseUrl"] ?? "")) : (await this.#providers()).find((p) => p.kind === kind)?.baseUrl ?? "";
    if (!/^https?:\/\//.test(baseUrl)) throw new ParseError("an http(s) URL");
    useModel(this.#p.file, { name: kind, baseUrl, model, keyEnv: keyName(data["keyEnv"]), second, primary: !second });
    this.#p.load();
    const { config, probe } = this.#p.ready();
    const name = second ? SECOND_PROFILE : kind;
    const profile = config.profiles.get(name);
    if (profile === undefined) throw new ConfigError(`profile ${name} was not saved`);
    const started: Json = { status: "probing", profile: name, model, second };
    this.probing = started;
    const finish = (end: Json): Json => {
      if (this.probing === started) this.probing = end; // unless another model was chosen meanwhile
      return end;
    };
    const work = probe.call(profile, true).then((caps) => finish({ status: "done", profile: name, model: caps.modelId, summary: describeCapabilities(caps), second }));
    const fail = (error: unknown): Json => finish({ status: "error", profile: name, model, error: messageOf(error).slice(0, 200), second });
    if (data["async"] === true) {
      void work.catch(fail);
      return started;
    }
    return work.catch((error: unknown) => {
      fail(error);
      throw error;
    });
  }

  // Nothing secret is in it: a profile's key variable is left out, even though it is only a name (I12).
  #settings(): Json {
    if (!isFile(this.#p.file)) return { configured: false };
    const cfg = this.rawConfig();
    if (cfg === null) return { configured: false, error: "config.json is not valid JSON" };
    const profiles = isObject(cfg["profiles"]) ? cfg["profiles"] : {};
    const figma = typeof cfg["figmaTokenEnv"] === "string" ? cfg["figmaTokenEnv"] : "FIGMA_TOKEN";
    return { configured: true, mode: currentMode(cfg), review: cfg["review"] ?? "full", modes: modeList(), first: primaryProfile(cfg), second: secondProfile(cfg), secondRoles: SECOND_ROLES,
      runMode: cfg["mode"] ?? "pipeline", figma: { env: figma, set: Boolean(this.#p.env[figma]) },
      profiles: Object.entries(profiles).map(([profile, p]) => ({ profile, model: isObject(p) ? p["model"] : null, baseUrl: isObject(p) ? p["baseUrl"] : null })) };
  }

  #saveSettings(data: Json): Reply {
    const text = (key: string): string | undefined => (data[key] == null ? undefined : String(data[key]));
    updateSettings(this.#p.file, { mode: text("mode"), runMode: text("runMode"), second: "second" in data ? text("second") || null : undefined });
    this.#p.load();
    return jsonReply(this.#settings());
  }

  async #doctor(project = ""): Promise<Json> {
    const repo = project === "" ? null : this.#p.loaded()?.projects.find(project).path ?? null;
    const checks = await checkSetup({ configPath: this.#p.file, env: this.#p.env, repo, http: this.#p.http });
    return { ready: isReady(checks), project: repo === null ? null : project, checks };
  }

  rawConfig(): Json | null {
    try {
      return readConfigJson(this.#p.file);
    } catch {
      return null;
    }
  }
}
