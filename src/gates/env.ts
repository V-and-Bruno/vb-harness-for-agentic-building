// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { type Env, envLookup } from "../exec.ts";
import { sameName } from "../text.ts";

// The environment for gate and git subprocesses (I5, DESIGN.md 9.3): an allowlisted base, NODE_* variables, the names
// in config gateEnvAllow, and CI=1. Nothing else reaches them.

export const BASE = [
  "PATH", "PATHEXT", "HOME", "USERPROFILE", "SystemRoot", "COMSPEC", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "LANG",
  "GEM_HOME", "GEM_PATH", "BUNDLE_PATH", "BUNDLE_APP_CONFIG", "BUNDLE_GEMFILE", "VIRTUAL_ENV",
  "GOPATH", "GOROOT", "GOMODCACHE", "GOCACHE", "CARGO_HOME", "RUSTUP_HOME", "PLAYWRIGHT_BROWSERS_PATH", "PNPM_HOME",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LC_ALL", "LC_CTYPE", "SystemDrive", "ProgramFiles", "ProgramData",
] as const;
/** What programs need on an Android phone (Termux): its own folders, and the library that finds /usr/bin/env there. */
const ANDROID = ["PREFIX", "TMPDIR", "LD_PRELOAD", "ANDROID_DATA", "ANDROID_ROOT", "TERMUX__PREFIX", "TERMUX__ROOTFS"] as const;
const SECRET = /TOKEN|SECRET|KEY|PASSWORD|^GH_|^GITHUB_|^AWS_|^AZURE_|^GOOGLE_|^OPENAI_|^ANTHROPIC_/i;
/** Fixed values: CI mode, and npx must never download a missing package on its own (I10). */
const FIXED: Env = { CI: "1", npm_config_yes: "false" };

/**
 * @param parent the harness's own environment
 * @param allow config gateEnvAllow: names passed through even if they look secret
 * @param platform what the harness runs on
 * @returns the complete child environment
 */
export function gateEnv(parent: Readonly<Record<string, string | undefined>>, allow: readonly string[] = [], platform: string = process.platform): Env {
  const allowed = (name: string): boolean => allow.some((a) => sameName(a, name));
  const out: Env = {};
  const pass = (name: string): void => {
    const value = envLookup(parent, name);
    if (value !== undefined) out[name] = value;
  };
  BASE.forEach(pass);
  if (platform === "android") ANDROID.forEach(pass);
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined || !/^NODE_/i.test(name)) continue;
    // A nested `node --test` inherits NODE_TEST_CONTEXT and reports failures silently with exit code 0.
    if (sameName(name, "NODE_TEST_CONTEXT")) continue;
    if (!sameName(name, "NODE_OPTIONS") || allowed(name)) out[name] = value;
  }
  allow.forEach(pass);
  for (const name of Object.keys(out)) {
    if (SECRET.test(name) && !allowed(name)) delete out[name];
  }
  return { ...out, ...FIXED };
}

/** @returns whether a variable's name looks like it holds a secret */
export function looksSecret(name: string): boolean {
  return SECRET.test(name);
}
