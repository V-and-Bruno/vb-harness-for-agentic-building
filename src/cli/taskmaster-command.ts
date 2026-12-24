// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { absolute, dirname } from "../fsx.ts";
import { type Ask, NotepadDesk } from "../taskmaster.ts";
import { type Io, UsageError, parseFlags } from "./io.ts";

/**
 * harness taskmaster: the user's page for other sessions. It prints the page, and leaves requests for the user to approve
 * in the app. There is no command that approves: whatever a program can type, an agent can type too.
 */
export function taskmasterCommand(args: readonly string[], io: Io): number {
  // A ticket starts with "- ", which would be read as an option: it is hidden behind a mark while the options are read.
  const p = parseFlags(args.map((a) => (/^-\s/.test(a) ? MARK + a : a)), { config: { type: "string" }, json: { type: "boolean" }, under: { type: "string" }, from: { type: "string" }, why: { type: "string" } });
  const desk = new NotepadDesk(dirname(absolute(p.value("config") ?? "config.json")));
  const [action = "read", ...rest] = p.rest.map((a) => a.replace(MARK, ""));
  const show = (data: unknown, text: string): number => {
    io.out(p.flag("json") ? JSON.stringify(data) : text);
    return 0;
  };
  const words = { read: 0, check: 1, add: 1, change: 2, remove: 1 }[action];
  if (words === undefined) throw new UsageError(`unknown action ${JSON.stringify(action)}: use read, add, change, remove or check`);
  if (rest.length !== words) throw new UsageError(`${action} takes ${words === 1 ? "one text" : words === 2 ? "the old text and the new text" : "nothing more"}: put each in quotes`);
  const [first = "", second = ""] = rest;
  if (action === "read") {
    const [text, waiting] = [desk.text(), desk.waiting().map(({ seen: _seen, effect: _effect, ...ask }) => ask)];
    return show({ text, waiting }, [text === "" ? "(the page is empty)" : text, ...(waiting.length === 0 ? [] : ["", "Waiting for the user's approval:", ...waiting.map((w) => `  ${w.id}  ${says(w)}`)])].join("\n"));
  }
  if (action === "check") {
    const state = desk.outcome(first);
    return show({ request: first, state }, state);
  }
  try {
    const id = desk.ask({ action, ...(action === "add" ? { text: first } : { old: first, text: second }), under: p.value("under") ?? "", from: p.value("from") ?? "", why: p.value("why") ?? "" });
    return show({ request: id, state: "waiting" }, `Request ${id} waits for the user's approval in VB Harness, under Taskmaster. Nothing has changed yet.`);
  } catch (error) {
    if (error instanceof ParseError) throw new UsageError(error.message);
    throw error;
  }
}

const MARK = "\u0001";
const says = (a: Ask): string => `${a.from}: ${a.action} ${JSON.stringify((a.action === "add" ? a.text : a.old).slice(0, 80))}`;
