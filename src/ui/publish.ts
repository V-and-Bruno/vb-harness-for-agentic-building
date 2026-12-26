// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { CommandNotFoundError, ConfigError, ParseError, UnsafeArgumentError, messageOf } from "../errors.ts";
import * as exec from "../exec.ts";
import { isFile, join } from "../fsx.ts";
import { gateEnv, looksSecret } from "../gates/env.ts";
import { type Json, isObject } from "../parse.ts";
import { sameName } from "../text.ts";

// "Put it online" for VB Scoot projects inside VB Harness (I3, I4, I5, I15).
//
// Runs the project's own `vbs deploy --json` through exec.run with strictly validated flags. Only reachable from
// localhost by a person clicking in the app — never from LAN and never from any model or tool. Passwords for the
// first admin travel only on standard input and are never kept or logged.

const VBS_DEPLOY = ["npx", "--offline", "--no", "--", "vbs", "deploy", "--json"] as const;
const PASS_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "HOMEDRIVE", "HOMEPATH", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const SITE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
const CONFIRM_CODE = /^[0-9a-f]{16,64}$/;
const LAST_STEPS = new Set(["account", "choose", "repair", "name", "yes", "admin", "online", "problem"]);
const TIMEOUT_SEC = 900;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export interface OnlineSite { address: string; at: string }
export interface PublishEvent extends Json { step: string }
export interface PublishView { project: string; state: PublishEvent | null; busy: boolean; online: OnlineSite | null }

export type PublishRunner = (argv: readonly string[], options: exec.ExecOptions) => Promise<exec.ExecResult>;
const defaultRunner: PublishRunner = (argv, options) => exec.run(argv, options);

interface Kept {
  account?: string;
  name?: string;
  same?: boolean;
  confirm?: string;
}

interface Session {
  state: PublishEvent | null;
  kept: Kept;
  run: AbortController | null;
  done: Promise<void> | null;
}

export type Press =
  | { kind: "stop" }
  | { kind: "start" }
  | { kind: "go" }
  | { kind: "signIn" }
  | { kind: "repair" }
  | { kind: "yes" }
  | { kind: "later" }
  | { kind: "nobody" }
  | { kind: "account"; account: string }
  | { kind: "name"; name: string; same: boolean }
  | { kind: "admin"; email: string; password: string };

/** Read the saved live URL of a VB Scoot project, if it has been published before. Holds nothing secret. */
export function onlineOf(projectPath: string): OnlineSite | null {
  const file = join(projectPath, "context", "cloudflare.json");
  if (!isFile(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isObject(raw)) return null;
    const address = typeof raw["address"] === "string" && isHttpUrl(raw["address"]) ? raw["address"] : null;
    const at = typeof raw["at"] === "string" && raw["at"] !== "" ? raw["at"] : null;
    return address !== null && at !== null ? { address, at } : null;
  } catch {
    return null;
  }
}

/** Child environment for publishing: scrubbed base + proxy/home vars, no secrets (I5), and no CI=1 so login can open a browser. */
export function publishEnv(env: exec.Env): exec.Env {
  const out = gateEnv(env, Object.keys(env).filter((k) => PASS_ENV.some((p) => sameName(p, k)) && !looksSecret(k)));
  delete out["CI"];
  return out;
}

/** Validate a button press from the browser. Never accepts commands or raw flags. @throws ParseError */
export function pressOf(data: unknown): Press {
  if (!isObject(data)) throw new ParseError("publish: expected an object");
  const press = data["press"];
  const text = (k: string, most: number): string => {
    const v = data[k];
    if (typeof v !== "string" || v.length > most) throw new ParseError(`${k}: invalid text`);
    return v;
  };
  switch (press) {
    case "stop": return { kind: "stop" };
    case "start": return { kind: "start" };
    case "go": return { kind: "go" };
    case "signIn": return { kind: "signIn" };
    case "repair": return { kind: "repair" };
    case "yes": return { kind: "yes" };
    case "later": return { kind: "later" };
    case "nobody": return { kind: "nobody" };
    case "account": {
      const account = text("account", 32);
      if (!ACCOUNT_ID.test(account)) throw new ParseError("account: expected a 32-character Cloudflare account id");
      return { kind: "account", account };
    }
    case "name": return { kind: "name", name: text("name", 80).trim().toLowerCase(), same: data["same"] === true };
    case "admin": return { kind: "admin", email: text("email", 200).trim(), password: text("password", 200) };
    default: throw new ParseError(`publish: unknown action ${JSON.stringify(String(press ?? ""))}`);
  }
}

/** Build the fixed argv array for `vbs deploy --json`. @throws ParseError */
export function deployArgv(press: Exclude<Press, { kind: "stop" }>, kept: Kept): { argv: string[]; nextKept: Kept; input?: string } {
  const stay: Kept = {
    ...(kept.account === undefined ? {} : { account: kept.account }),
    ...(kept.name === undefined ? {} : { name: kept.name }),
    ...(kept.same === true ? { same: true } : {}),
  };
  let nextKept: Kept = stay;
  const flags: string[] = [];
  let input: string | undefined;

  if (press.kind === "start") {
    nextKept = {};
  } else if (press.kind === "account") {
    nextKept = { ...stay, account: press.account };
  } else if (press.kind === "name") {
    if (!SITE_NAME.test(press.name)) throw new ParseError("Use lowercase letters, digits and dashes (2 to 50 characters, starting and ending with a letter or digit).");
    nextKept = { ...(stay.account === undefined ? {} : { account: stay.account }), name: press.name, ...(press.same ? { same: true } : {}) };
  }

  if (nextKept.account !== undefined) flags.push("--account", nextKept.account);
  if (nextKept.name !== undefined) flags.push("--name", nextKept.name);
  if (nextKept.same === true) flags.push("--same");

  switch (press.kind) {
    case "signIn": flags.push("--sign-in"); break;
    case "repair": flags.push("--fix"); break;
    case "later": flags.push("--later"); break;
    case "nobody": flags.push("--admin"); input = ""; break;
    case "admin": flags.push("--admin"); input = JSON.stringify({ email: press.email, password: press.password }); break;
    case "yes": {
      if (kept.confirm === undefined || !CONFIRM_CODE.test(kept.confirm)) throw new ParseError("confirm the publish summary before putting the site online");
      flags.push("--confirm", kept.confirm);
      break;
    }
    default: break;
  }
  return { argv: [...VBS_DEPLOY, ...flags], nextKept, ...(input === undefined ? {} : { input }) };
}

/** Manages one-at-a-time publish sessions for VB Scoot projects. */
export class Publisher {
  readonly #runner: PublishRunner;
  readonly #sessions = new Map<string, Session>();

  constructor(runner: PublishRunner = defaultRunner) {
    this.#runner = runner;
  }

  view(project: string, projectPath: string): PublishView {
    const s = this.#sessions.get(project);
    return { project, state: s?.state ?? null, busy: s?.run !== null && s?.run !== undefined, online: onlineOf(projectPath) };
  }

  press(project: string, projectPath: string, data: unknown, env: exec.Env): PublishView {
    if (!isFile(join(projectPath, "vbs.json"))) throw new ConfigError(`${project} is not a VB Scoot project`);
    const p = pressOf(data);
    let session = this.#sessions.get(project);
    if (session === undefined) {
      session = { state: null, kept: {}, run: null, done: null };
      this.#sessions.set(project, session);
    }
    if (p.kind === "stop") {
      if (session.run !== null) session.run.abort();
      return this.view(project, projectPath);
    }
    if (session.run !== null) throw new ConfigError("This site is already being published. Wait until that step finishes.");

    // Friendly inline feedback if the user typed an invalid site address name, without spawning a process.
    if (p.kind === "name" && !SITE_NAME.test(p.name)) {
      const prev: Json = session.state?.step === "name" ? session.state : {};
      session.state = {
        step: "name",
        name: p.name,
        before: typeof prev["before"] === "string" ? prev["before"] : "https://",
        after: typeof prev["after"] === "string" ? prev["after"] : ".pages.dev",
        wrong: "Use lowercase letters, digits and dashes (2 to 50 characters, starting and ending with a letter or digit).",
        taken: false,
      };
      return this.view(project, projectPath);
    }

    const { argv, nextKept, input } = deployArgv(p, session.kept);
    const controller = new AbortController();
    // Password and one-time confirm code are never kept in session state.
    session.kept = nextKept;
    session.run = controller;
    session.state = { step: "looking", says: "One moment." };

    const active = session;
    const childEnv = publishEnv(env);
    active.done = this.#execute(active, projectPath, argv, childEnv, controller, input);
    return this.view(project, projectPath);
  }

  async stopAll(): Promise<void> {
    const waiting: Promise<void>[] = [];
    for (const s of this.#sessions.values()) {
      s.run?.abort();
      if (s.done !== null) waiting.push(s.done);
    }
    await Promise.allSettled(waiting);
  }

  async #execute(session: Session, cwd: string, argv: readonly string[], env: exec.Env, controller: AbortController, input?: string): Promise<void> {
    let buffer = "";
    let sawEvent = false;
    let last: PublishEvent | null = null;
    const ingest = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return; }
      const event = sanitizeEvent(parsed, session);
      if (event === null) return;
      sawEvent = true;
      if (LAST_STEPS.has(event.step)) last = event;
      else session.state = event;
    };

    try {
      const result = await this.#runner(argv, {
        cwd,
        env,
        timeoutSec: TIMEOUT_SEC,
        signal: controller.signal,
        ...(input === undefined ? {} : { input }),
        onOutput: (chunk) => {
          buffer += chunk;
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            ingest(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        },
      });
      if (buffer.trim() !== "") ingest(buffer);
      if (last !== null) {
        session.state = last;
      } else if (controller.signal.aborted) {
        session.state = { step: "problem", code: "stopped", says: "Stopped. You can go on at any time.", button: { text: "Go on", do: "again" }, detail: "" };
      } else if (!sawEvent) {
        session.state = fallbackProblem(result);
      } else {
        session.state = { step: "problem", code: "unknown", says: "Publishing stopped before finishing. Try again.", button: { text: "Try again", do: "again" }, detail: scrubDetail(`${result.stdout}\n${result.stderr}`) };
      }
    } catch (error) {
      if (controller.signal.aborted) {
        session.state = { step: "problem", code: "stopped", says: "Stopped. You can go on at any time.", button: { text: "Go on", do: "again" }, detail: "" };
      } else if (error instanceof CommandNotFoundError || error instanceof UnsafeArgumentError) {
        session.state = { step: "problem", code: "npx", says: "Node.js / npx could not be started on this computer.", button: { text: "Try again", do: "again" }, detail: scrubDetail(error.message) };
      } else {
        session.state = { step: "problem", code: "unknown", says: "Something went wrong while starting the publish step.", button: { text: "Try again", do: "again" }, detail: scrubDetail(messageOf(error)) };
      }
    } finally {
      if (session.run === controller) {
        session.run = null;
        session.done = null;
      }
    }
  }
}

function sanitizeEvent(raw: unknown, session: Session): PublishEvent | null {
  if (!isObject(raw) || typeof raw["step"] !== "string") return null;
  const copy: PublishEvent = { ...raw, step: raw["step"] };
  if (copy.step === "yes" && typeof copy["confirm"] === "string" && CONFIRM_CODE.test(copy["confirm"])) {
    session.kept = { ...session.kept, confirm: copy["confirm"] };
  }
  delete copy["confirm"];
  if (typeof copy["detail"] === "string") copy["detail"] = scrubDetail(copy["detail"]);
  for (const key of ["link", "address", "panel"] as const) {
    if (copy[key] !== undefined && copy[key] !== null && (typeof copy[key] !== "string" || !isHttpUrl(copy[key]))) copy[key] = null;
  }
  if (isObject(copy["button"]) && copy["button"]["href"] !== undefined) {
    const href = copy["button"]["href"];
    if (typeof href !== "string" || !isHttpUrl(href)) copy["button"] = { ...copy["button"], href: undefined };
  }
  return copy;
}

function fallbackProblem(result: exec.ExecResult): PublishEvent {
  const combined = `${result.stdout}\n${result.stderr}`;
  const detail = scrubDetail(combined);
  if (result.timedOut) {
    return { step: "problem", code: "slow", says: "This took too long, so it was stopped. Nothing is broken.", button: { text: "Try again", do: "again" }, detail };
  }
  if (/unknown (?:option|flag)|could not determine executable|not found/i.test(combined)) {
    return {
      step: "problem",
      code: "old-scoot",
      says: "This project's version of VB Scoot does not support one-click publishing yet. Update vb-scoot, or publish from a terminal with `vbs deploy`.",
      button: { text: "Try again", do: "again" },
      detail,
    };
  }
  return { step: "problem", code: "unknown", says: "Publishing did not finish. Open Details below or try again.", button: { text: "Try again", do: "again" }, detail };
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function scrubDetail(text: string): string {
  return text
    .replace(ANSI, "")
    .replaceAll("\r", "")
    .replace(/\b(bearer\s+)[^\s"',]{8,}/gi, "$1[hidden]")
    .replace(/(token|password|secret|api[_ -]?key|authorization)(["']?\s*[:=]\s*["']?)[^\s"',]{8,}/gi, "$1$2[hidden]")
    .replace(/([?&](?:code|state|code_challenge|token|key)=)[^&\s]+/gi, "$1[hidden]")
    .replace(/\b(?=[\w-]*\d)[\w-]{32,}={0,2}/g, "[hidden]")
    .trim()
    .slice(-3000);
}
