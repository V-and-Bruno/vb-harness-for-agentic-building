// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { type Env, envLookup } from "./exec.ts";
import { isDir, join, readJson, readTextOrNull } from "./fsx.ts";
import { type Json, isObject } from "./parse.ts";
import { ASSISTANTS_FILE } from "./providers/assistants.ts";

// Skills: folders with a SKILL.md that tells a model how to do one kind of work. The user turns each one on.

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MAX_CHARS = 40_000;

export interface Skill {
  name: string;
  description: string;
  /** the folder it was found in, as shown to the user */
  from: string;
}

export class Skills {
  readonly #places: readonly { dir: string; shown: string }[];

  /** @param home the harness's own folder; its skills/ comes first */
  constructor(home: string, env: Env) {
    const user = envLookup(env, "USERPROFILE") ?? envLookup(env, "HOME");
    const raw = readJson(ASSISTANTS_FILE);
    const others = isObject(raw) && Array.isArray(raw["_skills"]) ? raw["_skills"].filter((p): p is string => typeof p === "string") : [];
    this.#places = [{ dir: join(home, "skills"), shown: "skills" }, ...(user === undefined ? [] : others.map((p) => ({ dir: join(user, p), shown: `~/${p}` })))];
  }

  /** @returns every skill found; the first of a name wins */
  list(): Skill[] {
    const found = new Map<string, Skill>();
    for (const { dir, shown } of this.#places) {
      if (!isDir(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!NAME.test(name) || found.has(name)) continue;
        const text = readTextOrNull(join(dir, name, "SKILL.md"));
        if (text !== null) found.set(name, { name, description: headOf(text)["description"] ?? "", from: shown });
      }
    }
    return [...found.values()];
  }

  /** @returns a skill's instructions without its header, or null */
  read(name: string): string | null {
    if (!NAME.test(name)) return null;
    for (const { dir } of this.#places) {
      const text = readTextOrNull(join(dir, name, "SKILL.md"));
      if (text !== null) return text.replace(HEAD, "").trim().slice(0, MAX_CHARS);
    }
    return null;
  }
}

const HEAD = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

// The "key: value" lines between the --- marks; a value may go on in indented lines.
function headOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key = "";
  for (const line of (HEAD.exec(text)?.[1] ?? "").split(/\r?\n/)) {
    const [, name, value = ""] = /^([\w-]+):\s*(.*)$/.exec(line) ?? [];
    if (name !== undefined) out[(key = name)] = /^[>|][-+]?$/.test(value) ? "" : value.replace(/^(["'])(.*)\1$/, "$2");
    else if (key !== "" && /^\s+\S/.test(line)) out[key] = `${out[key] ?? ""} ${line.trim()}`.trim();
  }
  for (const k of Object.keys(out)) out[k] = (out[k] ?? "").slice(0, 400);
  return out;
}

/** What a model is told about the skills that are on. */
export function skillLines(skills: readonly Skill[]): string[] { return skills.map((s) => `${s.name}: ${s.description || "no description"}`); }

export type SkillState = Skill & { on: boolean };
export function skillStates(skills: Skills, on: readonly string[]): Json[] { return skills.list().map((s) => ({ ...s, on: on.includes(s.name) })); }
