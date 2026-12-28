// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { Config } from "../config.ts";
import { ConfigError } from "../errors.ts";
import { isFile, join } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { PROMPTS_DIR } from "../prompts.ts";
import { VERSION } from "../version.ts";

// What produced a run: the harness version, its prompt files and the effective config, recorded in run.json at intake
// and compared when the run is answered or resumed. A new harness version or new prompts would run the rest of the
// tasks on different code or instructions than the first ones, so they stop the run unless accepted. A changed config
// only warns: raising timeoutSec and resuming is the documented fix for timeouts.

export type Identity = Record<"harnessVersion" | "prompts" | "config", string>;

/** Fields whose change stops a resume, with the words used for them. */
const STRICT = [["harnessVersion", "the harness version"], ["prompts", "the prompt files"]] as const;
/** Command-line overrides and unrelated fields: changing one is not a change of the run's config. */
const NOT_CONFIG = new Set(["review", "requireGreenBaseline", "mode", "projects", "dryRun", "recordTranscripts"]);

/** @returns the identity of this harness with this config (short digests) */
export function currentIdentity(config: Config): Identity {
  return { harnessVersion: VERSION, prompts: promptsDigest(), config: configDigest(config) };
}

/**
 * @param recorded run.json's identity; anything but an object is a run from before identities were recorded
 * @param accept continue even when a strict field changed
 * @returns warnings for the changes that do not stop the run
 * @throws ConfigError naming each strict field that changed, unless accept
 */
export function checkIdentity(recorded: unknown, now: Identity, accept = false): string[] {
  if (!isObject(recorded)) return [];
  const strict = STRICT.filter(([key]) => recorded[key] !== now[key])
    .map(([key, words]) => `${words} (${String(recorded[key])} then, ${now[key]} now)`);
  if (strict.length > 0 && !accept) {
    throw new ConfigError(`${strict.join(" and ")} changed since this run started, so the rest of it would not run on what ` +
      "its first piece ran on. Start a new run, or pass --accept-changes to continue anyway");
  }
  const warnings = strict.map((s) => `${s} changed; continuing (--accept-changes)`);
  if (recorded["config"] !== now.config) warnings.push("the config changed since the run started; the rest of the run uses the new one");
  return warnings;
}

/** @returns 16 hex characters over every prompt file's name and bytes */
export function promptsDigest(): string {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(PROMPTS_DIR).sort()) {
    const file = join(PROMPTS_DIR, name);
    if (isFile(file)) hash.update(`${name}\0`).update(fs.readFileSync(file)).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** @returns 16 hex characters over the settings that shape a run */
export function configDigest(config: Config): string {
  const kept = Object.fromEntries(Object.entries(config).filter(([k]) => !NOT_CONFIG.has(k)));
  return createHash("sha256").update(JSON.stringify(canonical(kept))).digest("hex").slice(0, 16);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Map) return canonical(Object.fromEntries(value));
  if (!isObject(value)) return value;
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]);
}
