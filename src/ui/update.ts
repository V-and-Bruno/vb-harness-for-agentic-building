// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as os from "node:os";
import { ConfigError } from "../errors.ts";
import * as exec from "../exec.ts";
import type { Env } from "../exec.ts";
import { isDir, join } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

const REPOSITORY = "https://github.com/V-and-Bruno/vb-harness-for-agentic-building";
const VERSION_TAG = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const TIMEOUT_SEC = 60;

export const RELEASE_API = "https://api.github.com/repos/V-and-Bruno/vb-harness-for-agentic-building/releases/latest";

export interface UpdateResult {
  updated: true;
  alreadyUpToDate: boolean;
  output: string;
}

/**
 * Pick a direct desktop installer asset matching this computer's OS and architecture.
 * Only accepts release download URLs belonging to this repository and tag.
 */
function installerFor(release: Json, tag: string, platform: string, arch: string): { name: string; url: string } | null {
  const assets = Array.isArray(release["assets"]) ? release["assets"] : [];
  const prefix = `${REPOSITORY}/releases/download/${tag}/`;
  const valid = assets.flatMap((a) => {
    if (!isObject(a)) return [];
    const name = typeof a["name"] === "string" ? a["name"] : "";
    const url = typeof a["browser_download_url"] === "string" ? a["browser_download_url"] : "";
    if (name === "" || name === "." || name === ".." || /[/\\?#]/.test(name)) return [];
    return url === `${prefix}${encodeURIComponent(name)}` ? [{ name, url }] : [];
  });
  if (platform === "win32") return valid.find((a) => /\.exe$/i.test(a.name)) ?? null;
  if (platform === "darwin") {
    const suffix = `-${arch.toLowerCase()}.dmg`;
    return valid.find((a) => a.name.toLowerCase().endsWith(suffix))
      ?? valid.find((a) => /\.dmg$/i.test(a.name))
      ?? null;
  }
  if (platform === "linux") return valid.find((a) => /\.AppImage$/i.test(a.name)) ?? null;
  return null;
}

/**
 * What the page needs to say about a newer version.
 * URLs are built from a checked version number (and release assets are pinned to this repository's tag prefix).
 * @param release GitHub's answer about the latest release, or null when it could not be asked
 * @param current the version that runs now
 * @param folder the folder VB Harness runs from
 */
export function updateView(release: unknown, current: string, folder: string, platform: string = process.platform, arch: string = process.arch): Json {
  const tag = isObject(release) ? release["tag_name"] : null;
  const latest = typeof tag === "string" ? VERSION_TAG.exec(tag)?.[1] ?? null : null;
  if (typeof tag !== "string" || latest === null) return { current, latest: null, available: false, url: `${REPOSITORY}/releases/latest` };
  const installer = isObject(release) ? installerFor(release, tag, platform, arch) : null;
  return {
    current, latest, available: isNewer(latest, current), url: `${REPOSITORY}/releases/tag/${tag}`, download: `${REPOSITORY}/archive/refs/tags/${tag}.zip`,
    installer, folder, git: fs.existsSync(join(folder, ".git")),
  };
}

function emptyHooksDir(cacheDir?: string): string {
  const dir = cacheDir ? join(cacheDir, "no-hooks") : join(os.tmpdir(), "vb-harness-no-hooks");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function git(args: readonly string[], cwd: string, env: Env, noHooks: string): Promise<{ ok: boolean; out: string }> {
  // Neutralize repository hooks (I3): no hook may execute during an update pull.
  const res = await exec.run(["git", "-c", `core.hooksPath=${noHooks}`, ...args], { cwd, env, timeoutSec: TIMEOUT_SEC, maxOutput: 65_536 });
  return { ok: res.success, out: `${res.stdout}${res.stderr}`.trim() };
}

/**
 * Fast-forward a local Git copy of VB Harness after an explicit localhost confirmation.
 * Refuses when files of VB Harness were changed. New files, such as the user's own books, do not count: Git leaves them alone,
 * and stops by itself when an update would write over one. Disables git hooks (I3), and only ever runs `git pull --ff-only` (never package installs or arbitrary commands).
 */
export async function updateGitCheckout(folder: string, env: Env, cacheDir?: string): Promise<UpdateResult> {
  if (!isDir(folder) || !fs.existsSync(join(folder, ".git"))) {
    throw new ConfigError("this copy of VB Harness is not a Git folder; download the installer instead");
  }
  const noHooks = emptyHooksDir(cacheDir);
  const status = await git(["status", "--porcelain", "--untracked-files=no"], folder, env, noHooks);
  if (!status.ok) throw new ConfigError("could not check the VB Harness folder before updating");
  if (status.out !== "") {
    throw new ConfigError("this VB Harness folder has local changes; commit or stash them first, then try Update now again");
  }
  const pull = await git(["pull", "--ff-only"], folder, env, noHooks);
  if (!pull.ok) {
    throw new ConfigError(`could not update automatically (${pull.out.split("\n")[0] || "git pull failed"}). You can still run: git pull`);
  }
  return { updated: true, alreadyUpToDate: /Already up to date/i.test(pull.out), output: pull.out };
}

function isNewer(latest: string, current: string): boolean {
  const [a, b] = [latest, current].map((v) => v.split(".").map((n) => Number.parseInt(n, 10)));
  for (let i = 0; i < 3; i += 1) {
    const [x, y] = [a?.[i] ?? 0, b?.[i] ?? 0];
    if (x !== y) return x > y;
  }
  return false;
}
