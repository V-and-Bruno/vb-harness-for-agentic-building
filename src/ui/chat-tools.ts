// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { basename } from "node:path";
import { Toolbox, type ToolDefinition } from "../agent/toolbox.ts";
import type { AgentSettings } from "../agent/settings.ts";
import type { Stack } from "../gates/gate.ts";
import { type Json, isObject } from "../parse.ts";
import type { Git } from "../repo/git.ts";
import { fence } from "../untrusted.ts";
import type { ReadStep } from "./chats.ts";
import { inspectDesignState } from "./design.ts";

const READING = ["read_file", "list_dir", "search", "find_symbol", "read_design"];
const READ_DESIGN_DEF: ToolDefinition = {
  type: "function",
  function: {
    name: "read_design",
    description: "Inspect this project's current Design mode state: stack kind, colours/palette, accent, font, stylesheet tokens, and sections. Read-only.",
    parameters: { type: "object", properties: {}, required: [] },
  },
};
/** Never shown, even when tracked by mistake. */
export const SECRETS = [".env*", "**/.env*", "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa*", "**/id_ed25519*", "**/.npmrc", "**/.netrc", "**/.pypirc",
  "**/credentials*", "**/*.keystore", "**/*.tfstate*"];
export const MAX_LOOKUPS = 12;

/**
 * What Chat may read of the one project the user picked: the agent's reading tools, over the files git tracks and nothing
 * else. A run works in a copy that holds only committed files; Chat reads the user's own folder, where untracked files may
 * be private, so those and files that look like secrets are not there for it at all. Nothing is written or run, and every
 * result is fenced (I9).
 */
export class ChatTools {
  readonly steps: ReadStep[] = [];
  readonly definitions: ToolDefinition[];
  readonly #toolbox: Toolbox;
  readonly #root: string;
  readonly #projectName: string;
  readonly #stackName: string | null;
  #room: number;

  private constructor(toolbox: Toolbox, root: string, projectName: string, stackName: string | null, room: number) {
    this.#toolbox = toolbox;
    this.#root = root;
    this.#projectName = projectName;
    this.#stackName = stackName;
    this.definitions = [...toolbox.definitions().filter((d) => READING.includes(d.function.name)), READ_DESIGN_DEF];
    this.#room = room;
  }

  /** @param room characters of results that fit the conversation. @throws GitError when git cannot list the files */
  static async open(o: { root: string; stack: Stack | null; settings: AgentSettings; git: Git; room: number; projectName?: string }): Promise<ChatTools> {
    const tracked = (await o.git.run(["ls-files", "-z", "--cached"], o.root)).split("\0").filter((f) => f !== "");
    // A lockfile is protected from writing; reading it is harmless.
    const protectedPaths = [...(o.stack?.protectedPaths ?? []).filter((p) => !/lock/i.test(p)), ...SECRETS];
    const stack = o.stack === null ? NO_STACK : o.stack;
    return new ChatTools(new Toolbox({ root: o.root, stack: { ...stack, protectedPaths }, settings: o.settings, writable: false, visible: tracked }), o.root, o.projectName ?? basename(o.root), o.stack?.name ?? null, o.room);
  }

  /** Whether another lookup may be made in this reply. */
  get more(): boolean { return this.steps.length < MAX_LOOKUPS && this.#room > 0; }

  /** Run one call the model asked for. A bad call gets an error text, never an exception. @returns the fenced result */
  async call(name: string, rawArguments: unknown): Promise<string> {
    const args = objectOf(rawArguments);
    if (!READING.includes(name)) return this.#refuse(name, `error: there is no tool ${JSON.stringify(name.slice(0, 40))} here; Chat only reads`);
    if (args === null) return this.#refuse(name, "error: the arguments must be one JSON object");
    if (!this.more) return this.#refuse(name, "error: no more reading in this reply; answer with what you have");
    if (name === "read_design") {
      try {
        const state = inspectDesignState({ root: this.#root, project: this.#projectName, stackName: this.#stackName });
        let out = fence(JSON.stringify(state, null, 2));
        const fits = out.length <= this.#room;
        if (!fits) out = fence("error: design state is too large for this reply");
        this.steps.push({ tool: "read_design", target: this.#projectName.slice(0, 120), ok: fits });
        this.#room -= out.length;
        return out;
      } catch (e) {
        return this.#refuse("read_design", `error: could not read design state: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    let out = await this.#toolbox.call(name, args);
    this.steps.push({ tool: name, target: String(args["path"] ?? args["text"] ?? args["name"] ?? "").slice(0, 120), ok: this.#toolbox.calls.at(-1)?.ok === true });
    if (out.length > this.#room) out = fence("error: this result does not fit; ask for fewer lines, or a narrower search");
    this.#room -= out.length;
    return out;
  }

  #refuse(name: string, text: string): string {
    this.steps.push({ tool: name.slice(0, 40), target: "", ok: false });
    return fence(text);
  }
}

const NO_STACK: Stack = { name: "none", detect: [], framework: {}, docs: {}, packageManager: "auto", gates: new Map(), alwaysGates: [], protectedPaths: [],
  dependencyDirs: [], fixHints: [], reviewNotes: [], setup: new Map(), preview: null, project: null };

function objectOf(raw: unknown): Json | null {
  if (isObject(raw)) return raw;
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" && raw !== "" ? raw : "{}");
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
