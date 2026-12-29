// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "./errors.ts";
import { type Json, isObject } from "./parse.ts";
import { clip } from "./text.ts";

// Presets for how careful a run is, and which model the planner and reviewers use. Shared by `harness init` and the
// app's Settings; both work on the raw config.json object, and any value can still be edited there afterwards.

export interface Mode {
  label: string;
  /** what it means, in one sentence */
  text: string;
  /** marks a canary/experimental preset not yet shown in menus */
  experimental?: boolean;
  /** true when hidden from user-facing menus until all checks are wired into runs */
  hidden?: boolean;
  /** the settings it writes */
  settings: Readonly<Json>;
}

export const MODES: ReadonlyMap<string, Mode> = new Map([
  ["extreme", {
    label: "Extreme",
    text: "experimental placeholder; probe modules are not wired into runs yet (runs full review)",
    experimental: true,
    hidden: true,
    settings: { review: "extreme", requireGreenBaseline: true, maxFixRounds: 3 },
  }],
  ["careful", {
    label: "Careful",
    text: "reviews every piece, and stops if your project's own checks already fail",
    settings: { review: "full", requireGreenBaseline: true, maxFixRounds: 3 },
  }],
  ["balanced", {
    label: "Balanced",
    text: "reviews the whole result, and only the larger pieces on the way",
    settings: { review: "light", requireGreenBaseline: false, maxFixRounds: 3 },
  }],
  ["quick", {
    label: "Quick",
    text: "no extra review passes and fewer tries — saves tokens on strong models",
    settings: { review: "off", requireGreenBaseline: false, maxFixRounds: 2 },
  }],
]);
export const DEFAULT_MODE = "balanced";
const DEFAULT_VALUES: Json = { review: "full", requireGreenBaseline: false, maxFixRounds: 3 };
/** With a second model, these roles use it; the implementer, fixer, summarizer and rescuer keep the first. */
export const SECOND_ROLES = ["planner", "reviewer", "verifier", "tester"] as const;
/** The profile a second model is written to when it has none of its own. */
export const SECOND_PROFILE = "planning";

/** @returns the mode whose settings a raw config has, or null when it matches none */
export function currentMode(cfg: Json): string | null {
  for (const [name, mode] of MODES) {
    if (Object.entries(mode.settings).every(([k, v]) => (cfg[k] ?? DEFAULT_VALUES[k]) === v)) return name;
  }
  return null;
}

/** Write a mode's settings into a raw config. @throws ParseError for an unknown mode */
export function applyMode(cfg: Json, name: string): Json {
  const mode = MODES.get(name);
  if (mode === undefined) throw new ParseError(`mode: expected one of ${[...MODES.keys()].join(", ")}`);
  return Object.assign(cfg, mode.settings);
}

/** @returns the implementer's profile name in a raw config, falling back to "default" or the first profile */
export function primaryProfile(cfg: Json): string {
  const named = isObject(cfg["roles"]) ? cfg["roles"]["implementer"] : undefined;
  if (typeof named === "string" && named !== "") return named;
  const names = isObject(cfg["profiles"]) ? Object.keys(cfg["profiles"]) : [];
  return names.includes("default") ? "default" : (names[0] ?? "default");
}

/** @returns the profile the planner uses when it is not the implementer's, else null */
export function secondProfile(cfg: Json): string | null {
  const planner = isObject(cfg["roles"]) ? cfg["roles"]["planner"] : undefined;
  return typeof planner === "string" && planner !== primaryProfile(cfg) ? planner : null;
}

/**
 * Point the planner, reviewer, verifier and tester at a profile, or back at the implementer's with null.
 * @throws ParseError when the profile is not configured
 */
export function assignSecond(cfg: Json, profile: string | null): Json {
  const target = profile ?? primaryProfile(cfg);
  if (!isObject(cfg["profiles"]) || !Object.hasOwn(cfg["profiles"], target)) {
    throw new ParseError(`no profile named ${JSON.stringify(clip(target, 40))}`);
  }
  const roles = isObject(cfg["roles"]) ? cfg["roles"] : (cfg["roles"] = {} as Json) as Json;
  for (const role of SECOND_ROLES) roles[role] = target;
  return cfg;
}
