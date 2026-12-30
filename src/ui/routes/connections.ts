// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../../errors.ts";
import { join } from "../../fsx.ts";
import { McpClient } from "../../mcp.ts";
import { type Json, isObject } from "../../parse.ts";
import { ASSISTANT_MODEL, type Assistants, type Limits, toolOf } from "../../providers/assistants.ts";
import { connectAssistant, disconnectAssistant, updateExtras } from "../../providers/setup.ts";
import { type Skills, skillStates } from "../../skills.ts";
import type { ModelChoice } from "../chats.ts";
import { fetchGitHubSkills } from "../github-skills.ts";
import { bodyOf, errorReply, jsonReply } from "../http.ts";
import type { Routes, Core } from "./core.ts";

export interface ConnectionRouteNeeds extends Pick<Core, "env" | "file" | "home" | "http" | "load" | "loaded" | "ready"> {
  assistants: Assistants;
  nameOf: (choice: ModelChoice) => string;
  skills: Skills;
}

/** Assistants and their limits, tool servers and skills. */
export class ConnectionRoutes {
  readonly #p: ConnectionRouteNeeds;

  constructor(needs: ConnectionRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/assistants$/, async () => jsonReply(await this.#assistantList())],
    ["POST", /^\/api\/assistants\/(connect|disconnect)$/, async (r, [action]) => jsonReply(await this.#connect(action, bodyOf(r)))],
    ["GET", /^\/api\/limits$/, async (r) => jsonReply(await this.#limits(r.query["refresh"] === "1"))],
    ["GET", /^\/api\/connections$/, () => jsonReply(this.#connections())],
    ["GET", /^\/api\/connections\/skills\/([a-zA-Z0-9_-]{1,64})$/, (_, [name = ""]) => {
      const detail = this.#p.skills.detail(name);
      return detail === null ? errorReply(404, "skill not found") : jsonReply({ ...detail });
    }],
    ["POST", /^\/api\/connections\/skills\/github$/, async (r) => (r.remote ? errorReply(403, "importing skills is only available on this computer") : jsonReply(await this.#importGithubSkill(bodyOf(r))))],
    ["POST", /^\/api\/connections$/, (r) => jsonReply(this.#saveConnections(bodyOf(r)))],
    ["POST", /^\/api\/connections\/test$/, async (r) => jsonReply(await this.#testServer(String(bodyOf(r)["name"] ?? "")))],
  ];

  /** Profiles that are assistants, by profile name. */
  connected(): { profile: string; id: string; label: string; model: string; recommendedMode: string | null; models: readonly { id: string; label: string }[]; plans: boolean; builds: boolean; quick: boolean }[] {
    const roles = this.#p.loaded()?.config.roles;
    return [...(this.#p.loaded()?.config.profiles.values() ?? [])].flatMap((p) => {
      const id = toolOf(p.baseUrl);
      const a = id === null ? undefined : this.#p.assistants.all.get(id);
      return a === undefined ? [] : [{ profile: p.name, id: a.id, label: a.label, model: p.model, recommendedMode: a.recommendedMode, models: a.models, plans: roles?.planner === p.name && roles?.implementer !== p.name, builds: roles?.implementer === p.name, quick: a.quick }];
    });
  }

  async #assistantList(): Promise<Json[]> {
    const [states, connected] = [await this.#p.assistants.states(), this.connected()];
    const { config } = this.#p.loaded() ?? {};
    return states.map((s) => {
      const mine = connected.find((c) => c.profile === s.id && c.id === s.id);
      return { ...s, connected: mine !== undefined, model: mine?.model ?? "default", helper: config?.helpers.includes(s.id) ?? false, plans: config?.roles.planner === s.id && config?.roles.implementer !== s.id, builds: config?.roles.implementer === s.id };
    });
  }

  async #connect(action: string | undefined, data: Json): Promise<Json[]> {
    const { id } = this.#p.assistants.get(String(data["id"] ?? ""));
    if (action === "disconnect") disconnectAssistant(this.#p.file, id);
    else {
      if (!this.#p.assistants.installed(id)) throw new ParseError("install it first, then look again");
      const model = data["model"] === undefined ? undefined : String(data["model"]).trim() || "default";
      if (model !== undefined && !ASSISTANT_MODEL.test(model)) throw new ParseError("that is not a model name");
      connectAssistant(this.#p.file, id, { model, helper: typeof data["helper"] === "boolean" ? data["helper"] : undefined, everything: data["everything"] === true, recommendedMode: this.#p.assistants.get(id).recommendedMode });
    }
    this.#p.load();
    return this.#assistantList();
  }

  // One entry per tool, however many profiles use it. Asking costs nothing: no model is involved.
  async #limits(refresh: boolean): Promise<Json[]> {
    const tools = new Map(this.connected().map((c) => [c.id, c.label]));
    return Promise.all([...tools].map(async ([id, label]) => {
      const limits: Limits | null = await this.#p.assistants.limits(id, refresh);
      return { id, label, windows: limits?.windows ?? [], at: limits?.at ?? null, never: this.#p.assistants.get(id).noLimits !== null, why: limits === null ? this.#p.assistants.get(id).noLimits ?? "It did not say. Is it signed in?" : null };
    }));
  }

  #connections(): Json {
    const { config, suggestions } = this.#p.ready();
    return { chat: config.chat, canSuggest: suggestions.model(null) !== null, helpers: config.helpers, profiles: [...config.profiles.values()].map((p) => ({ name: p.name, model: this.#p.nameOf({ profile: p.name, model: p.model }), assistant: toolOf(p.baseUrl) !== null })),
      skills: skillStates(this.#p.skills, config.skills), skillsFolder: join(this.#p.home, "skills"),
      servers: [...config.mcp.values()].map((s) => ({ ...s, keySet: s.keyEnv === null ? null : Boolean(this.#p.env[s.keyEnv]) })) };
  }

  #saveConnections(data: Json): Json {
    this.#p.ready();
    const part = (key: string): Json | undefined => (isObject(data[key]) ? data[key] : undefined);
    const [skill, server, createSkill] = [part("skill"), part("server"), part("createSkill")];
    const deleteSkill = typeof data["deleteSkill"] === "string" ? data["deleteSkill"] : undefined;
    let skillToggle = skill === undefined ? undefined : { name: String(skill["name"]), on: skill["on"] === true };
    if (createSkill !== undefined) {
      const saved = this.#p.skills.save(String(createSkill["name"] ?? ""), String(createSkill["description"] ?? ""), String(createSkill["body"] ?? ""));
      if (createSkill["on"] !== false) skillToggle = { name: saved.name, on: true };
    }
    if (deleteSkill !== undefined) {
      this.#p.skills.remove(deleteSkill);
      skillToggle = { name: deleteSkill, on: false };
    }
    updateExtras(this.#p.file, { chat: part("chat"), rewards: part("rewards"), helpers: Array.isArray(data["helpers"]) ? data["helpers"].map(String) : undefined,
      skill: skillToggle,
      server: server === undefined ? undefined : { name: String(server["name"]), value: isObject(server["value"]) ? server["value"] : null } });
    this.#p.load();
    return this.#connections();
  }

  async #importGithubSkill(data: Json): Promise<Json> {
    this.#p.ready();
    const res = await fetchGitHubSkills(String(data["url"] ?? ""), this.#p.http);
    return res.kind === "skill" ? { kind: "skill", skill: res.skill } : { kind: "list", repo: res.repo, items: res.items };
  }

  async #testServer(name: string): Promise<Json> {
    const server = this.#p.ready().config.mcp.get(name);
    if (server === undefined) throw new ParseError("no such server");
    if (server.url === null) throw new ParseError("a program is started by an assistant, so it cannot be tried here");
    const all = await new McpClient(server, this.#p.http, this.#p.env).allTools();
    const allowed = (server.tools === "read" ? all.filter((t) => t.readOnly) : all).slice(0, 40);
    return {
      total: all.length,
      tools: allowed.map(({ name: tool, description, readOnly }) => ({ name: tool, description, readOnly })),
    };
  }
}
