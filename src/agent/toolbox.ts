// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { ConfigError, ContextOverflowError, ModelOutputError, ModelUnavailableError, ParseError, PathError } from "../errors.ts";
import { PICTURE_FORMATS } from "../figma/source.ts";
import { FIGMA_READ, type FigmaTools, formatOf } from "../figma/tools.ts";
import { isDir, isFile, isSymlink, join, realpath, writeAtomic } from "../fsx.ts";
import type { Gate, Stack } from "../gates/gate.ts";
import type { GateResult, Runner } from "../gates/runner.ts";
import { type Json, isObject } from "../parse.ts";
import { TEST_FILE } from "../plan/checks.ts";
import { skipReason } from "../repo/filters.ts";
import type { RepoMap } from "../repo/map.ts";
import { isProtected, normalizePath, normalizedOrNull, resolveInWorktree } from "../repo/paths.ts";
import { READ_FILE_BYTES, READ_OUTPUT_BYTES, numberedRange } from "../repo/read.ts";
import type { Worktree } from "../repo/worktree.ts";
import { SCOOT_WRITES, ScootTools } from "../scoot/tools.ts";
import { type Edit, applyEdits } from "../task/edits.ts";
import { linesOf } from "../text.ts";
import { fence } from "../untrusted.ts";
import { TRY_CODE_CHARS, tryCode } from "./try-code.ts";
import type { AgentCommand, AgentSettings } from "./settings.ts";

const READ_LINES = 200;
const SEARCH_HITS = 40;
const SEARCH_FILE_BYTES = 512 * 1024;
const LIST_ENTRIES = 200;
/** Larger than the pipeline's: an agent can read the file first, and its result is checked by the same gates. */
const REWRITE_BYTES = 64 * 1024;
const QUESTION_CHARS = 2000;
const SUMMARY_CHARS = 4000;
const DIFF_CHARS = 20_000;
/** Questions to other models in one task. */
const MAX_HELPER_ASKS = 4;
const SHORT_TAIL = 800;
const PARAM_WORD = /^[A-Za-z0-9_.:/@'()[\]+*?=][A-Za-z0-9_.:/@'()[\]+*?= -]{0,119}$/;
/** A word may not name a place outside the worktree: no absolute path, drive letter, home folder or "..". */
const PARAM_ESCAPE = /^[/~]|^[A-Za-z]:|(?:^|\/)\.\.(?:\/|$)/;
/**
 * The project's check configuration: an agent that may edit it could make a failing gate pass without fixing anything.
 * Outside the files the plan names, it and existing tests are refused.
 */
const CHECK_CONFIG = [
  /(?:^|\/)package(?:-lock)?\.json$/, /(?:^|\/)(?:ts|js)config[^/]*\.json$/, /\.config\.[cm]?[jt]s$/, /\.config\.json$/,
  /(?:^|\/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc)[^/]*$/,
  /(?:^|\/)(?:pnpm-workspace\.yaml|\.npmrc|\.nvmrc|Makefile|Rakefile|Gemfile|pyproject\.toml|setup\.cfg|tox\.ini)$/,
];
/**
 * Added to a failing result of a gate that does not block. Without it an agent can spend its whole budget on a check
 * that could never stop the task (seen in the field: hours on a formatter).
 */
const OPTIONAL_NOTE = "This check is optional: it never blocks the task. Fix it only when the fix is small and certain; otherwise leave it and go on.";

const WRITE_TOOLS = ["edit_file", "write_file", "append_file", "delete_file", "figma_image", ...SCOOT_WRITES];
export const CHECK_TOOLS = ["run_gate", "run_command", "scoot_check", "try_code"];
/** @returns whether a call was a check that passed */
export const isPassedCheck = (tool: string, ok: boolean, outcome: string): boolean => CHECK_TOOLS.includes(tool) && ok && /: passed(?: |$)/.test(outcome);

/** @returns whether the tool writes files */
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.includes(name);
}

/** Every tool call, for the record and the events. */
export interface ToolCall { tool: string; args: Record<string, string>; ok: boolean; outcome: string }

export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: { type: "object"; properties: Json; required: string[] } };
}

export interface ToolboxOptions {
  /** worktree root */
  root: string;
  stack: Stack;
  settings: AgentSettings;
  /** without it there are no gates or commands */
  runner?: Runner | null;
  /** for view_diff */
  worktree?: Worktree | null;
  /** for find_symbol */
  map?: RepoMap | null;
  /** false for an agent that only reads */
  writable?: boolean;
  /** the task's test files, for gates with {tests} */
  tests?: readonly string[];
  /** the files the plan names for the task; only these may be check configuration or existing tests */
  planned?: readonly string[];
  /** the files the plan lets the task delete; besides these, only files the agent created in this task */
  deletable?: readonly string[];
  /** the only files that may be written; null: no such limit */
  only?: readonly string[] | null;
  /**
   * files the plan gives to tasks still to come, each with that task's id; writing one here would leave its task
   * nothing to do, so it is refused unless this task's plan names it too
   */
  reserved?: ReadonlyMap<string, string>;
  /**
   * the only files that may be read, listed or searched; null: no such limit. For a folder that holds more than
   * committed files (a user's own checkout, not a run's copy)
   */
  visible?: readonly string[] | null;
  /** asks the user; null offers no such tool */
  ask?: ((question: string) => Promise<string>) | null;
  /** other models the agent may ask, by name; null offers no such tool */
  /** designs the user linked to; tools for them are offered once there is a link */
  figma?: FigmaTools | null;
  /** a VB Scoot project: its own tools take the place of every tool that reads or writes files or runs checks */
  scoot?: ScootTools | null;
  /** offers try_code, in a project with code that Node can run */
  tryCode?: boolean;
  helpers?: { names: readonly string[]; ask: (name: string, question: string) => Promise<string> } | null;
}

const STR = { type: "string" };
const INT = { type: "integer" };

/** What a tool tells the model when it cannot do what was asked. */
class ToolError extends Error {}

/**
 * The tools an agent works with. Reading: read_file, list_dir, search, find_symbol. Writing (task agents only):
 * edit_file, write_file, append_file, delete_file. Checking: run_gate (the stack's gates) and run_command (commands
 * declared in config, I3), and try_code (a model's own code, locked in: see try-code.ts). Plus view_diff, ask_user and finish. Every write goes through applyEdits, so I2 and
 * protectedPaths hold; every result is fenced as untrusted (I9); no tool runs a command string a model wrote.
 */
export class Toolbox {
  readonly root: string;
  readonly calls: ToolCall[] = [];
  /** files written in this task, and those it created */
  readonly touched = new Set<string>();
  readonly created = new Set<string>();
  /** the agent's summary once it called finish */
  finished: string | null = null;
  readonly #o: ToolboxOptions;
  readonly #protected: readonly string[];
  readonly #planned: Set<string>;
  readonly #deletable: Set<string>;
  readonly #only: Set<string> | null;
  readonly #reserved: Map<string, string>;
  readonly #visible: Set<string> | null;
  readonly #visibleDirs: Set<string>;
  #hasNodeFiles: boolean | null = null;

  constructor(options: ToolboxOptions) {
    const names = (list: readonly string[] | undefined): Set<string> => new Set((list ?? []).flatMap((p) => normalizedOrNull(p) ?? []));
    this.#o = options;
    this.root = options.root;
    this.#protected = options.stack.protectedPaths;
    this.#planned = names(options.planned);
    this.#deletable = names(options.deletable);
    this.#only = options.only ? names(options.only) : null;
    this.#reserved = new Map([...(options.reserved ?? [])].flatMap(([p, id]) => {
      const rel = normalizedOrNull(p);
      return rel === null ? [] : [[rel, id] as const];
    }));
    this.#visible = options.visible ? new Set(options.visible) : null;
    this.#visibleDirs = new Set([...(this.#visible ?? [])].flatMap((f) => f.split("/").slice(0, -1).map((_, i, dirs) => dirs.slice(0, i + 1).join("/"))));
  }

  /** @returns OpenAI tool definitions */
  definitions(): ToolDefinition[] {
    const { writable = false, runner = null, settings, stack, ask = null, helpers = null } = this.#o;
    const tool = (name: string, description: string, properties: Json, required = Object.keys(properties)): ToolDefinition =>
      ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
    const asking = ask ? [tool("ask_user", this.#o.scoot ? "Ask the user one short question, when only they can know the answer. It may take minutes." : "Ask the user one short question when the task is ambiguous and the code cannot tell you the answer (at most " +
      `${QUESTION_CHARS} characters). Their trusted answer comes back directly; it may take minutes.`, { question: STR })] : [];
    const design = [
      ...(this.#o.figma?.hasLinks || (this.#o.figma && this.#o.scoot) ? [tool(FIGMA_READ.name, FIGMA_READ.description, FIGMA_READ.properties, []), ...(!writable ? [] : [this.#o.scoot
        ? tool("figma_image", "Save a picture, icon or logo of the design; node is its id from figma_read. Then give the file to scoot_image or scoot_logo.", { node: STR })
        : tool("figma_image", `Save a picture or icon of the design as a new file; node is its id from figma_read. The path's ending decides the format: ${PICTURE_FORMATS.join(", ")}. Use svg for icons.`, { node: STR, path: STR })])] : []),
    ];
    if (this.#o.scoot) {
      return [...ScootTools.tools.map(([name, description, properties, required]) => tool(name, description, properties, required)), ...design, ...asking,
        tool("finish", "Say you are done, when scoot_next says the site is ready and scoot_check finds nothing to repair. Name what is still missing from the user.", { summary: STR })];
    }
    const gates = [...stack.gates.values()].map((g) => `${g.name} (${g.blocking ? "blocking" : "optional"}, scope: ${g.scope})`).join(", ");
    const commands = [...settings.commands.values()].map((c) => `${signature(c)}: ${c.description}`).join("; ");
    const removable = this.#deletable.size === 0 ? "" : ` (${[...this.#deletable].join(", ")})`;
    return [
      tool("read_file", `Read lines of a file in the repository (at most ${READ_LINES} per call; ask for the next range to read on).`,
        { path: STR, start_line: INT, end_line: INT }, ["path"]),
      tool("list_dir", "List the files and folders in a folder of the repository (\".\" for the top).", { path: STR }),
      tool("search", "Find a piece of text in the repository's files. Returns path:line: text for each hit. Optional path limits it to a folder or file.",
        { text: STR, path: STR }, ["text"]),
      tool("find_symbol", "Find where a function, class, type, component or constant is defined.", { name: STR }),
      ...(writable ? [
        tool("edit_file", "Replace one exact piece of text in an existing file. search must appear exactly once; read the file first and copy it exactly.",
          { path: STR, search: STR, replace: STR }),
        tool("write_file", `Create a file, or rewrite an existing one whole (up to ${REWRITE_BYTES / 1024} KB). For a long new file, write the first part here ` +
          "and add the rest with append_file.", { path: STR, content: STR }),
        tool("append_file", "Add text to the end of a file you created in this task.", { path: STR, content: STR }),
        tool("delete_file", `Delete a file: only one the task lists for changing or deleting${removable}, or one you created in this task.`, { path: STR }),
        tool("view_diff", "Show your changes so far as a diff.", {}),
      ] : []),
      ...(runner ? [tool("run_gate", `Run one of the project's checks on your changes: ${gates}. Returns pass or fail, the problems found and the end of the output.`, { name: STR })] : []),
      ...(this.canTryCode ? [tool("try_code", "Run a short JavaScript module in Node to see what your code really does. Import the project's files with paths from the top folder, such as " +
        "\"./src/a.js\", and print results with console.log, or compare them with node:assert. It can read the project's files; it cannot write files, start programs or open a browser.", { code: STR })] : []),
      ...(runner && commands !== "" ? [tool("run_command", `Run a command the project allows: ${commands}. Give its name and its parameters.`,
        { name: STR, params: { type: "object" } }, ["name"])] : []),
      ...design,
      ...asking,
      ...(helpers ? [tool("ask_model", "Ask another model for a second opinion or help with one part. It sees only your question: put the code and errors it needs in it. It only answers.",
        { model: { type: "string", enum: helpers.names }, question: STR })] : []),
      tool("finish", writable ? "Say you are done, with a short summary of what you changed and why. The harness then runs the project's checks itself." : "Hand in your findings.",
        { summary: STR }),
    ];
  }

  /**
   * Work that ended without the word finish: its last write worked, and since then the agent has only looked and seen
   * checks pass, more than once.
   */
  get isSettled(): boolean {
    const last = this.calls.findLastIndex((c) => isWriteTool(c.tool));
    const passed = this.calls.slice(last + 1).flatMap((c) => (isPassedCheck(c.tool, c.ok, c.outcome) ? [true] : /: (?:failed|timeout)\b/.test(c.outcome) ? [false] : []));
    return last >= 0 && this.calls[last]?.ok === true && passed.at(-1) === true && passed.filter(Boolean).length > 1;
  }

  /** Run one tool call. Unknown tools and bad arguments get an error text, never an exception. @returns the result, fenced except for the user's own answers */
  async call(name: string, rawArgs: unknown): Promise<string> {
    const args = isObject(rawArgs) ? rawArgs : {};
    let result: string;
    let ok = true;
    try {
      result = await this.#dispatch(name, args);
    } catch (error) {
      // Designs and VB Scoot say what is wrong with errors of their own.
      const told = error instanceof ToolError || error instanceof PathError || (/^(?:figma|scoot)_/.test(name) && (error instanceof ConfigError || error instanceof ParseError));
      if (!told) throw error;
      result = `error: ${error.message}`;
      ok = false;
    }
    const shown = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, textOf(v).slice(0, 120)]));
    const firstLine = (result.split("\n", 1)[0] ?? "").trim();
    const outcome = (name === "ask_model" && shown["model"] ? `${shown["model"]}: ${firstLine}` : firstLine).slice(0, 160);
    this.calls.push({ tool: name.slice(0, 40), args: shown, ok, outcome });
    return name === "ask_user" && ok ? result : fence(result);
  }

  async #dispatch(name: string, a: Json): Promise<string> {
    const path = textOf(a["path"]);
    if (isWriteTool(name) || name === "view_diff") {
      if (!this.#o.writable) throw new ToolError("this agent only reads; it cannot change files");
    }
    const { scoot, figma } = this.#o;
    if (scoot && !["figma_read", "figma_image", "ask_user", "finish"].includes(name)) {
      if (!name.startsWith("scoot_")) throw new ToolError(`there is no tool ${JSON.stringify(name.slice(0, 40))} here: VB Scoot writes the code and the files. Go on with scoot_next`);
      const { ok, text } = await scoot.call(name, a);
      if (!ok) throw new ToolError(text);
      return text;
    }
    switch (name) {
      case "figma_read":
        if (!figma) throw new ToolError("there is no design to read");
        return figma.read(a);
      case "figma_image": return this.#picture(a);
      case "read_file": return this.#readFile(path, Number(a["start_line"]) || 0, Number(a["end_line"]) || 0);
      case "list_dir": return this.#listDir(path);
      case "search": return this.#search(textOf(a["text"]), path);
      case "find_symbol": return this.#findSymbol(textOf(a["name"]).trim());
      case "edit_file":
        if (textOf(a["search"]) === "") throw new ToolError("search must be the exact text to replace");
        return this.#write({ op: "replace", path, search: textOf(a["search"]), replace: textOf(a["replace"]) });
      case "write_file": return this.#write({ op: "create", path, content: textOf(a["content"]) });
      case "append_file": return this.#append(path, textOf(a["content"]));
      case "delete_file": return this.#delete(path);
      case "view_diff": return this.#viewDiff();
      case "run_gate": return this.#runGate(textOf(a["name"]));
      case "try_code": return this.#tryCode(textOf(a["code"]));
      case "run_command": return this.#runCommand(textOf(a["name"]), a["params"]);
      case "ask_user": return this.#ask(textOf(a["question"]).trim());
      case "ask_model": return this.#askModel(textOf(a["model"]), textOf(a["question"]).trim());
      case "finish": {
        const summary = textOf(a["summary"]);
        this.finished = summary.trim() === "" ? "(no summary)" : summary.slice(0, SUMMARY_CHARS);
        return summary.length > SUMMARY_CHARS ? `finished (warning: summary was truncated from ${summary.length} to ${SUMMARY_CHARS} characters)` : "finished";
      }
      default: throw new ToolError(`unknown tool ${JSON.stringify(name.slice(0, 40))}`);
    }
  }

  async #ask(question: string): Promise<string> {
    if (!this.#o.ask) throw new ToolError("there is no one to ask in this run");
    if (question === "") throw new ToolError("give the question");
    if (question.length > QUESTION_CHARS) throw new ToolError(`question is too long (${question.length} characters; keep it to at most ${QUESTION_CHARS})`);
    return this.#o.ask(question);
  }

  async #askModel(name: string, question: string): Promise<string> {
    const { helpers } = this.#o;
    if (!helpers?.names.includes(name)) throw new ToolError(`there is no model ${JSON.stringify(name.slice(0, 40))} to ask`);
    if (question === "") throw new ToolError("give the question");
    if (this.calls.filter((c) => c.tool === "ask_model").length >= MAX_HELPER_ASKS) throw new ToolError("no more questions to other models in this task");
    try {
      return await helpers.ask(name, question);
    } catch (error) {
      if (error instanceof ModelUnavailableError || error instanceof ModelOutputError || error instanceof ContextOverflowError) throw new ToolError(error.message);
      throw error;
    }
  }

  // --- reading ---

  #readFile(path: string, start: number, end: number): string {
    const full = this.#resolve(path);
    if (!isFile(full) || !this.#mayRead(normalizePath(path), full)) throw new ToolError(`${path} does not exist`);
    const size = fs.statSync(full).size;
    if (size > READ_FILE_BYTES) throw new ToolError(`${path} is ${Math.floor(size / 1024)} KB; read_file opens files up to ${READ_FILE_BYTES / 1024 / 1024} MB`);
    const data = fs.readFileSync(full);
    const lines = linesOf(data.toString("utf8"));
    if (lines.length === 0) return `${path}: empty file`;
    const from = Math.max(Math.trunc(start), 1);
    if (from > lines.length) throw new ToolError(`${path} has ${lines.length} lines (valid range: 1-${lines.length})`);
    const to = Math.min(Math.max(end === 0 ? Infinity : Math.trunc(end), from), from + READ_LINES - 1, lines.length);
    const { rows: body, last } = numberedRange(lines, from, to);
    const more = last < to ? `\n(output capped at ${READ_OUTPUT_BYTES / 1024} KB; read on from line ${last + 1})`
      : last < lines.length ? `\n(${lines.length - last} more lines; read on from line ${last + 1})` : "";
    return `${path} lines ${from}-${last} of ${lines.length}${isUtf8(data) ? "" : " [warning: non-UTF-8 bytes replaced]"}:\n${body.join("\n")}${more}`;
  }

  #listDir(path: string): string {
    const rel = folder(path);
    const full = rel === "" ? realpath(this.root) : this.#resolve(rel);
    if (!isDir(full) || (this.#visible !== null && rel !== "" && !this.#visibleDirs.has(rel))) throw new ToolError(`${path} is not a folder`);
    const entries = fs.readdirSync(full).sort().filter((e) => {
      const child = rel === "" ? e : `${rel}/${e}`;
      const at = join(full, e);
      if (e === ".git" || isProtected(child, this.#protected) || (isDir(at) && isGenerated(`${child}/`))) return false;
      return this.#visible === null || this.#visibleDirs.has(child) || this.#mayRead(child, at);
    });
    const left = entries.length - LIST_ENTRIES;
    return `${rel === "" ? "." : rel}:\n${entries.slice(0, LIST_ENTRIES).map((e) => (isDir(join(full, e)) ? `${e}/` : e)).join("\n")}` +
      (left > 0 ? `\n(${left} more entries not shown; list a subdirectory to inspect further)` : "");
  }

  #search(needle: string, path: string): string {
    if (needle.trim().length < 2) throw new ToolError("give the text to search for (at least 2 characters)");
    const base = folder(path);
    const hits = this.#grep(base, (line) => line.includes(needle), SEARCH_HITS, (line) => line.slice(0, 200));
    if (hits.length === 0) return `no match for ${JSON.stringify(needle.slice(0, 80))}${base === "" ? "" : ` in ${base}`}`;
    const capped = hits.length >= SEARCH_HITS;
    return `${hits.length}${capped ? "+" : ""} matches:\n${hits.join("\n")}` +
      (capped ? `\n(showing first ${SEARCH_HITS} matches; narrow the search text or pass a path to limit it)` : "");
  }

  #findSymbol(name: string): string {
    if (!/^[A-Za-z_$][\w$]{0,80}$/.test(name)) throw new ToolError("give a symbol name");
    const known = this.#o.map?.findSymbol(name) ?? [];
    if (known.length > 0) return known.slice(0, 3).map((rel) => this.#o.map?.signature(rel)).join("\n\n");
    // Lines that look like a definition, for code the context map does not read.
    const pattern = new RegExp(`\\b(?:def|class|module|function|const|let|var|type|interface|enum|struct|fn|func)\\s+${name.replaceAll("$", "\\$")}(?![\\w$])`);
    const found = this.#grep("", (line) => pattern.test(line), 10, (line) => line.trim().slice(0, 200));
    return found.length === 0 ? `${name}: no definition found` : found.join("\n");
  }

  #grep(base: string, wanted: (line: string) => boolean, max: number, show: (line: string) => string): string[] {
    const hits: string[] = [];
    for (const rel of this.#files(base)) {
      for (const [i, line] of linesOf(fs.readFileSync(join(this.root, rel), "utf8")).entries()) {
        if (wanted(line)) hits.push(`${rel}:${i + 1}: ${show(line)}`);
        if (hits.length >= max) return hits;
      }
    }
    return hits;
  }

  /** Every text file a search looks through, with its lines. Lets other work in between: the app runs in this process. */
  async *texts(): AsyncGenerator<readonly [string, readonly string[]]> {
    for (const [i, rel] of this.#files("").entries()) {
      if (i % 20 === 19) await new Promise((next) => setImmediate(next));
      const text = fs.readFileSync(join(this.root, rel), "utf8");
      if (!text.includes("\0")) yield [rel, linesOf(text)];
    }
  }

  // Text files under base, generated folders and protected paths left out.
  #files(base: string): string[] {
    const start = base === "" ? realpath(this.root) : this.#resolve(base);
    if (isFile(start)) return this.#mayRead(base, start) ? [base] : [];
    const usable = (rel: string): boolean => {
      const full = join(this.root, rel);
      return !isGenerated(rel) && !isProtected(rel, this.#protected) && isFile(full) && fs.statSync(full).size <= SEARCH_FILE_BYTES && this.#mayRead(rel, full);
    };
    if (this.#visible !== null) {
      return [...this.#visible].filter((rel) => (base === "" || rel.startsWith(`${base}/`)) && !rel.split("/").includes(".git") && usable(rel)).sort();
    }
    const out: string[] = [];
    const visit = (dir: string, rel: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = rel === "" ? e.name : `${rel}/${e.name}`;
        if (!e.isDirectory()) {
          if (usable(child)) out.push(child);
        } else if (e.name !== ".git" && !isGenerated(`${child}/`) && !isProtected(child, this.#protected)) visit(join(dir, e.name), child);
      }
    };
    if (isDir(start)) visit(start, base);
    return out.sort();
  }

  // A link counts as the file it leads to, so it cannot show a file that is protected, untracked or outside the repository.
  #mayRead(rel: string, full: string): boolean {
    if (this.#visible !== null && !this.#visible.has(rel)) return false;
    try {
      const [real, root] = [realpath(full), realpath(this.root)];
      if (!isSymlink(full) && real === join(root, rel)) return true;
      if (!real.startsWith(`${root}/`)) return false;
      const target = real.slice(root.length + 1);
      return (this.#visible === null || this.#visible.has(target)) && !isProtected(target, this.#protected);
    } catch {
      return false;
    }
  }

  #resolve(path: string): string {
    return resolveInWorktree(this.root, path, this.#protected);
  }

  // --- writing (I2 through applyEdits) ---

  #write(edit: Edit): string {
    const rel = normalizePath(edit.path);
    this.#refuse(rel);
    const result = applyEdits({ root: this.root, edits: [edit], modify: [rel], create: [rel], protectedPaths: this.#protected,
      rewriteMaxBytes: REWRITE_BYTES, own: [...this.created] });
    if (result.rejections[0]) throw new ToolError(result.rejections[0].message);
    result.written.forEach((p) => this.touched.add(p));
    result.created.forEach((p) => this.created.add(p));
    return result.written.length === 0 ? `${rel}: no change` : `${rel}: written (${fs.statSync(join(this.root, rel)).size} bytes)`;
  }

  #append(path: string, content: string): string {
    const rel = normalizePath(path);
    if (!this.created.has(rel)) throw new ToolError(`${rel} was not created in this task; append_file only extends files you created`);
    return this.#write({ op: "create", path: rel, content: fs.readFileSync(this.#resolve(rel), "utf8") + content });
  }

  // Only a file the plan lets the task change or delete, or one the agent created in this task. A field run could not
  // remove a file its task named, and committed nothing as done.
  #delete(path: string): string {
    const rel = normalizePath(path);
    if (!this.#deletable.has(rel) && !this.created.has(rel)) {
      const allowed = [...new Set([...this.#deletable, ...this.created])].sort().join(", ");
      throw new ToolError(`${rel} is not a file this task may delete (${allowed === "" ? "none" : allowed}); the plan must list it under files.delete ` +
        "(or files.modify), or you must have created it in this task");
    }
    this.#refuse(rel);
    const result = applyEdits({ root: this.root, edits: [{ op: "delete", path: rel }], modify: [], create: [], remove: [rel], protectedPaths: this.#protected });
    if (result.rejections[0]) throw new ToolError(result.rejections[0].message);
    result.written.forEach((p) => this.touched.add(p));
    this.created.delete(rel);
    return `${rel}: deleted`;
  }

  // @throws ToolError when a file may not be written or deleted here
  #refuse(rel: string): void {
    if (this.#only !== null && !this.#only.has(rel)) throw new ToolError(`only ${[...this.#only].join(", ")} may be changed here`);
    const owner = this.#reserved.get(rel);
    if (owner !== undefined && !this.#planned.has(rel)) {
      throw new ToolError(`${rel} belongs to task ${owner}, later in the plan; leave it to that task, or it will have nothing left to do. Finish this ` +
        `task with its own files. If its checks fail only because ${rel} is not written yet, say so in finish`);
    }
    // A test the agent wrote in this task proves nothing yet, so it may fix it.
    const config = CHECK_CONFIG.some((re) => re.test(rel));
    if (!this.#planned.has(rel) && (config || (TEST_FILE.test(rel) && !this.created.has(rel) && fs.existsSync(join(this.root, rel))))) {
      throw new ToolError(`${rel} is ${config ? "check configuration" : "an existing test"}, which decides whether the project's checks pass, and this ` +
        "task's plan does not name it. Fix the code instead; if the check itself is wrong, say so in finish");
    }
    const max = this.#o.settings.maxFilesPerTask;
    if (!this.touched.has(rel) && this.touched.size >= max) {
      throw new ToolError(`this task may change at most ${max} files (${[...this.touched].sort().join(", ")}); finish, and leave the rest to another task`);
    }
  }

  // A picture of a design as a new file: never over another one, and only where the task may write.
  async #picture(a: Json): Promise<string> {
    const { figma, scoot } = this.#o;
    if (!figma) throw new ToolError("there is no design to take pictures from");
    const rel = normalizePath(scoot ? scoot.pictureFile(textOf(a["node"]), "png") : a["path"]);
    const format = formatOf(rel);
    if (format === null) throw new ToolError(`path must end in ${PICTURE_FORMATS.map((f) => `.${f}`).join(", ")}`);
    const full = this.#resolve(rel);
    if (this.#only !== null) this.#refuse(rel);
    if (fs.existsSync(full)) {
      if (this.created.has(rel)) return `${rel}: saved before; use it`;
      throw new ToolError(`${rel} exists already; choose another name`);
    }
    const data = await figma.picture(a, format);
    writeAtomic(full, data);
    // Not "touched": checks of touched files are for code.
    this.created.add(rel);
    return `${rel}: saved (${Math.ceil(data.length / 1024)} KB)${scoot ? ". Now give this file to scoot_image or scoot_logo" : ""}`;
  }

  async #viewDiff(): Promise<string> {
    if (!this.#o.worktree) throw new ToolError("no worktree");
    const diff = await this.#o.worktree.patch();
    if (diff.trim() === "") return "no changes yet";
    return diff.length > DIFF_CHARS ? `${diff.slice(0, DIFF_CHARS)}\n… (diff cut at ${DIFF_CHARS} characters)` : diff;
  }

  // --- checking (I3: configured gates and commands only) ---

  async #runGate(name: string): Promise<string> {
    const { runner, stack, tests = [] } = this.#o;
    const gate = stack.gates.get(name);
    if (!runner) throw new ToolError("no checks can be run here");
    if (gate === undefined) throw new ToolError(`no gate named ${name.slice(0, 40)}; use one of ${[...stack.gates.keys()].join(", ")}`);
    const files = [...this.touched].filter((rel) => isFile(join(this.root, rel))).sort();
    const { result, output } = await runner.runWithOutput(gate, { files, tests });
    const text = describe(result, output, ` [${gate.blocking ? "blocking" : "optional"}, scope: ${gate.scope}]`);
    return !gate.blocking && result.status !== "passed" ? `${text}\n${OPTIONAL_NOTE}` : text;
  }

  /** whether try_code is offered: there is code, or a page, that Node can read */
  get canTryCode(): boolean {
    if (this.#o.tryCode !== true || !this.#o.runner) return false;
    const isForNode = (f: string): boolean => /\.(?:[cm]?[jt]s|html?)$/i.test(f);
    this.#hasNodeFiles ??= [...this.#planned, ...this.#files("")].some(isForNode); // looked up once: this is asked at every turn
    return this.#hasNodeFiles || [...this.touched].some(isForNode);
  }

  async #tryCode(code: string): Promise<string> {
    const { runner, stack } = this.#o;
    if (!runner || !this.canTryCode) throw new ToolError("code cannot be tried here; use the project's checks");
    if (code.trim() === "") throw new ToolError("give the code to run");
    if (code.length > TRY_CODE_CHARS) throw new ToolError(`the code is too long (${code.length} characters; at most ${TRY_CODE_CHARS})`);
    return tryCode(runner, this.root, code, stack.protectedPaths);
  }

  async #runCommand(name: string, rawParams: unknown): Promise<string> {
    const { runner, settings } = this.#o;
    const command = settings.commands.get(name);
    if (!runner) throw new ToolError("no commands can be run here");
    if (command === undefined) {
      throw new ToolError(`no command named ${name.slice(0, 40)}; use one of ${[...settings.commands.values()].map(signature).join(", ")}. name is one of these, ` +
        "never a shell command, and its values go in params. To look around, use list_dir, search and read_file");
    }
    const params = isObject(rawParams) ? rawParams : {};
    const argv = command.argv.map((a) => {
      const key = /^\{([a-z][a-z0-9_]*)\}$/.exec(a)?.[1];
      return key === undefined ? a : this.#param(command, key, textOf(params[key]).trim());
    });
    const gate: Gate = { name: `command:${command.name}`, argv, scope: "project", parser: null, blocking: false, costRank: 0, phase: "task",
      timeoutSec: command.timeoutSec, suiteArgv: null };
    const { result, output } = await runner.runWithOutput(gate);
    return describe(result, output, "");
  }

  // A parameter value, checked by the kind the command declared; never a flag or a path outside the worktree.
  #param(command: AgentCommand, key: string, value: string): string {
    if (value === "") throw new ToolError(`${command.name} needs ${key}: call run_command with params {"${key}": ...}`);
    if (command.params.get(key) === "path") {
      try {
        const rel = normalizePath(value);
        if (!fs.existsSync(this.#resolve(rel))) throw new ToolError(`${key}: ${rel} does not exist`);
        return rel.startsWith("-") ? `./${rel}` : rel;
      } catch (error) {
        if (error instanceof PathError) throw new ToolError(`${key}: ${error.message}`);
        throw error;
      }
    }
    if (!PARAM_WORD.test(value)) {
      throw new ToolError(`${key}: allowed characters are letters, digits and . _ : / @ ' ( ) [ ] + * ? = - (not starting with - or containing control chars)`);
    }
    if (PARAM_ESCAPE.test(value)) throw new ToolError(`${key}: must not name a place outside the repository`);
    return value;
  }
}

// A model may give a structure where text is wanted, such as a JSON file's content.
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
}

function folder(path: string): string {
  const p = path.trim();
  return p === "" || p === "." ? "" : normalizePath(p);
}

function isGenerated(rel: string): boolean {
  return skipReason(rel) !== null;
}

function signature(c: AgentCommand): string {
  return `${c.name}(${[...c.params.keys()].join(", ")})`;
}

function describe(result: GateResult, output: string, label: string): string {
  const understood = result.diagnostics.some((d) => d.code !== "output" && d.code !== "timeout");
  const end = understood && output.length > SHORT_TAIL ? `output (end, shortened):\n…${output.slice(-SHORT_TAIL)}` : `output (end):\n${output}`;
  return [
    `${result.gate}: ${result.status}${result.reason === null ? "" : ` (${result.reason})`}${label}`,
    ...result.diagnostics.slice(0, 20).map((d) => `- ${[d.file, d.line].filter((x) => x !== null).join(":")}: ${d.message}`),
    ...(output === "" ? [] : [end]),
  ].join("\n");
}
