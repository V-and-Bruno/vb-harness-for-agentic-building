// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as process from "node:process";
import { type Config, PROJECT_NAME, parseConfig, stackFor } from "./config.ts";
import { CommandNotFoundError, ConfigError, GitError, ParseError } from "./errors.ts";
import { detectFramework } from "./evidence/version.ts";
import * as exec from "./exec.ts";
import { absolute, basename, dirname, isDir, isFile, join, readJson, realpath, slash, writeJson } from "./fsx.ts";
import { gateEnv } from "./gates/env.ts";
import type { Stack } from "./gates/gate.ts";
import { type Suggestion, suggestStack, suggestionLines } from "./gates/suggest.ts";
import { type Json, isObject } from "./parse.ts";
import { ASTRO_CHECK_FIX, type Fix, type FixView, commitFix, dependencyChanges, fixCommand, fixView, runFix, setupFixes, setupProblem } from "./project-setup.ts";
import { CLONE_URL, Git } from "./repo/git.ts";
import { starterFiles } from "./starter.ts";

/** linked: it lives outside projects/ and is remembered in config.json. */
export interface Project { name: string; path: string; linked: boolean }

/** What the picker shows under the selected project. */
export interface ProjectStatus {
  name: string;
  display: string;
  git: boolean;
  branch: string | null;
  clean: boolean | null;
  stack: string | null;
  version: string | null;
  /** why it cannot be built in, or null */
  error: string | null;
  /** one-click fixes for what stops a build */
  fixes: FixView[];
  /** its stack has a dev server command for Preview */
  preview: boolean;
}

/** What a download or install would do, shown in the confirm dialog before it runs. */
export interface ProjectPlan { action: string; command: string; target: string }

export const TEMPLATES = ["scoot", "scoot-web", "astro", "nextjs", "vite", "blank"] as const;
export type Template = (typeof TEMPLATES)[number];
const CREATE: Record<Exclude<Template, "blank">, (name: string) => string[]> = {
  scoot: (name) => ["npm", "create", "vb-scoot@latest", name, "--", "--mode", "static"],
  "scoot-web": (name) => ["npm", "create", "vb-scoot@latest", name, "--", "--mode", "web"],
  astro: (name) => ["npm", "create", "astro@latest", name, "--", "--template", "minimal", "--install", "--no-git", "--yes"],
  nextjs: (name) => ["npx", "--yes", "create-next-app@latest", name, "--ts", "--eslint", "--app", "--no-tailwind", "--src-dir", "--import-alias", "@/*", "--use-npm", "--yes"],
  vite: (name) => ["npm", "create", "vite@latest", name, "--", "--template", "react-ts"],
};
const VITE_INSTALL: Fix = { id: "install", label: "Install the project's dependencies", steps: [["npm", "install", "--ignore-scripts"]] };
/** What runs after a template's own command, and what that command is called in an error. */
const AFTER: Record<Exclude<Template, "blank">, { name: string; fix: Fix | null }> = {
  scoot: { name: "npm create vb-scoot", fix: null }, "scoot-web": { name: "npm create vb-scoot", fix: null }, // it installs and commits itself
  astro: { name: "npm create astro", fix: ASTRO_CHECK_FIX }, nextjs: { name: "create-next-app", fix: null }, vite: { name: "npm create vite", fix: VITE_INSTALL },
};
const GITIGNORE = "node_modules/\ndist/\n.next/\n.astro/\n.env\n.env.*\n!.env.example\n*.pem\n*.key\n.DS_Store\nThumbs.db\n";
/** The id of the fix that sets up a project's checks. It runs nothing: it writes a stack into config.json. */
export const CHECKS_FIX = "checks";

const WINDOWS_PICKER = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
  "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::EnableVisualStyles(); " +
  "$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; Opacity = 0; ShowInTaskbar = $true; Width = 1; Height = 1; StartPosition = 'CenterScreen' }; " +
  "$o.Show(); $o.Activate(); " +
  "$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose a project folder'; " +
  "try { if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } } finally { $o.Dispose() }";

// The one place this module starts a process (I4): fixed commands for starter templates and the folder picker.
function runFixed(argv: readonly string[], cwd: string, env: exec.Env, timeoutSec = 900): Promise<exec.ExecResult> {
  return exec.run(argv, { cwd, env, timeoutSec, maxOutput: 65_536 });
}

/**
 * Open the system's own folder picker, because the user asked. The app never browses the disk itself.
 * @returns the chosen folder, or null when cancelled
 * @throws ConfigError when this computer has no picker
 */
export async function pickFolder(env: exec.Env): Promise<string | null> {
  const title = "Choose a project folder";
  const cwd = process.cwd();
  const pickers = {
    win32: [["powershell", "-NoProfile", "-STA", "-Command", WINDOWS_PICKER]],
    darwin: [["osascript", "-e", `POSIX path of (choose folder with prompt "${title}")`]],
  }[process.platform as string] ?? [["zenity", "--file-selection", "--directory", `--title=${title}`], ["kdialog", "--getexistingdirectory", cwd, "--title", title]];
  for (const argv of pickers) {
    try {
      return (await runFixed(argv, cwd, env, 120)).stdout.trim() || null;
    } catch (error) {
      if (!(error instanceof CommandNotFoundError)) throw error;
    }
  }
  throw new ConfigError("no native folder picker found on this computer; paste the folder's full path instead");
}

/**
 * Open a project folder in the OS file manager (File Explorer on Windows, Finder on macOS, Files on Linux).
 * Only called locally for a registered project folder when the user asks.
 */
export async function openProjectFolder(dir: string, env: exec.Env): Promise<void> {
  if (!isDir(dir)) throw new ConfigError("that project folder does not exist on disk");
  const target = process.platform === "win32" ? dir.replaceAll("/", "\\") : dir;
  const argv = process.platform === "win32"
    ? ["powershell", "-NoProfile", "-Command", "Invoke-Item -LiteralPath $env:VBH_OPEN_DIR"]
    : process.platform === "darwin" ? ["open", target]
      : ["xdg-open", target];
  const runEnv = process.platform === "win32" ? { ...env, VBH_OPEN_DIR: target } : env;
  try {
    const res = await runFixed(argv, dir, runEnv, 15);
    if (!res.success) throw new ConfigError(`could not open folder: ${(res.stderr || res.stdout).trim() || `exit ${res.exitCode}`}`);
  } catch (error) {
    if (error instanceof CommandNotFoundError) throw new ConfigError("no file manager command found on this computer");
    throw error;
  }
}

export interface ProjectsOptions {
  /** the harness folder (next to config.json) */
  home: string;
  configPath: string;
  config: Config | null;
  env: exec.Env;
}

/** The folder's name for what the user calls a project: "Bäckerei Müller & Söhne" is "Backerei-Muller-Sohne". A path is no name. */
export function folderName(said: string): string {
  const name = said.trim();
  if (/[\\/]|^\./.test(name)) return "";
  return name.replaceAll("ß", "ss").normalize("NFKD").replace(/\p{M}/gu, "").replace(/['’]/g, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[._-]+|[.-]+$/g, "").slice(0, 60).replace(/[.-]+$/, "");
}

/**
 * The projects the app builds in (DESIGN.md 11.3): folders under <home>/projects/, and folders the user linked once,
 * stored by name in config.json. A folder is pasted or picked, then validated. Paths are shown short.
 */
export class Projects {
  readonly #o: ProjectsOptions;
  readonly #home: string;
  readonly #dir: string;

  constructor(options: ProjectsOptions) {
    this.#o = options;
    this.#home = absolute(options.home);
    this.#dir = join(this.#home, "projects");
  }

  /** @returns by name */
  list(): Project[] {
    const names = isDir(this.#dir) ? fs.readdirSync(this.#dir).filter((d) => PROJECT_NAME.test(d) && isDir(join(this.#dir, d))) : [];
    const own = names.map((name) => ({ name, path: join(this.#dir, name), linked: false }));
    const linked = [...this.#linked()].filter(([name]) => !names.includes(name)).map(([name, path]) => ({ name, path, linked: true }));
    return [...own, ...linked].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  /** @throws ConfigError */
  find(name: string): Project {
    const found = this.list().find((p) => p.name === name);
    if (found === undefined) throw new ConfigError(`no project named ${name.slice(0, 64)}`);
    return found;
  }

  /** @returns the stack set up for the project, or the configured one whose detect files it has */
  stackFor(path: string): Stack | null {
    const config = this.#current();
    return config === null ? null : stackFor(config, path);
  }

  /** Check a folder for building: a git repository at its top level, its branch, clean or not, and its stack. */
  async status(path: string, name: string = basename(path)): Promise<ProjectStatus> {
    const base: ProjectStatus = { name, display: this.display(path), git: false, branch: null, clean: null, stack: null, version: null, error: null, fixes: [], preview: false };
    const problem = pathProblem(path);
    if (problem !== null) return { ...base, error: problem };
    try {
      const git = this.#git();
      const top = (await git.run(["rev-parse", "--show-toplevel"], path)).trim();
      if (!sameDir(top, path)) return { ...base, git: true, error: `this folder is inside the repository ${this.display(top)}; use its top folder` };
      const branch = (await git.run(["rev-parse", "--abbrev-ref", "HEAD"], path)).trim();
      const porcelain = await git.run(["status", "--porcelain", "--untracked-files=all"], path);
      const stack = this.stackFor(path);
      const fixes = this.#fixes(path, stack, porcelain);
      const clean = porcelain.trim() === "";
      let version: string | null = null;
      if (stack !== null) {
        const text = (k: string): string => (typeof stack.framework[k] === "string" ? stack.framework[k] : stack.name);
        const f = detectFramework(path, text("name"), text("lockfilePackage"));
        version = f.known ? (f.installed ?? `${f.major}.x`) : null;
      }
      const changed = clean ? null : dependencyChanges(porcelain);
      const error = changed ? `uncommitted dependency changes (${changed.join(", ")}): commit them before a build`
        : !clean ? "uncommitted changes: commit or stash them before a build"
          : stack !== null ? setupProblem(stack, path)
            : fixes.length > 0 ? "no checks are set up for this project yet, so nothing can prove that a change works"
              : "no checks found here: add a test, type check or build command first, so there is something to prove a change with";
      return { ...base, git: true, branch, clean, stack: stack?.name ?? null, version, error, fixes: fixes.map(fixView), preview: stack !== null && (stack.preview !== null || isPlainSite(path)) };
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      return { ...base, error: error.message.includes("not a git repository") ? "not a git repository (run git init and commit first)" : error.message.slice(0, 200) };
    }
  }

  /** @returns the one-click fixes the picker offers for a project */
  async fixesFor(path: string): Promise<Fix[]> {
    return this.#fixes(path, this.stackFor(path), await this.#git().run(["status", "--porcelain", "--untracked-files=all"], path));
  }

  // Committing dependency files when they are the only uncommitted changes, else what is missing.
  #fixes(path: string, stack: Stack | null, porcelain: string): Fix[] {
    if (porcelain.trim() !== "") {
      const files = dependencyChanges(porcelain);
      return files === null ? [] : [commitFix(files)];
    }
    if (stack !== null) return setupProblem(stack, path) === null ? [] : setupFixes(stack, path);
    const found = suggestStack(path); // its steps are the checks themselves, to show before they are added
    return found === null ? [] : [{ id: CHECKS_FIX, label: `Set up checks (${found.label})`, steps: Object.values(found.stack.gates).map((g) => g.argv) }];
  }

  /**
   * Write the suggested checks for one project into config.json. Only after the user saw them and confirmed.
   * @returns the checks added, one line each
   * @throws ParseError when there is nothing to suggest, or the project already has checks
   */
  addChecks(path: string): string[] {
    if (this.stackFor(path) !== null) throw new ParseError("this project already has checks");
    const found = suggestStack(path);
    if (found === null) throw new ParseError("no checks found in this project");
    this.#writeChecks(realpath(path), found.stack);
    return suggestionLines(found.stack);
  }

  #writeChecks(path: string, stack: Suggestion["stack"]): void {
    const base = basename(path).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
    this.#update((cfg) => {
      const stacks = isObject(cfg["stacks"]) ? cfg["stacks"] : {};
      let name = base;
      for (let n = 2; name in stacks; n += 1) name = `${base}-${n}`;
      cfg["stacks"] = { ...stacks, [name]: { ...stack, project: path } };
    });
  }

  /**
   * Remember a folder outside projects/ by name.
   * @param addChecks also add the suggested checks when no stack matches, so it is ready to build in
   * @throws ParseError when the folder cannot be used
   */
  link(path: string, addChecks = false): Project {
    const real = this.#usable(path, "that folder is part of the harness itself; link a project folder");
    let project = this.list().find((p) => p.linked && sameDir(p.path, real));
    if (project === undefined) {
      const name = this.#unique(basename(real).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64));
      this.#update((cfg) => { cfg["projects"] = [...(Array.isArray(cfg["projects"]) ? cfg["projects"] : []), { name, path: real }]; });
      project = { name, path: real, linked: true };
    }
    if (addChecks) this.#checksIfNone(real);
    return project;
  }

  unlink(name: string): void {
    this.#update((cfg) => {
      cfg["projects"] = (Array.isArray(cfg["projects"]) ? cfg["projects"] : []).filter((p) => !(isObject(p) && p["name"] === name));
    });
  }

  #checksIfNone(path: string): void {
    if (this.stackFor(path) === null && suggestStack(path) !== null) this.addChecks(path);
  }

  /** @param path a local folder that is not yet a git repository. @throws ParseError */
  initGitPlan(path: string): ProjectPlan {
    const real = this.#usable(path, "that folder is part of the harness itself");
    const ignore = isFile(join(real, ".gitignore")) ? "" : "create default .gitignore && ";
    return { action: "Initialize Git repository", command: `${ignore}git init -b main && git add -A && git commit -m "Initial commit"`, target: this.display(real) };
  }

  /** Turn a plain folder into a git repository with a first commit, so builds can branch safely (I11). */
  async initGit(path: string): Promise<ProjectStatus> {
    this.initGitPlan(path);
    const real = realpath(path);
    await this.#firstCommit(real, "Initial commit");
    return this.status(real);
  }

  async #firstCommit(path: string, message: string): Promise<void> {
    if (!isFile(join(path, ".gitignore"))) fs.writeFileSync(join(path, ".gitignore"), GITIGNORE);
    const git = this.#git();
    await git.run(["init", "-q", "-b", "main"], path);
    await git.run(["add", "-A"], path);
    await git.run(["commit", "--no-verify", "-m", message], path);
  }

  /** @param name defaults to the repository's name. @throws ParseError */
  clonePlan(url: string, name = ""): ProjectPlan {
    const from = url.trim();
    if (!CLONE_URL.test(from)) throw new ParseError("only https URLs can be cloned, such as https://github.com/owner/repo.git");
    const target = `projects/${this.#newName(name === "" ? basename(from, ".git") : name)}`;
    return { action: "clone", command: `git clone --depth 1 -- ${from} ${target}`, target };
  }

  /** Download a repository into projects/<name>. Only after the user confirmed the plan. */
  async clone(url: string, name = ""): Promise<Project> {
    const { target } = this.clonePlan(url, name);
    fs.mkdirSync(this.#dir, { recursive: true });
    await this.#git().run(["clone", "--depth", "1", "--", url.trim(), target], this.#home);
    return this.find(basename(target));
  }

  /** @throws ParseError */
  createPlan(name: string, template: string = "scoot"): ProjectPlan {
    const kind = TEMPLATES.find((t) => t === template);
    if (kind === undefined) throw new ParseError(`unknown template ${JSON.stringify(template)}`);
    const isScootKind = kind === "scoot" || kind === "scoot-web";
    // VB Scoot takes no dot in a name, Next.js no capital letter.
    const n = this.#newName(isScootKind ? name.trim().replace(/(?<=\w)\.(?=\w)/g, "-") : kind === "nextjs" ? name.toLowerCase() : name);
    const fix = kind === "blank" ? null : AFTER[kind].fix;
    const install = fix === null ? "" : `${fixCommand(fix)}, `;
    const command = kind === "blank"
      ? "create index.html, style.css, app.js, check-page.mjs and package.json (no downloads), git init and a first commit"
      : `${CREATE[kind](n).join(" ")}   (in projects/)${isScootKind ? ", which also downloads VB Scoot and makes a first commit" : `, then ${install}git init and a first commit`}`;
    return { action: "create", command, target: `projects/${n}` };
  }

  /** Create a project in projects/<name> from a starter template. Only after the user confirmed the plan. */
  async create(rawName: string, template: string = "scoot"): Promise<Project> {
    const name = basename(this.createPlan(rawName, template).target);
    const kind = template as Template; // checked by createPlan
    const path = join(this.#dir, name);
    fs.mkdirSync(this.#dir, { recursive: true });
    const fail = (what: string, output: string): never => {
      throw new ConfigError(`${what} failed: ${output.trim().split("\n").slice(-5).join("\n").slice(0, 400)}`);
    };
    if (kind === "blank") {
      writeBlank(path, name);
    } else {
      const { name: what, fix: more } = AFTER[kind];
      let r: exec.ExecResult;
      try {
        r = await runFixed(CREATE[kind](name), this.#dir, this.#o.env);
      } catch (error) {
        throw error instanceof CommandNotFoundError ? new ConfigError("npm was not found: install Node.js first") : error;
      }
      if (!r.success) fail(what, `${r.stdout}\n${r.stderr}`);
      const added = more === null ? null : await runFix(more, path, this.#o.env);
      if (more !== null && added?.ok === false) fail(fixCommand(more), added.output);
    }
    if (!fs.existsSync(join(path, ".git"))) await this.#firstCommit(path, `New ${kind} project`);
    this.#checksIfNone(path);
    return this.find(name);
  }

  /** @returns a path for people: projects/<name>, ~/... for the home folder, the middle cut when long */
  display(path: string): string {
    const p = slash(path).replace(/\/$/, "");
    const user = this.#o.env["USERPROFILE"] ?? this.#o.env["HOME"] ?? "";
    const inHome = below(p, this.#home);
    const inUser = inHome === null && user !== "" ? below(p, user) : null;
    const shown = inHome ?? (inUser === null ? p : `~/${inUser}`);
    return shown.length > 48 ? `${shown.slice(0, 18)}…${shown.slice(-27)}` : shown;
  }

  // The folder's real path when a project can live there.
  #usable(path: string, inHarness: string): string {
    const problem = pathProblem(path);
    if (problem !== null) throw new ParseError(problem);
    const real = realpath(path);
    if (below(real, this.#home) !== null || sameDir(real, this.#home)) throw new ParseError(inHarness);
    return real;
  }

  #newName(name: string): string {
    const n = folderName(name);
    if (!PROJECT_NAME.test(n) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(n)) throw new ParseError("give it a name with letters from a to z or digits");
    if (this.list().some((p) => p.name === n) || fs.existsSync(join(this.#dir, n))) throw new ParseError(`a project named ${n} already exists`);
    return n;
  }

  #unique(wanted: string): string {
    const base = wanted === "" ? "project" : wanted;
    const names = this.list().map((p) => p.name);
    for (let n = 1; ; n += 1) {
      const suffix = n === 1 ? "" : `-${n}`;
      const name = base.slice(0, 64 - suffix.length) + suffix;
      if (!names.includes(name)) return name;
    }
  }

  // The config as the file has it now: links and checks are added while the app runs.
  #current(): Config | null {
    if (!isFile(this.#o.configPath)) return this.#o.config;
    try {
      return parseConfig(readJson(this.#o.configPath), this.#o.env);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ParseError) return this.#o.config;
      throw error;
    }
  }

  #linked(): ReadonlyMap<string, string> {
    return this.#current()?.projects ?? new Map();
  }

  #update(change: (cfg: Json) => void): void {
    if (!isFile(this.#o.configPath)) throw new ParseError("set up a model provider first (Settings), then link projects");
    const cfg = readJson(this.#o.configPath) as Json;
    change(cfg);
    parseConfig(cfg);
    writeJson(this.#o.configPath, cfg);
  }

  #git(): Git {
    const env = { ...gateEnv(this.#o.env, this.#o.config?.gateEnvAllow ?? []), GIT_TERMINAL_PROMPT: "0" };
    return new Git({ env, cacheDir: join(this.#home, ".cache"), timeoutSec: 600 });
  }
}

/** @returns whether a folder is a website as it is: a page at its top */
export const isPlainSite = (dir: string): boolean => isFile(join(dir, "index.html"));

function writeBlank(path: string, name: string): void {
  fs.mkdirSync(path, { recursive: true });
  for (const [file, text] of Object.entries(starterFiles(name))) fs.writeFileSync(join(path, file), text);
}

function pathProblem(path: string): string | null {
  if (path.trim() === "") return "paste the folder's full path";
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(path)) return "use a full path, starting at the drive or /";
  return isDir(path) ? null : "no folder at that path";
}

function sameDir(a: string, b: string): boolean {
  try {
    const [x, y] = [fs.statSync(a, { bigint: true }), fs.statSync(b, { bigint: true })];
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

// The part of path below base, comparing folders on disk, so different spellings of one folder (Windows short names,
// letter case) match. null when path is not below base.
function below(path: string, base: string): string | null {
  if (!isDir(base)) return null;
  const rest: string[] = [];
  for (let at = slash(path); dirname(at) !== at; at = dirname(at)) {
    rest.unshift(basename(at));
    if (sameDir(dirname(at), base)) return rest.join("/");
  }
  return null;
}
