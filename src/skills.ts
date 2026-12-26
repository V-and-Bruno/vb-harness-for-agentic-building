// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError } from "./errors.ts";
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

export interface SkillDetail extends Skill {
  body: string;
  editable: boolean;
}

/** Turn plain words like "Friendly Email!" into a safe skill name ("friendly-email"). */
export function slugOf(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\/+/, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

/** Read optional YAML frontmatter from a SKILL.md or plain markdown file. */
export function parseSkillMarkdown(raw: string): { name: string; description: string; body: string } {
  const head = headOf(raw);
  const body = raw.replace(HEAD, "").trim().slice(0, MAX_CHARS);
  return { name: slugOf(head["name"] ?? ""), description: (head["description"] ?? "").slice(0, 400), body };
}

export class Skills {
  readonly #homeSkills: string;
  readonly #places: readonly { dir: string; shown: string }[];

  /** @param home the harness's own folder; its skills/ comes first */
  constructor(home: string, env: Env) {
    this.#homeSkills = join(home, "skills");
    const user = envLookup(env, "USERPROFILE") ?? envLookup(env, "HOME");
    const raw = readJson(ASSISTANTS_FILE);
    const others = isObject(raw) && Array.isArray(raw["_skills"]) ? raw["_skills"].filter((p): p is string => typeof p === "string") : [];
    this.#places = [{ dir: this.#homeSkills, shown: "skills" }, ...(user === undefined ? [] : others.map((p) => ({ dir: join(user, p), shown: `~/${p}` })))];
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

  /** @returns full editable details of a skill, or null */
  detail(name: string): SkillDetail | null {
    if (!NAME.test(name)) return null;
    for (const { dir, shown } of this.#places) {
      const text = readTextOrNull(join(dir, name, "SKILL.md"));
      if (text !== null) {
        return { name, description: headOf(text)["description"] ?? "", body: text.replace(HEAD, "").trim().slice(0, MAX_CHARS), from: shown, editable: shown === "skills" };
      }
    }
    return null;
  }

  /** Save a skill into the harness's own skills/ folder. @throws ParseError */
  save(rawName: string, rawDescription: string, rawBody: string): Skill {
    const name = slugOf(rawName);
    if (!NAME.test(name)) throw new ParseError("Give the skill a short name with letters and numbers, such as review.");
    const body = rawBody.trim().slice(0, MAX_CHARS);
    if (body === "") throw new ParseError("Write what you want the model to do.");
    const description = rawDescription.replace(/[\r\n]+/g, " ").trim().slice(0, 400);
    const escaped = description.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const dir = join(this.#homeSkills, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: "${escaped}"\n---\n\n${body}\n`, "utf8");
    return { name, description, from: "skills" };
  }

  /** Remove a skill saved in the harness's own skills/ folder; never touches external folders. */
  remove(name: string): boolean {
    if (!NAME.test(name)) throw new ParseError("Invalid skill name.");
    const dir = join(this.#homeSkills, name);
    if (readTextOrNull(join(dir, "SKILL.md")) === null) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}

const HEAD = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1);
  return value;
}

// The "key: value" lines between the --- marks; a value may go on in indented lines.
function headOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key = "";
  for (const line of (HEAD.exec(text)?.[1] ?? "").split(/\r?\n/)) {
    const [, name, value = ""] = /^([\w-]+):\s*(.*)$/.exec(line) ?? [];
    if (name !== undefined) out[(key = name)] = /^[>|][-+]?$/.test(value) ? "" : unquote(value);
    else if (key !== "" && /^\s+\S/.test(line)) out[key] = `${out[key] ?? ""} ${line.trim()}`.trim();
  }
  for (const k of Object.keys(out)) out[k] = (out[k] ?? "").slice(0, 400);
  return out;
}

/** What a model is told about the skills that are on. */
export function skillLines(skills: readonly Skill[]): string[] { return skills.map((s) => `${s.name}: ${s.description || "no description"}`); }

export type SkillState = Skill & { on: boolean; editable: boolean };
export function skillStates(skills: Skills, on: readonly string[]): Json[] { return skills.list().map((s) => ({ ...s, on: on.includes(s.name), editable: s.from === "skills" })); }
