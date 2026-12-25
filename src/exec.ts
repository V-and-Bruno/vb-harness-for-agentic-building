// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { spawn, type ChildProcessByStdio } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { CommandNotFoundError, UnsafeArgumentError, codeOf, messageOf } from "./errors.ts";
import { isFile, join } from "./fsx.ts";
import { sameName } from "./text.ts";

// The only place the harness starts a subprocess (I3). Commands are argv arrays, never shell strings, and children
// get the environment the caller passes, not the harness's own (I5). Windows never shows them a console window.

/** A complete child environment. */
export type Env = Record<string, string>;

/** Outcome of one subprocess. exitCode is null when it was killed (timeout, abort or signal). */
export interface ExecResult {
  argv: readonly string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  ms: number;
  /** true when the process exited with status 0 and did not time out */
  success: boolean;
}

export interface ExecOptions {
  /** working directory for the child */
  cwd: string;
  env: Env;
  /** seconds before the process tree is killed (default 600) */
  timeoutSec?: number;
  /** byte cap for each of stdout and stderr (default 200 KB) */
  maxOutput?: number;
  /** aborting it kills the process tree; the result then has a null exitCode */
  signal?: AbortSignal;
  /** text for the child's standard input; without it the child has none */
  input?: string;
  /** leave standard input open after the text, for a child that ends when it closes; the caller then aborts it */
  keepInputOpen?: boolean;
  /** called with each piece of standard output as it arrives */
  onOutput?: (text: string) => void;
}

type Child = ChildProcessByStdio<Writable | null, Readable, Readable>;

const DRAIN_GRACE_MS = 5000;
const CMD_META = /[&|<>^%"\r\n]/; // characters cmd.exe interprets even inside arguments
const BATCH_EXT = /\.(?:cmd|bat)$/i;
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const SYSTEM_ROOT = process.env["SystemRoot"] ?? "C:\\Windows";

/** @returns true on native Windows */
export function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Run a command and capture its output.
 * @param argv executable followed by its arguments
 * @throws TypeError when argv or env are malformed
 * @throws UnsafeArgumentError when a Windows batch file would receive a cmd.exe metacharacter
 * @throws CommandNotFoundError when the executable cannot be started
 */
export async function run(argv: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const { timeoutSec = 600, maxOutput = 204_800, signal } = options;
  const started = performance.now();
  const child = await launch(argv, options.cwd, options.env, options.input !== undefined);
  const out = new Capture(child.stdout, maxOutput, options.onOutput);
  const err = new Capture(child.stderr, maxOutput);
  let timedOut = false;
  let aborted = false;
  let settleAbort: (() => void) | null = null;
  const abortedDone = new Promise<null>((resolve) => { settleAbort = () => resolve(null); });
  const abortWatch = (): void => {
    void killTree(child).finally(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      setTimeout(() => settleAbort?.(), 2500).unref();
    });
  };
  const timer = setTimeout(() => {
    timedOut = true;
    abortWatch();
  }, timeoutSec * 1000);
  const onAbort = (): void => {
    aborted = true;
    abortWatch();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  if (child.stdin !== null) {
    child.stdin.on("error", () => {}); // it ended before reading everything
    if (options.keepInputOpen) child.stdin.write(options.input ?? "");
    else child.stdin.end(options.input);
  }
  try {
    const code = await Promise.race([exited(child), abortedDone]);
    // A grandchild may still hold the pipes: give them a moment, then close them and move on.
    await Promise.race([Promise.all([out.done, err.done]), delay(aborted ? 500 : DRAIN_GRACE_MS)]);
    const exitCode = timedOut || aborted ? null : code;
    return {
      argv: [...argv], exitCode, stdout: out.text(), stderr: err.text(), timedOut,
      truncated: out.truncated || err.truncated, ms: Math.round(performance.now() - started),
      success: !timedOut && exitCode === 0,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    child.stdin?.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

/** A process left running (a project's dev server for Preview). */
export class Background {
  static readonly KEEP = 16_384;
  readonly argv: readonly string[];
  readonly pid: number;
  readonly #child: Child;
  #tail: Buffer = Buffer.alloc(0);

  constructor(argv: readonly string[], child: Child) {
    this.argv = [...argv];
    this.pid = child.pid ?? 0;
    this.#child = child;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        const all = Buffer.concat([this.#tail, chunk]);
        this.#tail = all.length > Background.KEEP ? all.subarray(all.length - Background.KEEP) : all;
      });
      stream.on("error", () => {});
    }
  }

  /** @returns whether the process is still running */
  get alive(): boolean {
    return this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** @returns the last few KB of stdout and stderr together */
  get output(): string {
    return this.#tail.toString("utf8");
  }

  /** End the whole process tree and wait briefly for it. */
  async stop(): Promise<void> {
    if (!this.alive) return;
    const gone = exited(this.#child);
    await killTree(this.#child, true);
    await Promise.race([gone, delay(5000)]);
  }
}

/** Start a command and leave it running, with the same checks as run. */
export async function start(argv: readonly string[], options: { cwd: string; env: Env }): Promise<Background> {
  return new Background(argv, await launch(argv, options.cwd, options.env));
}

/**
 * Find an executable the way the system does: each PATH entry, and on Windows each PATHEXT extension.
 * A name with a directory separator is returned as given.
 * @returns the resolved file, or null when nothing matches
 */
export function resolveExecutable(name: string, where: { path: string | undefined; pathext?: string | undefined; windows?: boolean }): string | null {
  const windows = where.windows ?? isWindows();
  if (name.includes("/") || name.includes("\\")) return name;
  const listed = (where.pathext || DEFAULT_PATHEXT).split(";").filter(Boolean);
  const exts = listed.length > 0 ? listed : DEFAULT_PATHEXT.split(";");
  const own = path.extname(name);
  let names = [name];
  if (windows && !(own !== "" && exts.some((e) => sameName(e, own)))) {
    const withExt = exts.map((e) => name + e.toLowerCase());
    names = own === "" ? withExt : [name, ...withExt];
  }
  const dirs = (where.path ?? "").split(windows ? ";" : ":").map((d) => d.replace(/^"|"$/g, "")).filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const candidate = join(dir, n);
      if (isFile(candidate) && (windows || executable(candidate))) return candidate;
    }
  }
  return null;
}

/**
 * Windows: resolve argv[0] through the child's PATH and PATHEXT, and refuse cmd.exe metacharacters in the arguments
 * of a .cmd or .bat file.
 * @throws CommandNotFoundError, UnsafeArgumentError
 */
export function prepare(argv: readonly string[], env: Env): string[] {
  const [name = "", ...args] = argv;
  const resolved = resolveExecutable(name, { path: envLookup(env, "PATH"), pathext: envLookup(env, "PATHEXT"), windows: true });
  if (resolved === null) throw new CommandNotFoundError(`cannot run ${JSON.stringify(name)}: not found on PATH`);
  if (BATCH_EXT.test(resolved)) {
    const bad = args.find((a) => CMD_META.test(a));
    if (bad !== undefined) {
      throw new UnsafeArgumentError(`refused: argument ${JSON.stringify(bad)} for ${path.basename(resolved)} contains a cmd.exe metacharacter`);
    }
    if (/["%\r\n]/.test(resolved)) throw new UnsafeArgumentError(`refused: cmd.exe cannot run ${JSON.stringify(resolved)} safely`);
  }
  return [resolved, ...args];
}

/** @returns an environment value, matched without regard to letter case (Windows "Path") */
export function envLookup(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  if (Object.hasOwn(env, key)) return env[key];
  const found = Object.keys(env).find((k) => sameName(k, key));
  return found === undefined ? undefined : env[found];
}

async function launch(argv: readonly string[], cwd: string, env: Env, takesInput = false): Promise<Child> {
  checkArgv(argv);
  checkEnv(env);
  const windows = isWindows();
  const stdin = takesInput ? "pipe" : "ignore";
  const [file = "", ...args] = windows ? prepare(argv, env) : argv;
  const child = windows && BATCH_EXT.test(file) ? spawnBatch(file, args, cwd, env, stdin) : spawnDirect(file, args, cwd, env, stdin);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error) => {
      const why = codeOf(error) === "EACCES" ? "permission denied running" : "cannot run";
      reject(new CommandNotFoundError(`${why} ${JSON.stringify(argv[0])}: ${messageOf(error)}`));
    });
  });
  child.on("error", () => {}); // a failed kill is handled by the caller's timeout
  return child;
}

function spawnDirect(file: string, args: string[], cwd: string, env: Env, stdin: "pipe" | "ignore"): Child {
  return spawn(file, args, { cwd, env, shell: false, windowsHide: true, detached: !isWindows(), stdio: [stdin, "pipe", "pipe"] }) as Child;
}

// Windows runs a batch file only through cmd.exe. The arguments hold no metacharacter (prepare refused those), and
// each one that needs it is quoted here, so cmd.exe sees exactly one command. /v:off keeps "!" ordinary.
function spawnBatch(file: string, args: string[], cwd: string, env: Env, stdin: "pipe" | "ignore"): Child {
  const line = [`"${file.replaceAll("/", "\\")}"`, ...args.map(quoteForBatch)].join(" ");
  return spawn(systemTool("cmd.exe"), ["/d", "/v:off", "/s", "/c", `"${line}"`], {
    cwd, env, shell: false, windowsHide: true, windowsVerbatimArguments: true, stdio: [stdin, "pipe", "pipe"],
  }) as Child;
}

function systemTool(name: string): string {
  return path.join(SYSTEM_ROOT, "System32", name);
}

function quoteForBatch(arg: string): string {
  if (/^[\w.:/\\@+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\+$/, "$&$&")}"`; // a backslash before the closing quote would escape it
}

function exited(child: Child): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

/** Kill a process and its children; graceful sends SIGTERM first where the system has it. */
async function killTree(child: Child, graceful = false): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (isWindows()) {
    const killer = spawn(systemTool("taskkill.exe"), ["/T", "/F", "/PID", String(pid)], {
      env: { SystemRoot: SYSTEM_ROOT }, shell: false, windowsHide: true, stdio: "ignore",
    });
    await new Promise<void>((resolve) => {
      killer.once("exit", () => resolve());
      killer.once("error", () => resolve());
    });
    return;
  }
  try {
    if (graceful) {
      process.kill(-pid, "SIGTERM");
      for (let i = 0; i < 5; i += 1) {
        await delay(100);
        process.kill(-pid, 0); // throws once the whole group is gone
      }
    }
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Reads a stream to its end, keeping at most limit bytes. */
class Capture {
  readonly done: Promise<void>;
  truncated = false;
  readonly #chunks: Buffer[] = [];

  constructor(stream: Readable, limit: number, onText?: (text: string) => void) {
    let size = 0;
    const decoder = new TextDecoder(); // characters cut across chunks are joined
    stream.on("data", (chunk: Buffer) => {
      onText?.(decoder.decode(chunk, { stream: true }));
      const room = limit - size;
      if (chunk.length > room) this.truncated = true;
      if (room <= 0) return;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      this.#chunks.push(kept);
      size += kept.length;
    });
    this.done = new Promise((resolve) => {
      stream.once("close", resolve);
      stream.once("end", resolve);
      stream.once("error", () => resolve());
    });
  }

  /** @returns what was read, with invalid UTF-8 replaced */
  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

function checkArgv(argv: unknown): void {
  if (!Array.isArray(argv) || argv.length === 0) throw new TypeError("argv: expected non-empty array");
  argv.forEach((arg: unknown, i) => {
    if (typeof arg !== "string") throw new TypeError(`argv[${i}]: expected string, got ${typeof arg}`);
    if (arg.includes("\0")) throw new TypeError(`argv[${i}]: contains NUL byte`);
  });
  if (argv[0] === "") throw new TypeError("argv[0]: empty executable name");
}

function checkEnv(env: unknown): void {
  if (typeof env !== "object" || env === null) throw new TypeError("env: expected object");
  if (env === process.env) throw new TypeError("env: pass a child environment, not process.env (I5)");
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") throw new TypeError(`env: values must be strings (${JSON.stringify(k)})`);
    if (k.includes("\0") || k.includes("=")) throw new TypeError(`env: key ${JSON.stringify(k)} contains NUL or '='`);
    if (v.includes("\0")) throw new TypeError(`env: value for ${JSON.stringify(k)} contains NUL byte`);
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
