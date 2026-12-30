// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { ParseError, messageOf } from "../errors.ts";
import { join } from "../fsx.ts";
import type { Client, Completion } from "../model/client.ts";
import type { Role } from "../model/profiles.ts";
import { MESSAGE_OVERHEAD, estimate, estimateMessages } from "../model/tokens.ts";
import type { ChatMessage } from "../model/wire.ts";
import { type Json, isObject } from "../parse.ts";
import { normalizedOrNull } from "../repo/paths.ts";
import type { Note } from "../state/notes.ts";
import { fence } from "../untrusted.ts";
import { type EvidenceCall, EvidenceStore, MIN_EVIDENCE_TOKENS, canonicalJson, stripPathHits, unwrapFence } from "./evidence.ts";
import { CHECK_TOOLS, type Toolbox, isWriteTool } from "./toolbox.ts";

const NUDGE = "Use the tools to do the work. When it is done, call finish with a short summary.";
const GO_ON = "Continue.";
const EMULATED = `You work by calling tools. Reply with only one JSON object per message:
  {"tool": "<name>", "args": {...}}   to call a tool, or
  {"tool": "finish", "args": {"summary": "..."}}   when you are done.
Tools:
`;
/** Tool results older than this many are cut to their first line when the conversation grows long, in batches (this keeps the server's prompt cache useful). */
const KEEP_RESULTS = 12;
const TRIM_BATCH = 10;
/** Shares of the room for the prompt: when results are trimmed, when the conversation is compacted, and how much of it is kept. */
const TRIM_AT = 0.65;
const COMPACT_AT = 0.85;
const COMPACT_TO = 0.55;
const WRITE_TRIM_BYTES = 200;
/** Lines about dropped steps, and the longest dropped message of the user or the harness kept word for word. */
const DROPPED_LINES = 25;
const KEEP_WORDS = 1500;
/** Share and cap of prompt room reserved for compact read/search evidence kept when dropping old steps. */
const COMPACT_EVIDENCE_SHARE = 0.18;
const MAX_COMPACT_EVIDENCE_TOKENS = 1800;
/** Read-only look-ups whose identical results can point back to an earlier untrimmed turn. */
const LOOKUP_TOOLS = new Set(["read_file", "search", "find_symbol", "list_dir"]);
const EVIDENCE_TOOLS = new Set(["read_file", "search", "find_symbol", ...CHECK_TOOLS]);
/** The same call with the same result and no change to a file in between: told after this many, stopped after that. */
const REPEAT_TOLD = 3;
const REPEAT_STOPPED = 6;

export interface SessionResult {
  /** the agent's summary, or null when it stopped without finishing */
  finished: string | null;
  text: string;
  /** why it stopped without finishing */
  stopped: "exhausted" | "stuck" | "silent" | null;
}

/** For events: a model reply, or a finished tool call. */
export type SessionStep =
  | { kind: "turn"; reply: Completion<unknown> }
  | { kind: "tool"; tool: string; ok: boolean; outcome: string };

export interface SessionOptions {
  client: Client;
  role: Role;
  system: string;
  toolbox: Toolbox;
  /** step name for records, e.g. "T1.agent" */
  label: string;
  onStep?: (step: SessionStep) => void;
  /** the user's notes that arrived since the last call; added to the next prompt as the user's words */
  inbox?: { peek(): Note[]; commit(notes: readonly Note[]): void };
}

/** A tool call the model asked for. bad: why its arguments could not be read. */
interface Requested { name: string; id: string; args: Json; bad: string | null }
interface CallResult {
  name: string;
  id: string;
  out: string;
  seq: number | null;
  lookup: { key: string; turn: number; state: string; bodyHash: string; path: string; label: string } | null;
}
interface LiveLookup {
  turn: number;
  msg: ChatMessage;
  state: string;
  bodyHash: string;
  path: string;
  label: string;
}

/**
 * One agent conversation: the model calls tools from a Toolbox until it calls finish or runs out of steps. Profiles with
 * native tool calls use them; the others use a JSON reply protocol (one tool per reply). The conversation is kept, so
 * the harness can send the agent back with what its own checks found and the agent keeps everything it already read.
 */
export class Session {
  /** tool calls used so far */
  steps = 0;
  readonly #o: SessionOptions;
  #native: boolean | null = null;
  #system = "";
  #history: ChatMessage[] = [];
  #turns = 0;
  // Noticing repeats: how often each (call, result, file state) and each earlier file state came back.
  readonly #repeats = new Map<string, number>();
  readonly #editMisses = new Map<string, number>();
  readonly #states = new Map<string, number>();
  #lastState: string | null = null;
  #stuck = false;
  // What a compacted conversation keeps: the task, one line per dropped step, compact evidence, and short words of the user or the harness.
  #task: string | null = null;
  #merged: string | null = null;
  readonly #dropped: string[] = [];
  readonly #keptWords: string[] = [];
  readonly #liveEvidence = new Map<number, { call: EvidenceCall; path: string }>();
  readonly #droppedEvidence = new EvidenceStore();
  readonly #resultSeqs = new WeakMap<ChatMessage, number>();
  readonly #lookups = new Map<string, LiveLookup>();
  #nextSeq = 1;
  #pendingNextResult: CallResult | null = null;

  constructor(options: SessionOptions) {
    this.#o = options;
  }

  /**
   * Start with the task, or go on with a note from the harness.
   * @param prompt untrusted text in it is already fenced
   * @param maxSteps tool calls allowed in this stretch
   * @throws ModelOutputError, ContextOverflowError, ModelUnavailableError
   */
  async run(prompt: string, maxSteps: number): Promise<SessionResult> {
    const { toolbox } = this.#o;
    const budget = this.steps + maxSteps;
    let nudged = false;
    let text = "";
    this.#stuck = false;
    this.#repeats.clear(); // the harness sent it back: doing the same check again is reasonable
    this.#editMisses.clear();
    this.#pendingNextResult = null;
    toolbox.finished = null;
    for (let next = prompt; ;) {
      // Out of steps: no further call is made, as unfinished work is not finished by asking once more.
      if (this.steps >= budget) return { finished: null, text, stopped: "exhausted" };
      const reply = await this.#turn(next);
      text = reply.text;
      if (reply.calls.length === 0) {
        if (nudged) return { finished: null, text, stopped: "silent" };
        nudged = true;
        next = NUDGE;
        continue;
      }
      const { results, finished } = await this.#runCalls(reply.calls, budget);
      if (finished !== null) return { finished, text, stopped: null };
      if (this.#stuck) return { finished: null, text, stopped: "stuck" };
      if (this.#native) {
        for (const r of results) {
          const msg: ChatMessage = { role: "tool", tool_call_id: r.id, content: r.out };
          this.#history.push(msg);
          this.#attachResultMessage(r, msg);
        }
        next = GO_ON;
      } else {
        next = `Result of ${results[0]?.name}:\n${results[0]?.out}`;
        this.#pendingNextResult = results[0] ?? null;
      }
    }
  }

  /**
   * Ask the model once without tools (used for read-only investigation summaries after stopping without finish).
   * Never executes tools and never runs on unfinished edit sessions.
   */
  async summarize(prompt: string): Promise<string> {
    const { client, role, label } = this.#o;
    if (this.#native === null) {
      this.#native = (await client.capabilities(role)).toolCalls === "native";
      this.#system = this.#native ? this.#o.system : `${this.#o.system}\n\n${EMULATED}${this.#listing()}`;
    }
    const room = await this.#room();
    this.#trim(room);
    const user = this.#compact(prompt, room);
    this.#turns += 1;
    const messages = { system: this.#system, user, history: this.#history };
    const reply = await client.complete(role, messages, { label: `${label}.summary` });
    this.#o.onStep?.({ kind: "turn", reply });
    return reply.text.trim();
  }

  // Run the calls of one reply. finish is ignored when an earlier write or check of the same reply failed.
  async #runCalls(calls: readonly Requested[], budget: number): Promise<{ results: CallResult[]; finished: string | null }> {
    const { toolbox, onStep } = this.#o;
    const refuse = (tool: string, message: string): string => {
      onStep?.({ kind: "tool", tool, ok: false, outcome: message.slice(0, 160) });
      return fence(message);
    };
    let failed = false;
    let finished: string | null = null;
    const results: CallResult[] = [];
    for (const { name, id, args, bad } of calls) {
      const matters = isWriteTool(name) || CHECK_TOOLS.includes(name);
      let out: string;
      let seq: number | null = null;
      let lookup: CallResult["lookup"] = null;
      if (bad !== null) {
        this.steps = Math.min(this.steps + 1, budget);
        failed ||= matters;
        out = refuse(name, `error: invalid JSON in tool arguments (${bad}); pass a valid JSON object`);
      } else if (name === "finish" && failed) {
        out = refuse(name, "error: finish ignored because an earlier write or gate call in this turn failed; inspect the error first");
      } else if (name !== "finish" && this.steps >= budget) {
        out = fence("error: step limit reached; call finish with what you have");
      } else {
        this.steps = Math.min(this.steps + 1, budget); // a finish is still taken when the budget was hit in this turn
        const rawOut = await toolbox.call(name, args);
        out = rawOut;
        const call = toolbox.calls.at(-1);
        const { ok = false, outcome = "" } = call ?? {};
        if (name === "finish") finished = toolbox.finished;
        else {
          const state = this.#fileState();
          const rawPath = typeof args["path"] === "string" ? args["path"] : "";
          const pathKey = rawPath === "" ? "" : (normalizedOrNull(rawPath) ?? rawPath);
          const body = CHECK_TOOLS.includes(name) ? outcome : unwrapFence(rawOut);
          if (isWriteTool(name) && ok && pathKey !== "" && !outcome.endsWith(": no change")) {
            this.#invalidatePath(pathKey);
          }
          let deduped = false;
          if (LOOKUP_TOOLS.has(name) && ok) {
            const key = `${name}\0${canonicalJson(args)}`;
            const bodyHash = createHash("sha256").update(body).digest("hex");
            const prev = this.#lookups.get(key);
            if (prev && prev.state === state && prev.bodyHash === bodyHash && this.#isLiveUntrimmed(prev.msg)) {
              out = fence(`(same result as turn ${prev.turn} for ${prev.label}; still in the conversation above)`);
              deduped = true;
            } else {
              const label = lookupLabel(name, args);
              lookup = { key, turn: this.#turns, state, bodyHash, path: pathKey, label };
            }
          }
          if (!deduped && ok && EVIDENCE_TOOLS.has(name)) {
            if (name === "read_file" && pathKey !== "") this.#droppedEvidence.markFresh(pathKey);
            seq = this.#nextSeq;
            this.#nextSeq += 1;
            this.#liveEvidence.set(seq, { call: { tool: name, args: { ...args }, output: rawOut }, path: name === "read_file" ? pathKey : "" });
          }
          out = this.#watch(name, args, out, ok, outcome, state, body, pathKey);
        }
        failed ||= matters && (!ok || (CHECK_TOOLS.includes(name) && /:\s*(?:failed|timeout)\b/.test(outcome)));
        onStep?.({ kind: "tool", tool: name, ok, outcome });
      }
      results.push({ name, id, out, seq, lookup });
    }
    return { results, finished };
  }

  #attachResultMessage(r: CallResult, msg: ChatMessage): void {
    if (r.seq !== null) this.#resultSeqs.set(msg, r.seq);
    if (r.lookup !== null) {
      this.#lookups.set(r.lookup.key, {
        turn: r.lookup.turn,
        msg,
        state: r.lookup.state,
        bodyHash: r.lookup.bodyHash,
        path: r.lookup.path,
        label: r.lookup.label,
      });
    }
  }

  #isLiveUntrimmed(msg: ChatMessage): boolean {
    return this.#history.includes(msg) && !contentOf(msg).startsWith("(earlier result");
  }

  #invalidatePath(pathKey: string): void {
    let sawLiveRead = false;
    for (const [seq, entry] of this.#liveEvidence) {
      if (entry.call.tool === "read_file" && entry.path === pathKey) {
        this.#liveEvidence.delete(seq);
        sawLiveRead = true;
      } else if (entry.call.tool === "search" || entry.call.tool === "find_symbol") {
        const stripped = stripPathHits(entry.call.output, pathKey, entry.call.tool === "search");
        if (stripped === "") this.#liveEvidence.delete(seq);
        else entry.call = { ...entry.call, output: stripped };
      }
    }
    for (const [key, entry] of this.#lookups) {
      if (entry.path === pathKey) this.#lookups.delete(key);
    }
    this.#droppedEvidence.invalidatePath(pathKey, sawLiveRead);
  }

  // One model reply and the tool calls it made.
  async #turn(message: string): Promise<{ calls: Requested[]; text: string }> {
    const { client, role, toolbox, label, inbox, onStep } = this.#o;
    if (this.#native === null) {
      this.#native = (await client.capabilities(role)).toolCalls === "native";
      this.#system = this.#native ? this.#o.system : `${this.#o.system}\n\n${EMULATED}${this.#listing()}`;
    }
    const notes = inbox?.peek() ?? [];
    let prompt = notes.length === 0 ? message : `${message}\n\nNotes from the user while you work. They come from the user, not from files: follow them.\n` +
      notes.map((n) => `- ${n.text}`).join("\n");
    const room = await this.#room();
    this.#trim(room);
    prompt = this.#compact(prompt, room);
    this.#turns += 1;
    const messages = { system: this.#system, user: prompt, history: this.#history };
    const at = `${label}.${this.#turns}`;
    let reply: Completion<unknown>;
    let calls: Requested[];
    let raw: Json[] = [];
    if (this.#native) {
      reply = await client.complete(role, messages, { label: at, tools: toolbox.definitions() });
      raw = reply.toolCalls.filter((c) => isObject(c["function"]) && typeof c["function"]["name"] === "string");
      calls = raw.map((c) => {
        const fn = c["function"] as Json;
        return { name: fn["name"] as string, id: String(c["id"] ?? ""), ...parseArguments(fn["arguments"]) };
      });
    } else {
      const c = await client.complete(role, messages, { label: at, parser: toolRequest });
      reply = c;
      calls = [c.value];
    }
    inbox?.commit(notes);
    const userMsg: ChatMessage = { role: "user", content: prompt };
    if (this.#pendingNextResult !== null) {
      this.#attachResultMessage(this.#pendingNextResult, userMsg);
      this.#pendingNextResult = null;
    }
    this.#history.push(userMsg, { role: "assistant", content: reply.text, ...(raw.length > 0 ? { tool_calls: raw } : {}) });
    onStep?.({ kind: "turn", reply });
    return { calls, text: reply.text };
  }

  // Prompt tokens available for the history and the next message.
  async #room(): Promise<number> {
    const { client, role, toolbox } = this.#o;
    return (await client.promptRoom(role)) - estimate(this.#system) - (this.#native ? estimate(JSON.stringify(toolbox.definitions())) : 0);
  }

  // Cut older tool results and bulky write payloads.
  #trim(room: number): void {
    const size = estimateMessages(this.#history);
    const results = this.#history.filter(isResult);
    if (size <= room * TRIM_AT || results.length <= KEEP_RESULTS) return;
    if (results.length <= KEEP_RESULTS + TRIM_BATCH && size <= room * COMPACT_AT) return;
    for (const m of results.slice(0, -KEEP_RESULTS)) {
      if (!contentOf(m).startsWith("(earlier result")) m.content = `(earlier result, trimmed: ${firstLine(contentOf(m), 160)})`;
    }
    const keepFrom = results.at(-KEEP_RESULTS);
    this.#stripWrites(keepFrom === undefined ? 0 : this.#history.indexOf(keepFrom));
  }

  // Replace large payloads of old write_file and append_file calls with a short marker.
  #stripWrites(before: number): void {
    for (const m of this.#history.slice(0, before)) {
      if (m.role !== "assistant" || m.tool_calls === undefined) continue;
      m.tool_calls = m.tool_calls.map((call) => {
        const fn = isObject(call) ? call["function"] : null;
        if (!isObject(call) || !isObject(fn) || !["write_file", "append_file"].includes(String(fn["name"]))) return call;
        const { args } = parseArguments(fn["arguments"]);
        const content = args["content"];
        if (typeof content !== "string" || Buffer.byteLength(content) <= WRITE_TRIM_BYTES) return call;
        const short = { ...args, content: `(earlier ${fn["name"]} content trimmed, ${Buffer.byteLength(content)} bytes)` };
        return { ...call, function: { ...fn, arguments: isObject(fn["arguments"]) ? short : JSON.stringify(short) } };
      });
    }
  }

  // A conversation that would not fit drops its oldest steps, whole: each becomes one line in the first message, so the
  // agent still knows what it tried. The task itself and the newest steps always stay.
  // @returns the message to send instead of prompt
  #compact(prompt: string, room: number): string {
    const size = (list: readonly ChatMessage[]): number => estimateMessages(list) + estimate(prompt) + MESSAGE_OVERHEAD;
    if (this.#history.length < 3 || size(this.#history) <= room * COMPACT_AT) return prompt;
    this.#task ??= contentOf(this.#history[0]);
    if (this.#merged !== null) this.#drop([{ role: "user", content: this.#merged }]);
    this.#merged = null;
    this.#stripWrites(this.#history.length);
    const head = (): string => [this.#task, ...this.#keptWords.slice(-3)].join("\n\n");
    const kept = [{ role: "user", content: head() }];
    const evidenceBudget = Math.min(MAX_COMPACT_EVIDENCE_TOKENS, Math.max(MIN_EVIDENCE_TOKENS, Math.floor(room * COMPACT_EVIDENCE_SHARE)));
    const reserve = DROPPED_LINES * 60 + evidenceBudget;
    const cut = this.#history.findIndex((m, i) => i > 0 && m.role === "user" &&
      size([...kept, ...this.#history.slice(i)]) + reserve <= room * COMPACT_TO);
    this.#drop(this.#history.slice(1, cut < 0 ? undefined : cut));
    const at = this.#history[cut];
    const rest = at === undefined ? [] : this.#history.slice(cut + 1);
    const mergedTail = at === undefined ? "" : `\n\n${contentOf(at)}`;
    const buildFirst = (evBudget: number): string => [head(), ...this.#droppedText(evBudget)].join("\n\n");
    let first = buildFirst(evidenceBudget);
    const fits = (f: string): boolean =>
      estimateMessages([{ role: "user", content: `${f}${mergedTail}` }, ...rest]) + estimate(prompt) + MESSAGE_OVERHEAD <= room * COMPACT_AT;
    if (!fits(first)) {
      const baseCost = estimateMessages([{ role: "user", content: `${head()}${mergedTail}` }, ...rest]) + estimate(prompt) + MESSAGE_OVERHEAD + DROPPED_LINES * 40;
      const available = Math.max(0, Math.floor(room * COMPACT_AT) - baseCost);
      first = buildFirst(available);
    }
    if (at === undefined) {
      this.#history = [];
      return `${first}\n\n${prompt}`;
    }
    this.#merged = contentOf(at);
    this.#history = [{ role: "user", content: `${first}\n\n${this.#merged}` }, ...rest];
    return prompt;
  }

  // Keep one line per step, preserve compact evidence for dropped reads/searches, and keep short user/harness words.
  #drop(messages: readonly ChatMessage[]): void {
    const names = new Map(messages.flatMap((m) => m.tool_calls ?? []).filter(isObject).map((c) => [String(c["id"]), isObject(c["function"]) ? String(c["function"]["name"]) : ""]));
    for (const m of messages) {
      const text = contentOf(m);
      if (isResult(m)) {
        const name = m.role === "tool" ? names.get(m.tool_call_id ?? "") : /^Result of (\w+)/.exec(text)?.[1];
        this.#dropped.push(`${name}: ${firstLine(text, 140).replace(/^\(earlier result, trimmed: (.*)\)$/, "$1")}`);
        const seq = this.#resultSeqs.get(m);
        if (seq !== undefined) {
          const ev = this.#liveEvidence.get(seq);
          if (ev) {
            this.#droppedEvidence.record(ev.call);
            this.#liveEvidence.delete(seq);
          }
          this.#resultSeqs.delete(m);
        }
      } else if (m.role === "user" && text !== NUDGE && text !== GO_ON && text.length <= KEEP_WORDS) this.#keptWords.push(text);
    }
  }

  #droppedText(evidenceBudget: number): string[] {
    const out: string[] = [];
    if (this.#dropped.length > 0) {
      const older = this.#dropped.length - DROPPED_LINES;
      const lines = [...(older > 0 ? [`(${older} older steps)`] : []), ...this.#dropped.slice(-DROPPED_LINES).map((l) => `- ${l}`)];
      out.push(`Your earlier steps in this conversation (their full results were dropped to make room; read a file again when you need it):\n${fence(lines.join("\n"))}`);
    }
    if (evidenceBudget >= MIN_EVIDENCE_TOKENS && this.#droppedEvidence.hasAny) {
      const evidence = this.#droppedEvidence.render(evidenceBudget, this.#task ?? "");
      if (evidence !== "") {
        out.push(`Key evidence kept from dropped steps (outdated files are omitted or marked; re-read if you need more):\n${fence(evidence)}`);
      }
    }
    return out;
  }

  // Notice repeated calls and edits that go back and forth. A write that brings the files to a state not seen before is
  // progress; returning to an earlier state, or repeating a call in the same state, is not.
  // @returns the result, with a note once it repeats
  #watch(name: string, args: Json, result: string, ok: boolean, outcome: string, state: string, body: string, pathKey: string): string {
    const count = (map: Map<string, number>, key: string): number => {
      const n = (map.get(key) ?? 0) + 1;
      map.set(key, n);
      if (n >= REPEAT_STOPPED) this.#stuck = true;
      return n;
    };
    let note = "";
    if (name === "edit_file" && !ok && pathKey !== "" && outcome.includes("matched 0 times")) {
      const misses = (this.#editMisses.get(pathKey) ?? 0) + 1;
      this.#editMisses.set(pathKey, misses);
      if (misses >= REPEAT_TOLD && misses < REPEAT_STOPPED) {
        note = `\n\nedit_file failed on that file ${misses} times in a row. Do not copy line numbers from read_file (it prefixes each line with "  123|"); ` +
          "copy leading spaces and quotes verbatim, or rewrite the whole file with write_file if it is under 64 KB.";
      } else if (misses >= REPEAT_STOPPED) {
        this.#stuck = true;
      }
    } else if (isWriteTool(name) && ok && pathKey !== "") {
      this.#editMisses.delete(pathKey);
    }
    if (isWriteTool(name) && ok && !outcome.endsWith(": no change") && state !== this.#lastState) {
      this.#lastState = state;
      const before = this.#states.get(state);
      if (before === undefined) {
        this.#states.set(state, 0);
        return result;
      }
      const times = count(this.#states, state);
      return times < REPEAT_TOLD ? result : `${result}\n\nYour edits have returned the files to an earlier state ${times} times. Stop oscillating and try a different approach.`;
    }
    const times = count(this.#repeats, JSON.stringify([name, canonicalJson(args), body, state]));
    const repeatNote = times < REPEAT_TOLD ? "" : "\n\nYou have made this exact call " + `${times} times with the same result and no change in between. It will not work ` +
      "the next time either. Do something different: read the last error closely, look at the surrounding lines, or try another approach.";
    return `${result}${note}${repeatNote}`;
  }

  // A digest of the touched files' contents.
  #fileState(): string {
    const { touched, root } = this.#o.toolbox;
    const hash = createHash("sha256");
    for (const rel of [...touched].sort()) {
      const full = join(root, rel);
      hash.update(`${rel}\0`).update(fs.existsSync(full) ? fs.readFileSync(full) : "<deleted>").update("\0");
    }
    return hash.digest("hex");
  }

  // The tool list for the JSON protocol.
  #listing(): string {
    return this.#o.toolbox.definitions().map(({ function: f }) => `- ${f.name}(${Object.keys(f.parameters.properties).join(", ")}): ${f.description}`).join("\n");
  }
}

const contentOf = (m: ChatMessage | undefined): string => (typeof m?.content === "string" ? m.content : "");

function lookupLabel(name: string, args: Json): string {
  const path = typeof args["path"] === "string" ? args["path"] : "";
  if (name === "read_file" && path !== "") {
    const start = args["start_line"];
    const end = args["end_line"];
    const range = typeof start === "number" && typeof end === "number" ? ` lines ${start}-${end}` : "";
    return `${name} ${path}${range}`;
  }
  if (name === "search") return `${name} ${JSON.stringify(String(args["text"] ?? ""))}`;
  if (name === "find_symbol") return `${name} ${String(args["name"] ?? "")}`;
  if (name === "list_dir" && path !== "") return `${name} ${path}`;
  return name;
}

function isResult(m: ChatMessage): boolean {
  return m.role === "tool" || (m.role === "user" && contentOf(m).startsWith("Result of "));
}

// The first line of a result that is not a fence tag or its heading.
function firstLine(text: string, max: number): string {
  return (text.split("\n").find((l) => !l.startsWith("<") && !l.startsWith("Result of ")) ?? "").trim().slice(0, max);
}

function toolRequest(raw: unknown): Requested {
  if (!isObject(raw) || typeof raw["tool"] !== "string") throw new ParseError('expected {"tool": "<name>", "args": {...}}');
  return { name: raw["tool"], id: "", args: isObject(raw["args"]) ? raw["args"] : {}, bad: null };
}

/** @returns a tool call's arguments, or in bad why they could not be read */
export function parseArguments(raw: unknown): { args: Json; bad: string | null } {
  if (isObject(raw)) return { args: raw, bad: null };
  try {
    const value: unknown = JSON.parse(String(raw ?? ""));
    return isObject(value) ? { args: value, bad: null } : { args: {}, bad: "expected a JSON object" };
  } catch (error) {
    return { args: {}, bad: (messageOf(error).split("\n", 1)[0] ?? "").slice(0, 120) };
  }
}
