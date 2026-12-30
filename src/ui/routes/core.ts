// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../../config.ts";
import type { Env } from "../../exec.ts";
import type { HttpLike } from "../../model/http.ts";
import type { Probe } from "../../model/probe.ts";
import { MODES } from "../../modes.ts";
import type { Json } from "../../parse.ts";
import type { ProjectPlan, Projects } from "../../projects.ts";
import type { Builds } from "../builds.ts";
import type { Chats } from "../chats.ts";
import type { Conversation } from "../conversation.ts";
import { type Reply, type Request, jsonReply } from "../http.ts";
import type { Suggestions } from "../suggestions.ts";

/** What needs a valid config: all of it is replaced when the config changes. */
export interface Loaded { config: Config; projects: Projects; conversation: Conversation; probe: Probe; suggestions: Suggestions }
export type Handler = (request: Request, args: string[]) => Promise<Reply> | Reply;
export type Routes = readonly (readonly [method: string, path: RegExp, handler: Handler])[];

/** What the areas of the app share. Each one names the parts it uses, and gets no more (see its "Needs"). */
export interface Core {
  /** the folder of config.json, with chats/, runs/ and .cache/ next to it */
  readonly home: string;
  readonly file: string;
  readonly env: Env;
  readonly http: HttpLike;
  readonly chats: Chats;
  readonly builds: Builds;
  readonly demos: Builds;
  /** null without a config */
  loaded(): Loaded | null;
  /** @throws ConfigError without a config */
  ready(): Loaded;
  /** read the config again after it changed */
  load(): void;
  /** where a run belongs: the user's builds or the demo's */
  buildsOf(id: string): Builds;
}

/** Safe git branch name extracted from a run record, or null when missing/unsafe. */
export function branchOf(run: Json): string | null {
  return typeof run["branch"] === "string" && /^[\w./-]+$/.test(run["branch"]) && !run["branch"].startsWith("-") ? run["branch"] : null;
}

export function modeList(): Json[] { return [...MODES].map(([id, { label, text }]) => ({ id, label, text })); }

export function askFirst(plan: ProjectPlan, note: string | null = null): Reply { return jsonReply({ confirm: { ...plan, ...(note === null ? {} : { note }) } }, 409); }
