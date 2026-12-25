// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "./errors.ts";
import { ENV_NAME, parseUrl } from "./model/profiles.ts";
import * as parse from "./parse.ts";

// The parts of config.json that Settings, Connections and Settings, Progress write.

/** When Chat shortens the older part of a conversation by itself. */
export interface ChatSettings {
  autoCompact: boolean;
  /** percent of the model's memory the chat may fill first */
  compactAt: number;
  /** guess what the user writes next, with a model on this computer only */
  suggest: boolean;
}

/** A tool server (Model Context Protocol) the user added. */
export interface McpServer {
  name: string;
  on: boolean;
  /** its address, or null when it is a program */
  url: string | null;
  /** a program an assistant starts itself; the harness never does */
  argv: readonly string[] | null;
  /** the env var that holds its key (I12) */
  keyEnv: string | null;
  /** "read": only tools the server marks as read-only; "all": every tool */
  tools: "read" | "all";
}

export interface RewardSettings {
  on: boolean;
  /** checked parts a day */
  goal: number;
  sound: boolean;
  /** weekdays that never end a streak, 0 is Sunday */
  rest: number[];
}
/** With more of them a streak would say nothing. */
export const MAX_REST_DAYS = 3;

export const SERVER_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** @throws ParseError */
export function parseChatSettings(raw: unknown): ChatSettings {
  const h = parse.object(raw, "chat");
  parse.knownKeys(h, ["autoCompact", "compactAt", "suggest"], "chat");
  const compactAt = parse.int(parse.field(h, "compactAt", 80), "chat.compactAt", 30);
  if (compactAt > 95) throw new ParseError("chat.compactAt: expected a percentage from 30 to 95");
  return { autoCompact: parse.bool(parse.field(h, "autoCompact", true), "chat.autoCompact"), compactAt, suggest: parse.bool(parse.field(h, "suggest", false), "chat.suggest") };
}

/** @throws ParseError */
export function parseMcpServer(name: string, raw: unknown): McpServer {
  const at = `mcp.${name}`;
  if (!SERVER_NAME.test(name)) parse.fail(at, "a name of lower-case letters, digits and -", name);
  const h = parse.object(raw, at);
  parse.knownKeys(h, ["on", "url", "argv", "keyEnv", "tools"], at);
  const url = h["url"] == null ? null : parseUrl(h["url"], `${at}.url`);
  const argv = h["argv"] == null ? null : parse.strings(h["argv"], `${at}.argv`);
  if ((url === null) === (argv === null) || argv?.length === 0 || url?.startsWith("tool:")) throw new ParseError(`${at}: give either a url or the program's argv`);
  const keyEnv = h["keyEnv"] == null ? null : parse.str(h["keyEnv"], `${at}.keyEnv`);
  if (keyEnv !== null && !ENV_NAME.test(keyEnv)) throw new ParseError(`${at}.keyEnv: expected the name of an environment variable, not the key itself`);
  const tools = parse.oneOf(parse.field(h, "tools", "read"), `${at}.tools`, ["read", "all"] as const);
  return { name, on: parse.bool(parse.field(h, "on", true), `${at}.on`), url, argv, keyEnv, tools };
}

/** @throws ParseError */
export function parseRewards(raw: unknown): RewardSettings {
  const h = parse.object(raw, "rewards");
  parse.knownKeys(h, ["on", "goal", "sound", "rest"], "rewards");
  const rest = parse.field(h, "rest", []);
  if (!Array.isArray(rest) || rest.length > MAX_REST_DAYS || new Set(rest).size !== rest.length || !rest.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
    throw new ParseError(`rewards.rest: expected up to ${MAX_REST_DAYS} different weekdays, 0 (Sunday) to 6 (Saturday)`);
  }
  return { on: parse.bool(parse.field(h, "on", true), "rewards.on"), goal: parse.int(parse.field(h, "goal", 3), "rewards.goal", 1), sound: parse.bool(parse.field(h, "sound", false), "rewards.sound"), rest };
}
