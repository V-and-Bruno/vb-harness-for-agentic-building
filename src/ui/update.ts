// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

const REPOSITORY = "https://github.com/V-and-Bruno/vb-harness-for-agentic-building";
const VERSION_TAG = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/;

export const RELEASE_API = "https://api.github.com/repos/V-and-Bruno/vb-harness-for-agentic-building/releases/latest";

/**
 * What the page needs to say about a newer version. The app never updates itself: it runs nothing, and only shows
 * where the new version is and what to do with it. Both addresses are built here from a checked version number.
 * @param release GitHub's answer about the latest release, or null when it could not be asked
 * @param current the version that runs now
 * @param folder the folder VB Harness runs from
 */
export function updateView(release: unknown, current: string, folder: string): Json {
  const tag = isObject(release) ? release["tag_name"] : null;
  const latest = typeof tag === "string" ? VERSION_TAG.exec(tag)?.[1] ?? null : null;
  if (typeof tag !== "string" || latest === null) return { current, latest: null, available: false, url: `${REPOSITORY}/releases/latest` };
  return {
    current, latest, available: isNewer(latest, current), url: `${REPOSITORY}/releases/tag/${tag}`, download: `${REPOSITORY}/archive/refs/tags/${tag}.zip`,
    folder, git: fs.existsSync(join(folder, ".git")),
  };
}

function isNewer(latest: string, current: string): boolean {
  const [a, b] = [latest, current].map((v) => v.split(".").map((n) => Number.parseInt(n, 10)));
  for (let i = 0; i < 3; i += 1) {
    const [x, y] = [a?.[i] ?? 0, b?.[i] ?? 0];
    if (x !== y) return x > y;
  }
  return false;
}
