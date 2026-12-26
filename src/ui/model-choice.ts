// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Config } from "../config.ts";
import { type Profile, ROLES, type Role } from "../model/profiles.ts";
import { isObject } from "../parse.ts";
import { type ModelChoice, type ThinkingLevel, isThinkingLevel } from "./chats.ts";

/** Valid model identifier accepted from the UI composer and settings forms. */
export const MODEL_ID = /^[\w.:/@-]{1,200}$/;

const THINKING_TO_EFFORT: Record<ThinkingLevel, Profile["thinking"]["effort"]> = {
  off: "none",
  low: "low",
  medium: "medium",
  high: "high",
  max: "xhigh",
};

const THINKING_TO_BUDGET: Record<ThinkingLevel, number> = {
  off: 0,
  low: 1024,
  medium: 4096,
  high: 12288,
  max: 24576,
};

/** Parse and validate a composer model selection against the currently configured profiles. */
export function parseModelChoice(data: unknown, profiles: ReadonlyMap<string, Profile> | undefined): ModelChoice | null {
  if (!isObject(data)) return null;
  const { profile, model, thinking } = data;
  if (typeof profile !== "string" || typeof model !== "string" || !MODEL_ID.test(model) || profiles?.has(profile) !== true) {
    return null;
  }
  const level = isThinkingLevel(thinking) ? thinking : undefined;
  return level === undefined ? { profile, model } : { profile, model, thinking: level };
}

/** Default thinking level shown for a profile when no per-model override has been chosen yet. */
export function defaultThinkingFor(profile: Profile, assistantDefault: string | null | undefined): string | null {
  if (assistantDefault !== undefined) return assistantDefault;
  if (profile.thinking.effort === "none" || profile.thinking.budgetTokens === 0) return "off";
  if (profile.thinking.effort === "low" || profile.thinking.effort === "high") return profile.thinking.effort;
  return "medium";
}

/** Apply a composer model pick to a build's config, replacing every role that used the default implementer. */
export function configForChoice(config: Config, choice: ModelChoice | null | undefined): Config {
  if (choice == null) return config;
  const base = config.profiles.get(choice.profile);
  if (base === undefined) return config;
  const profiles = new Map(config.profiles);
  const thinking = choice.thinking === undefined
    ? base.thinking
    : {
      ...base.thinking,
      effort: THINKING_TO_EFFORT[choice.thinking],
      budgetTokens: base.thinking.control === "budget" || base.thinking.budgetTokens === 0
        ? THINKING_TO_BUDGET[choice.thinking]
        : base.thinking.budgetTokens,
    };
  profiles.set(choice.profile, { ...base, model: choice.model, thinking });
  const prev = config.roles.implementer;
  const roles = { ...config.roles } as Record<Role, string>;
  for (const role of ROLES) {
    if (roles[role] === prev) roles[role] = choice.profile;
  }
  return { ...config, profiles, roles };
}
