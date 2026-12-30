// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import { type Config, profileFor } from "../config.ts";
import { ConfigError, GitError, ModelUnavailableError, ParseError, messageOf } from "../errors.ts";
import type { Env } from "../exec.ts";
import { basename } from "../fsx.ts";
import { Designs } from "../figma/designs.ts";
import { FigmaSource } from "../figma/source.ts";
import { FigmaTools } from "../figma/tools.ts";
import { type HttpLike, isOk } from "../model/http.ts";
import { type Capabilities, authHeaders } from "../model/probe.ts";
import type { Profile } from "../model/profiles.ts";
import type { AssistantExtras } from "../model/gateway.ts";
import type { StreamRequest, StreamResult, StreamedCall } from "../model/stream.ts";
import { type TokenUse, sumUse, withTime } from "../model/usage.ts";
import { MESSAGE_OVERHEAD, estimate } from "../model/tokens.ts";
import type { ChatMessage, ThinkingControl } from "../model/wire.ts";
import { type Json, isObject } from "../parse.ts";
import type { AddonTools, ToolQuestion, ToolSet } from "../addons/tools.ts";
import { placeOf } from "../model/place.ts";
import { DOOR, openDoor } from "../addons/door.ts";
import { McpClient, mcpForAssistant, mcpName } from "../mcp.ts";
import { renderPrompt } from "../prompts.ts";
import { toolOf } from "../providers/assistants.ts";
import type { NotepadDesk } from "../taskmaster.ts";
import { type Skills, skillLines } from "../skills.ts";
import { count } from "../text.ts";
import { fence } from "../untrusted.ts";
import { type ChatTools, MAX_LOOKUPS } from "./chat-tools.ts";
import type { Chat, Chats, Message, ModelChoice, ReadStep } from "./chats.ts";
import type { DesignStore } from "./design-store.ts";
import type { EventSink } from "./http.ts";
import { RequestFilter, writtenAs } from "./requests.ts";
import type { Author } from "./documentation.ts";
import type { Carrier } from "./carrier.ts";
import { Draft, MOST } from "./changes.ts";
import { FileRequestFilter, FolderBench, type FileRequest, MAX_LOOKS, fileRequestAsWritten, notInSources, seesCode } from "./folder-bench.ts";
import { type FolderPlace, OpenFolders } from "./folders.ts";
import { type OwnCommand, SHELL, describeCommands, standsOut } from "./safe-commands.ts";
import { type Helper, MAX_ASKS, type PageAccess, Workbench, type WorkbenchOptions } from "./workbench.ts";

const SUMMARY_TOKENS = 600;
const SUMMARY_CHARS = SUMMARY_TOKENS * 20;
const LIST_TIMEOUT_SEC = 2;
const JOB_TTL_MS = 5 * 60 * 1000;
/** Room kept for one picture. Servers count pictures differently; this only decides how many old messages are kept. */
const IMAGE_TOKENS = 1500;
const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 900_000;
const IMAGE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
/** What a picture's first bytes must be. */
const MAGIC: Record<string, Buffer> = { png: Buffer.from("89504e470d0a1a0a", "hex"), jpeg: Buffer.from("ffd8ff", "hex"), webp: Buffer.from("RIFF") };
/** The part of the context a reminder's model may fill with the Taskmaster page. */
const PAGE_SHARE = 0.5;
/** The same for a trusted model that reads the page in an ordinary chat. */
const READ_SHARE = 0.25;
/** The part of the context kept free for what the tools return, and characters per token when counting it. */
const TOOL_SHARE = 0.35;
const CHARS_PER_TOKEN = 3;
export const UNSEEN = "[A picture was attached here, but this model cannot see pictures.]";
const RETRY_NOTICE = "The model ran out of room while thinking; asking again with thinking off.";

/** @param raw the pictures of a message, as the page sent them. @returns the same data URLs, checked. @throws ParseError */
export function checkImages(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_IMAGES || !raw.every((u) => typeof u === "string")) throw new ParseError(`up to ${MAX_IMAGES} pictures`);
  if (raw.reduce((n, u) => n + u.length, 0) > MAX_IMAGE_CHARS) throw new ParseError("the pictures are too large");
  for (const url of raw) {
    const [, type = "", data = ""] = IMAGE.exec(url) ?? [];
    const magic = MAGIC[type];
    if (magic === undefined || !Buffer.from(data.slice(0, 16), "base64").subarray(0, magic.length).equals(magic)) throw new ParseError("a picture must be a PNG, JPEG or WebP");
  }
  return raw;
}

/** An entry of the model picker; error when the server could not be asked. */
export interface ModelEntry extends ModelChoice { label: string; error?: string }

export interface ConversationOptions {
  config: Config;
  chats: Chats;
  probe: { call(profile: Profile): Promise<Capabilities> };
  stream: { call(request: StreamRequest & { assistant?: AssistantExtras }): Promise<StreamResult> };
  http: HttpLike;
  env: Env;
  /** opens a project the user picked, for reading */
  tools?: (project: string, room: number) => Promise<ChatTools>;
  /** whether an assistant can be given the address of tools */
  takesServers?: (tool: string) => boolean;
  /** makes a copy of a project's last commit, for an assistant to read */
  folder?: (project: string) => Promise<string>;
  skills?: Skills;
  /** the Taskmaster page, for reminders: to read, and to ask for changes */
  desk?: NotepadDesk;
  /** per-session saved designs and cross-session share permissions */
  designStore?: DesignStore;
  /** what Agent needs to look into folders, and throws unless this model may be used for it in this chat */
  agent?: { place: FolderPlace; carrier: Carrier; env: Env; guard: (chat: Chat, profile: Profile, model: string) => void; /** "ownCommands": its own commands run without a click, but only while the chat holds nothing but the user's words */ trusts: (profile: Profile) => boolean };
  /** the reading tools of the user's add-ons */
  addons?: AddonTools;
  /** the user trusts this very model with the Taskmaster page */
  trusts?: (profile: Profile, model: string) => boolean;
  /** carries out a request that a trusted model left on the desk */
  accept?: (id: string) => void;
  /** throws unless a reminder's chat may go to its model */
  guard?: (chat: Chat) => Promise<void>;
  /** monotonic milliseconds */
  clock?: () => number;
}

interface Job { chat: string; abort: AbortController; started: boolean; created: number }
type Turn = [message: Message, index: number];

/**
 * Chat mode (DESIGN.md 11.3): the conversation goes to the chosen model and streams back. It is fitted to the context: the
 * newest messages are kept, and the oldest become a summary.
 */
export class Conversation {
  readonly #o: ConversationOptions;
  readonly #clock: () => number;
  readonly #figma: FigmaSource;
  readonly #jobs = new Map<string, Job>();

  constructor(options: ConversationOptions) {
    this.#o = options;
    this.#clock = options.clock ?? (() => performance.now());
    this.#figma = new FigmaSource({ env: options.env, tokenEnv: options.config.figmaTokenEnv, http: options.http });
  }

  /** @returns every model of every configured profile */
  async models(): Promise<ModelEntry[]> {
    return (await Promise.all([...this.#o.config.profiles.values()].map((p) => this.#modelsOf(p)))).flat();
  }

  /** @returns each configured profile's default model without probing servers or CLIs (fast startup) */
  cachedModels(): ModelEntry[] {
    return [...this.#o.config.profiles.values()].map((p) => ({ profile: p.name, model: p.model, label: `${p.name} · ${p.model}` }));
  }

  /** @throws ModelUnavailableError unless the server has this very model: some servers would answer with another one */
  async mustList({ profile: name, model }: ModelChoice): Promise<void> {
    const profile = this.#o.config.profiles.get(name);
    if (profile === undefined) throw new ConfigError(`${name} is not set up any more`);
    const res = await this.#o.http.get(`${profile.baseUrl}/models`, { headers: authHeaders(profile, this.#o.env), timeoutSec: LIST_TIMEOUT_SEC });
    const data = isOk(res) && isObject(res.json) && Array.isArray(res.json["data"]) ? res.json["data"] : null;
    if (data === null) throw new ModelUnavailableError(`${model} could not be reached`);
    // An assistant takes model names that it does not list; it says itself when it does not know one.
    if (toolOf(profile.baseUrl) === null && !data.some((m) => isObject(m) && m["id"] === model)) throw new ModelUnavailableError(`${model} is not running`);
  }

  /** @returns whether a reply is being written in this chat */
  isBusy(chat: string): boolean { return [...this.#jobs.values()].some((j) => j.chat === chat && j.started); }

  /** What the chosen model can do: measured by the probe, never assumed (I1). */
  async abilities(choice: ModelChoice | null): Promise<{ images: boolean; tools: boolean; contextTokens: number | null }> {
    const caps = await this.#capabilities(choice);
    return { contextTokens: caps?.contextTokens ?? null, images: caps?.images === "native", tools: caps?.toolCalls === "native" || (caps !== null && toolOf(this.#choice(choice).profile.baseUrl) !== null) };
  }

  /** The chat's model as the author of a documentation: one answer at a time, with room for the project's files. */
  async author(chat: Pick<Chat, "model" | "reminder">, signal: AbortSignal): Promise<Author> {
    const { profile, model } = this.#choiceOf(chat);
    const caps = await this.#o.probe.call({ ...profile, model });
    const level = chat.model?.thinking ?? null;
    let off: ThinkingControl | null = level === "off" && caps.thinkingControl !== "none" ? caps.thinkingControl : null;
    const ask: Author["ask"] = async (messages, onText) => {
      let text = "";
      const { finish } = await this.#o.stream.call({ profile, model, messages, maxTokens: profile.maxOutputTokens, signal, thinkingOff: off,
        ...(level !== null && off === null ? { thinking: { level, control: caps.thinkingControl } } : {}),
        onPiece: (piece) => {
          if (piece.kind !== "text") return;
          text += piece.text;
          onText?.(piece.text);
        } });
      if (finish !== "length" || text.trim() !== "" || off !== null || caps.thinkingControl === "none") return text;
      off = caps.thinkingControl; // it thought until there was no room to write
      return ask(messages, onText);
    };
    return { model: `${profile.name} · ${model}`, room: Math.min(90_000, Math.max(3000, Math.floor((caps.contextTokens - 2 * profile.maxOutputTokens) * CHARS_PER_TOKEN * 0.6))), ask };
  }

  /** @returns the very model that answers in a chat now: one that is chosen by itself is asked for its name */
  async answersWith(chat: Chat): Promise<{ profile: Profile; model: string }> {
    const { profile, model } = this.#choiceOf(chat);
    return { profile, model: model === "auto" ? (await this.#o.probe.call({ ...profile, model })).modelId : model };
  }

  /** @returns estimated tokens the open chat uses, and the model's whole context (null when it cannot be asked) */
  async usage(chat: Chat | null, choice: ModelChoice | null): Promise<{ used: number; total: number | null }> {
    const caps = await this.#capabilities(choice);
    if (chat === null) return { used: 0, total: caps?.contextTokens ?? null };
    const summary = chat.summary === null ? 0 : estimate(chat.summary.text) + MESSAGE_OVERHEAD;
    return { used: turnsOf(chat).reduce((n, [m]) => n + costOf(m), summary), total: caps?.contextTokens ?? null };
  }

  /** Summarize every message so far, on demand. @throws ParseError when there is nothing new, ModelUnavailableError */
  async compact(chatId: string): Promise<Chat> {
    const chat = this.#o.chats.get(chatId);
    const turns = turnsOf(chat);
    if (turns.length === 0) throw new ParseError("nothing new to compact yet");
    if (chat.reminder !== undefined) await this.#o.guard?.(chat);
    const text = await this.#summarize(chat, turns);
    if (text === "") throw new ModelUnavailableError("the model returned an empty summary");
    return this.#o.chats.update(chatId, (now) => {
      if (!saveSummary(now, chat, turns, text)) throw new ParseError("the chat changed while compacting; try again");
      now.messages.push({ role: "note", content: "Compacted earlier messages into a summary to free context." });
    });
  }

  /** @returns the design a message links to, read once and saved with it; or why it could not be read */
  async design(text: string): Promise<Pick<Message, "design" | "designError">> {
    try {
      const design = await new Designs(this.#figma).outline(text);
      return design === null ? {} : { design };
    } catch (error) {
      if (error instanceof ConfigError) return { designError: error.message };
      throw error;
    }
  }

  /** Register a reply; it starts when the browser opens the stream. @returns the stream id */
  prepare(chat: string): string {
    const now = this.#clock();
    for (const [id, job] of this.#jobs) if (!job.started && now - job.created > JOB_TTL_MS) this.#jobs.delete(id);
    const id = randomBytes(8).toString("hex");
    this.#jobs.set(id, { chat, abort: new AbortController(), started: false, created: now });
    return id;
  }

  #stopJob(id: string, job: Job): void {
    job.abort.abort();
    if (!job.started) this.#jobs.delete(id);
  }

  /** @returns whether there was such a stream */
  stop(id: string): boolean {
    const job = this.#jobs.get(id);
    if (job === undefined) return false;
    this.#stopJob(id, job);
    return true;
  }

  /** Stop any active streams for one chat (used when the user steers with a new message). */
  stopChat(chatId: string): boolean {
    let any = false;
    for (const [id, job] of this.#jobs) {
      if (job.chat !== chatId) continue;
      this.#stopJob(id, job);
      any = true;
    }
    return any;
  }

  /** Write the next message of a reminder's chat with no page watching. @returns why it did not work, or null */
  async write(chat: string, signal: AbortSignal): Promise<string | null> {
    const id = randomBytes(8).toString("hex");
    this.#jobs.set(id, { chat, abort: new AbortController(), started: true, created: this.#clock() });
    let why: string | null = null;
    try {
      await this.#reply(this.#o.chats.get(chat), signal, { closed: false, event: (name, data) => { if (name === "error" && isObject(data)) why = String(data["error"]); } });
    } finally {
      this.#jobs.delete(id);
    }
    return why;
  }

  /**
   * Generate the reply into the stream, then save it to the chat.
   * @param remote it was asked from a paired phone: the Taskmaster page stays on this computer
   */
  async run(id: string, events: EventSink, remote = false): Promise<void> {
    const job = this.#jobs.get(id);
    if (job === undefined || job.started) return events.event("error", { error: "no such stream" });
    job.started = true;
    // The browser went away: stop generating.
    const watch = setInterval(() => events.closed && job.abort.abort(), 200);
    try {
      await this.#reply(this.#o.chats.get(job.chat), job.abort.signal, events, remote);
    } catch (error) {
      if (!(error instanceof ModelUnavailableError || error instanceof ConfigError)) throw error;
      events.event("error", { error: error.message, profile: this.#choice(this.#o.chats.get(job.chat).model).profile.name });
    } finally {
      clearInterval(watch);
      this.#jobs.delete(id);
    }
  }

  async #reply(chat: Chat, signal: AbortSignal, events: EventSink, remote = false): Promise<void> {
    if (chat.reminder !== undefined) await this.#o.guard?.(chat);
    const { profile, model } = this.#choiceOf(chat);
    const caps = await this.#o.probe.call({ ...profile, model });
    if (signal.aborted) return events.event("done", { finish: "stopped" });
    const last = chat.messages.findLast((m) => m.role === "user");
    if (last?.designError !== undefined) events.event("notice", { text: last.designError });
    const reminder = chat.reminder !== undefined;
    if (last?.mode === "agent" && !reminder) return this.#agentReply(chat, profile, model, caps, signal, events, remote);
    const reading = reminder ? null : await this.#reading(last?.reads, caps);
    const assistant = toolOf(profile.baseUrl) === null || reminder ? null : await this.#assistantExtras(last?.reads, events);
    const takesDoor = assistant !== null && this.#o.takesServers?.(toolOf(profile.baseUrl) ?? "") === true;
    const trusted = !remote && this.#o.desk !== undefined && this.#o.trusts?.(profile, model === "auto" ? caps.modelId : model) === true;
    const bench = reminder ? this.#reminderBench(chat, trusted, events) : await this.#workbench(chat.id, profile, caps, reading, assistant, this.#designsOf(chat, caps), trusted ? this.#pageOf(nameOf(model, caps), caps) : undefined, events, remote || !(caps.toolCalls === "native" || takesDoor) ? undefined : this.#addonTools(profile, model === "auto" ? caps.modelId : model, false, signal, events));
    if (signal.aborted) return events.event("done", { finish: "stopped" });
    const tools = caps.toolCalls === "native" && bench.definitions.length > 0 ? bench : null;
    const inText = caps.toolCalls !== "native" && bench.definitions.length > 0;
    const messages = await this.#fit(chat, profile, caps, reminder ? this.#reminderPrompt(chat, profile, caps, tools !== null, trusted, events) :
      { reads: reading === null ? null : (last?.reads ?? null), tools: tools !== null && bench.definitions.some((d) => d.function.name === "figma_read"), more: [...(trusted ? [renderPrompt("chat_taskmaster", { tools: tools !== null, list: listIn(this.#o.desk?.text() ?? "", chat.tasks) })] : []), ...this.#instructions(profile, tools !== null, assistant?.readFrom ? (last?.reads ?? null) : null)], tail: this.#namedSkill(last) }, events);
    const uses: TokenUse[] = [];
    const thinkingTime = new ThinkingTimer(this.#clock);
    let [text, thinking] = ["", ""];
    let filter: RequestFilter | null = null;
    const show = (words: string): void => {
      if (words === "") return;
      text += words;
      events.event("text", { text: words });
    };
    const chosenThinking = chat.model?.thinking ?? null;
    const ask = async (off: ThinkingControl | null): Promise<StreamResult> => {
      filter = inText ? new RequestFilter({ page: reminder ? "only" : trusted ? "too" : null }) : null;
      const offered = takesDoor ? bench.addonTools : [];
      const door = offered.length === 0 ? null : await openDoor(offered, async (name, args) => await bench.addon(name, isObject(args) ? args : null) ?? { ok: false, text: "error: there is no such tool" });
      const extras = assistant === null || door === null ? assistant : { ...assistant, mcp: { servers: { ...assistant.mcp?.servers, [DOOR]: door.server }, tools: [...(assistant.mcp?.tools ?? []), ...door.tools], env: assistant.mcp?.env ?? [] } };
      const answer = await this.#o.stream.call({
        profile, model, messages, maxTokens: profile.maxOutputTokens, signal, thinkingOff: off,
        ...(chosenThinking !== null && off === null ? { thinking: { level: chosenThinking, control: caps.thinkingControl } } : {}),
        tools: tools?.definitions ?? null, toolChoice: tools !== null && !tools.more ? "none" : null,
        countTokens: caps.streamUsage === "native", ...(extras === null ? {} : { assistant: extras }),
        onPiece: (piece) => {
          thinkingTime.piece(piece.kind);
          if (piece.kind === "text") return show(filter === null ? piece.text : filter.feed(piece.text));
          thinking += piece.text;
          events.event("thinking", { text: piece.text });
        },
      }).finally(() => door?.close());
      if (answer.usage) uses.push(withTime(answer.usage, caps.promptTps));
      if (filter !== null) show((filter as RequestFilter).flush(answer.finish === "length"));
      return answer;
    };
    const startOff = chosenThinking === "off" || (chosenThinking === null && (profile.thinking.effort === "none" || profile.thinking.budgetTokens === 0));
    let off: ThinkingControl | null = startOff && caps.thinkingControl !== "none" ? caps.thinkingControl : null;
    let finish: string;
    let kept = "";
    for (let round = 0; ; round += 1) {
      const before = text.length;
      let answer = await ask(off);
      const spent = (): boolean => answer.finish === "length" && text.slice(before).trim() === "" && answer.calls.length === 0;
      if (spent() && off === null && caps.thinkingControl !== "none") {
        // Like the model client: a reply that spent its whole allowance thinking is asked again once, thinking off.
        off = caps.thinkingControl;
        events.event("notice", { text: RETRY_NOTICE });
        answer = await ask(off);
      }
      ({ finish } = answer);
      if (finish === "stopped") break;
      const wanted = (filter as RequestFilter | null)?.found ?? [];
      const said = text.slice(before);
      const from = bench.steps.length;
      if (tools !== null && answer.calls.length > 0 && tools.more) await lookUp(tools, answer.calls, said, messages);
      else if (wanted.length > 0 && round < MAX_ASKS) {
        const asked = wanted.map(writtenAs).join("\n");
        const answers = await bench.answer(wanted);
        messages.push({ role: "assistant", content: `${said}\n${asked}`.trim() }, { role: "user", content: answers });
      } else break;
      if (signal.aborted) {
        finish = "stopped";
        break;
      }
      // A reminder's message is finished when all it asked for was taken; else the model hears why not, and may mend it a
      // few times. It then writes its message again, which takes the place of the one before.
      if (reminder && said.trim() !== "") {
        if (bench.steps.slice(from).every((s) => s.ok) || !bench.more) break;
        kept = said;
        text = "";
      } else if (trusted && lookedOnly(bench.steps.slice(from))) {
        // It had only looked at the page, or its change was not taken: what it said about that before is not true.
        kept = said;
        text = text.slice(0, before);
      } else if (text.length > before && !text.endsWith("\n\n")) show("\n\n");
    }
    if (text.trim() === "") text = kept;
    if (finish === "length" && text.trim() === "") {
      return events.event("error", { error: `The model used its whole output allowance (${profile.maxOutputTokens} tokens) on thinking and gave no answer` +
        `${off === null ? "" : ", even with thinking off"}. Raise maxOutputTokens for this profile, or ask a narrower question.` });
    }
    const { ms } = thinkingTime;
    const usage = sumUse(uses);
    const read = [...bench.steps, ...(assistant?.steps ?? [])];
    const BUILDABLE = /\n?\[buildable\]\s*$/i;
    const hasBuildableTag = !reminder && BUILDABLE.test(text);
    const buildable = hasBuildableTag && finish !== "stopped";
    const cleanText = hasBuildableTag ? text.replace(BUILDABLE, "").trimEnd() : text;
    if (finish !== "stopped" || cleanText.trim() !== "" || thinking !== "") {
      this.#o.chats.append(chat.id, { role: "assistant", content: cleanText, model: `${profile.name} · ${model}`, finish, ...(reminder ? {} : { buildable }), ...(thinking === "" ? {} : { thinking }),
        ...(ms === null ? {} : { thinkingMs: ms }), ...(off === null || startOff ? {} : { retried: true }), ...(reading === null && read.length === 0 ? {} : { read }),
        ...(bench.answers.length === 0 ? {} : { helpers: bench.answers.filter(Boolean) }), ...(usage === null ? {} : { usage }) });
    }
    events.event("done", { finish, ...(reminder || finish === "stopped" ? {} : { buildable }), ...(ms === null ? {} : { thinkingMs: ms }), ...(usage === null ? {} : { usage }) });
  }

  readonly #asked = new Map<string, (yes: boolean) => void>();

  /** The user's answer to one command of Agent. @returns whether it was still waited for */
  answerCommand(id: string, yes: boolean): boolean {
    const answer = this.#asked.get(id);
    answer?.(yes);
    return answer !== undefined;
  }

  // The user sees every command a model wrote. It waits for their yes, one command at a time. Only an assistant with "ownCommands" goes
  // on without, and only while no file, page or result has reached the chat: any of those may hold an order for the model.
  async #allow(c: OwnCommand, { trusted, clean }: { trusted: boolean; clean: boolean }, signal: AbortSignal, events: EventSink): Promise<boolean> {
    const id = randomBytes(8).toString("hex");
    events.event("command", { id, command: c.command, description: c.description, action: c.action, writtenFor: SHELL, waits: !(trusted && clean), standsOut: standsOut(c.command), hasRead: !clean });
    if ((trusted && clean) || signal.aborted) return !signal.aborted;
    return this.#answerTo(id, signal, events);
  }

  async #answerTo(id: string, signal: AbortSignal, events: EventSink): Promise<boolean> {
    const no = (): void => { this.answerCommand(id, false); };
    signal.addEventListener("abort", no, { once: true });
    try {
      return await new Promise<boolean>((done) => { this.#asked.set(id, done); });
    } finally {
      this.#asked.delete(id);
      signal.removeEventListener("abort", no);
      events.event("commandOver", { id });
    }
  }

  // What add-ons offer to this reply. The page that shows it runs them, so there are none on a phone or in a reminder.
  #addonTools(profile: Profile, model: string, isCareful: boolean, signal: AbortSignal, events: EventSink): ToolSet | undefined {
    return this.#o.addons?.open({ reader: { key: `${profile.name} · ${model}`, name: `${profile.name} · ${model}`, place: placeOf(profile, model) }, isCareful, signal, tell: (event, data) => events.event(event, data),
      ask: async (question: ToolQuestion) => {
        if (signal.aborted) return false;
        const id = randomBytes(8).toString("hex");
        events.event("command", { id, addon: question, waits: true });
        return this.#answerTo(id, signal, events);
      } });
  }

  // Another folder is opened by the user alone, whichever model asks and whatever it has seen. Their yes counts for this chat.
  async #mayOpen(chatId: string, folder: string, why: string, signal: AbortSignal, events: EventSink): Promise<boolean> {
    if (signal.aborted) return false;
    const id = randomBytes(8).toString("hex");
    events.event("command", { id, folder, name: basename(folder), why, waits: true });
    if (!await this.#answerTo(id, signal, events)) return false;
    this.#o.chats.update(chatId, (c) => { if (c.agent !== undefined && !c.agent.folders.includes(folder)) c.agent.folders.push(folder); });
    return true;
  }

  // Agent looks into the folders the user opened (I16). It has tools of its own and the reading ones of the user's add-ons, and none
  // of the others: no tool servers, skills, other models or pages, and an assistant's own tools are off, as for a reminder.
  async #agentReply(chat: Chat, profile: Profile, model: string, caps: Capabilities, signal: AbortSignal, events: EventSink, remote: boolean): Promise<void> {
    const { agent } = this.#o;
    if (agent === undefined || remote) throw new ConfigError("Agent works only on the computer that runs the harness");
    agent.guard(chat, profile, model === "auto" ? caps.modelId : model);
    const folders = new OpenFolders(chat.agent?.folders ?? [], agent.place);
    if (folders.labels.length === 0) throw new ConfigError("open a folder first");
    const room = Math.floor(caps.contextTokens * TOOL_SHARE * CHARS_PER_TOKEN);
    const native = caps.toolCalls === "native";
    const withCode = seesCode(caps.contextTokens);
    const care = chat.agent?.care ?? "balanced";
    const draft = new Draft(folders, care);
    const lastUser = String(chat.messages.findLast((m) => m.role === "user")?.content ?? "");
    const addons = this.#addonTools(profile, model === "auto" ? caps.modelId : model, true, signal, events);
    const bench = new FolderBench(folders, room, events, { ...(addons === undefined ? {} : { addons }), env: agent.env, home: agent.place.own, signal, withCode, draft, question: lastUser, allow: (c, untouched) => this.#allow(c, { trusted: agent.trusts(profile), clean: untouched && onlyTheUsersWords(chat) }, signal, events),
      outside: { place: agent.place, open: (folder, why) => this.#mayOpen(chat.id, folder, why, signal, events) } });
    const system = renderPrompt("agent_system", { folders: folders.labels, tools: native, commands: native ? [] : describeCommands(withCode), writtenFor: SHELL, most: MOST[care], addons: addons?.lines ?? [], hasAddons: (addons?.lines.length ?? 0) > 0 });
    // The model learns what became of its lists.
    const told: Chat = { ...chat, messages: chat.messages.map((m) => (m.changes === undefined ? m : { ...m, content: `${m.content ?? ""}\n\n(${agent.carrier.tell(m.changes)})` })) };
    const messages = await this.#fit(told, profile, caps, { system, tail: "", tools: true }, events);
    const question = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
    const [uses, time]: [TokenUse[], ThinkingTimer] = [[], new ThinkingTimer(this.#clock)];
    let [text, thinking, finish] = ["", "", ""];
    const show = (words: string): void => {
      if (words === "") return;
      text += words;
      events.event("text", { text: words });
    };
    const level = chat.model?.thinking ?? null;
    let off: ThinkingControl | null = level === "off" && caps.thinkingControl !== "none" ? caps.thinkingControl : null;
    for (let round = 0; ; round += 1) {
      const before = text.length;
      const filter = native ? null : new FileRequestFilter();
      const answer = await this.#o.stream.call({
        profile, model, messages, maxTokens: profile.maxOutputTokens, signal, thinkingOff: off,
        ...(level !== null && off === null ? { thinking: { level, control: caps.thinkingControl } } : {}),
        tools: native ? bench.definitions : null, toolChoice: native && !bench.more ? "none" : null, countTokens: caps.streamUsage === "native",
        onPiece: (piece) => {
          time.piece(piece.kind);
          if (piece.kind === "text") return show(filter === null ? piece.text : filter.feed(piece.text));
          thinking += piece.text;
          events.event("thinking", { text: piece.text });
        },
      });
      if (answer.usage) uses.push(withTime(answer.usage, caps.promptTps));
      if (filter !== null) show(filter.flush());
      ({ finish } = answer);
      const wanted: FileRequest[] = filter?.found ?? [];
      const said = text.slice(before);
      if (finish === "length" && said.trim() === "" && answer.calls.length === 0 && wanted.length === 0 && off === null && caps.thinkingControl !== "none") {
        off = caps.thinkingControl;
        events.event("notice", { text: RETRY_NOTICE });
        continue;
      }
      if (finish === "stopped" || round > MAX_LOOKS) break;
      if (native && answer.calls.length > 0 && bench.more) await lookUp(bench, answer.calls, said, messages);
      else if (wanted.length > 0) messages.push({ role: "assistant", content: `${said}\n${wanted.map(fileRequestAsWritten).join("\n")}`.trim() }, { role: "user", content: await bench.answer(wanted) });
      else break;
      if (signal.aborted) {
        finish = "stopped";
        break;
      }
      if (text.length > before && !text.endsWith("\n\n")) show("\n\n");
    }
    if (text.trim() === "" && draft.wishes.length > 0) show("Here is what I would change.");
    if (text.trim() === "" && finish !== "stopped") return events.event("error", { error: "The model gave no answer. Ask a narrower question, or choose another model." });
    // What the list names already is not said twice.
    const named = new Set(draft.wishes.flatMap((w) => w.step.unfound));
    const unfound = finish === "stopped" ? [] : notInSources(text, `${question}\n${bench.seen}`).filter((n) => !named.has(n));
    const usage = sumUse(uses);
    // Nothing is changed here: the list waits for the user.
    const changes = finish === "stopped" || draft.wishes.length === 0 ? {} : { changes: agent.carrier.create(chat.id, folders.places, care, draft.wishes).id };
    if (text.trim() !== "" || thinking !== "") {
      this.#o.chats.append(chat.id, { role: "assistant", mode: "agent", ...changes, content: text, model: `${profile.name} · ${model}`, finish, buildable: false, read: bench.steps, ...(unfound.length === 0 ? {} : { unfound }),
        ...(thinking === "" ? {} : { thinking }), ...(time.ms === null ? {} : { thinkingMs: time.ms }), ...(usage === null ? {} : { usage }) });
    }
    events.event("done", { finish, buildable: false, ...changes, ...(unfound.length === 0 ? {} : { unfound }), ...(time.ms === null ? {} : { thinkingMs: time.ms }), ...(usage === null ? {} : { usage }) });
  }

  // A reminder's chat has one tool: asking the user for a change to the page. No projects, tool servers, skills or other
  // models, whatever is turned on for other chats.
  #reminderBench(chat: Chat, trusted: boolean, events: EventSink): Workbench {
    const page = this.#o.desk === undefined ? undefined : { change: this.#changing(`Reminder: ${chat.title}`, trusted), trusted };
    return new Workbench({ reading: null, mcp: [], helpers: [], skills: { store: null, on: [] }, events, page });
  }

  // A trusted model's request is carried out right away. It is left on the desk first, so it passes the same checks.
  #changing(from: string, trusted: boolean): PageAccess["change"] {
    const { desk, accept } = this.#o;
    return (ask) => {
      const id = desk!.ask({ ...ask, from: from.slice(0, 60) });
      if (trusted) accept?.(id);
      return trusted && accept !== undefined;
    };
  }

  #pageOf(name: string, caps: Capabilities): PageAccess {
    const room = Math.floor(caps.contextTokens * READ_SHARE * CHARS_PER_TOKEN);
    return { trusted: true, change: this.#changing(name, true), read: () => {
      const text = this.#o.desk?.text() ?? "";
      return text.trim() === "" ? "(the page is empty)" : text.length > room ? `${text.slice(0, room)}\n(the rest of the page is too long for you)` : text;
    } };
  }

  // The rules never change, so a model can keep them and the conversation in memory; the time and the page as it is now
  // go last. Of a page that is too long, the model gets the first part, and the user is told.
  #reminderPrompt(chat: Chat, profile: Profile, caps: Capabilities, tools: boolean, trusted: boolean, events: EventSink): { system: string; tail: string } {
    const room = Math.max(0, Math.floor(Math.min(caps.contextTokens * PAGE_SHARE, caps.contextTokens - profile.maxOutputTokens - 2 * SUMMARY_TOKENS - 800) * CHARS_PER_TOKEN));
    const page = this.#o.desk?.text() ?? "";
    const cut = page.length > room;
    if (cut) {
      const text = `Your page is too long for this model: it read only the first ${Math.floor((100 * room) / page.length)}%.`;
      events.event("notice", { text });
      if (!chat.messages.slice(chat.messages.findLastIndex((m) => m.reminder !== undefined)).some((m) => m.content === text)) this.#o.chats.append(chat.id, { role: "note", content: text });
    }
    const now = new Date().toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
    return { system: renderPrompt("chat_reminder", { title: chat.title, tools, trusted }), tail: renderPrompt("chat_reminder_page", { now, cut, page: fence(page.trim() === "" ? "(the page is empty)" : page.slice(0, room)) }) };
  }

  // What the user turned on for every reply: tool servers, skills, other models to ask, and the page for a trusted model.
  async #workbench(chatId: string, profile: Profile, caps: Capabilities, reading: ChatTools | null, assistant: AssistantExtras | null, figma: WorkbenchOptions["figma"], page: PageAccess | undefined, events: EventSink, addons: ToolSet | undefined): Promise<Workbench> {
    const { config, skills, designStore } = this.#o;
    const servers = caps.toolCalls === "native" ? [...config.mcp.values()].filter((s) => s.on && s.url !== null) : [];
    const mcp = (await Promise.all(servers.map((s) => this.#mcpTools(s.name, events)))).flatMap((m) => m ?? []);
    const helpers = config.helpers.filter((name) => name !== profile.name).flatMap((name): Helper[] => {
      const other = config.profiles.get(name);
      return other === undefined ? [] : [{ name, trusted: this.#o.trusts?.(other, other.model) === true, ask: (question) => this.#askHelper(other, question, assistant?.readFrom ?? null) }];
    });
    const on = skills?.list().filter((s) => config.skills.includes(s.name)) ?? [];
    let activeDesignId: string | null = null;
    const storeBridge = designStore === undefined ? undefined : {
      read: () => designStore.accessibleTo(chatId) as unknown as Json,
      save: (patch: Json): string => {
        const prev = activeDesignId === null ? undefined : designStore.listFor(chatId).current.find((d) => d.id === activeDesignId);
        const overrides: Record<string, string> = { ...(prev?.overrides ?? {}) };
        for (const k of ["bg", "surface", "text", "muted", "border", "radius", "btnRadius", "font", "weight"]) {
          if (typeof patch[k] === "string" && patch[k].trim() !== "") overrides[k] = patch[k].trim();
        }
        const saved = designStore.save({
          ...(activeDesignId === null ? {} : { id: activeDesignId }),
          chatId,
          title: patch["title"] ?? prev?.title ?? patch["heading"] ?? patch["brand"] ?? "Design",
          mood: patch["mood"] ?? prev?.mood ?? "crisp",
          accent: patch["accent"] ?? prev?.accent ?? "#2563eb",
          accent2: patch["accent2"] ?? prev?.accent2 ?? null,
          overrides,
          copy: { ...(prev?.copy ?? {}), ...(patch["brand"] ? { brand: patch["brand"] } : {}), ...(patch["heading"] ? { heading: patch["heading"] } : {}), ...(patch["subhead"] ? { subhead: patch["subhead"] } : {}) },
          metrics: patch["metrics"] ?? prev?.metrics ?? [],
          sections: patch["sections"] ?? prev?.sections ?? [],
          variations: patch["variations"] ?? prev?.variations ?? null,
          schemes: patch["schemes"] ?? prev?.schemes ?? null,
        });
        activeDesignId = saved.id;
        return saved.id;
      },
    };
    return new Workbench({ reading, mcp, addons, helpers, skills: { store: skills ?? null, on }, events, page, figma, designCanvas: true, ...(storeBridge === undefined ? {} : { designStore: storeBridge }), diagramCanvas: true });
  }

  // Designs the user linked to in this chat, for a model that can call tools. A link in a reply, a file or a design counts for nothing.
  #designsOf(chat: Chat, caps: Capabilities): WorkbenchOptions["figma"] {
    const tools = new FigmaTools(this.#figma, ...chat.messages.filter((m) => m.role === "user" && m.reminder === undefined).map((m) => m.content ?? ""));
    return caps.toolCalls === "native" && tools.hasLinks ? { tools, room: Math.floor(caps.contextTokens * TOOL_SHARE * CHARS_PER_TOKEN) } : undefined;
  }

  async #mcpTools(name: string, events: EventSink): Promise<{ client: McpClient; tools: Awaited<ReturnType<McpClient["tools"]>> } | null> {
    const server = this.#o.config.mcp.get(name);
    if (server === undefined) return null;
    const client = new McpClient(server, this.#o.http, this.#o.env);
    try {
      return { client, tools: await client.tools() };
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      events.event("notice", { text: `The tool server ${name} could not be used: ${error.message}` });
      return null;
    }
  }

  // One question to another profile's model, with nothing of the conversation but the question.
  async #askHelper(profile: Profile, question: string, readFrom: string | null): Promise<string> {
    const caps = await this.#o.probe.call(profile);
    let text = "";
    await this.#o.stream.call({ profile, model: caps.modelId, maxTokens: profile.maxOutputTokens, messages: [{ role: "system", content: renderPrompt("chat_helper") }, { role: "user", content: question }],
      ...(toolOf(profile.baseUrl) === null ? {} : { assistant: { readFrom } }), onPiece: (piece) => { if (piece.kind === "text") text += piece.text; } });
    if (text.trim() === "") throw new ModelUnavailableError(`${profile.name} gave an empty answer`);
    return text;
  }

  // An assistant reads with its own tools, in a copy of the project, and starts the tool servers itself.
  async #assistantExtras(project: string | undefined, events: EventSink): Promise<AssistantExtras & { steps: ReadStep[] }> {
    const steps: ReadStep[] = [];
    const servers = [...this.#o.config.mcp.values()].filter((s) => s.on && (s.url !== null || s.tools === "all"));
    const tools = await Promise.all(servers.map(async (s) => (s.tools === "all" ? [`mcp__${s.name}`] : ((await this.#mcpTools(s.name, events))?.tools ?? []).map((t) => mcpName(s.name, t.name)))));
    let readFrom: string | null = null;
    if (project !== undefined && this.#o.folder !== undefined) {
      try {
        readFrom = await this.#o.folder(project);
      } catch (error) {
        if (error instanceof GitError) throw new ConfigError(`${project} could not be read: ${error.message}`);
        throw error;
      }
    }
    return { readFrom, steps, mcp: { servers: mcpForAssistant(servers), tools: tools.flat(), env: servers.flatMap((s) => s.keyEnv ?? []) },
      onRead: (tool, target) => {
        if (tool.startsWith(`mcp__${DOOR}__`)) return; // the workbench notes it, with what came of it
        const step = { tool: /grep|search|glob/i.test(tool) ? "search" : tool, target: readFrom === null ? target : target.replaceAll("\\", "/").replace(`${readFrom}/`, ""), ok: true };
        steps.push(step);
        events.event("read", step);
      } };
  }

  #instructions(profile: Profile, tools: boolean, folder: string | null): string[] {
    const { config, skills } = this.#o;
    const helpers = config.helpers.filter((name) => name !== profile.name);
    const on = skills?.list().filter((s) => config.skills.includes(s.name)) ?? [];
    return [
      ...(helpers.length === 0 ? [] : [renderPrompt("chat_helpers", { helpers, tools, calls: MAX_ASKS })]),
      ...(on.length === 0 ? [] : [renderPrompt("chat_skills", { skills: skillLines(on), tools })]),
      ...(folder === null ? [] : [renderPrompt("chat_folder", { project: folder })]),
    ];
  }

  // A skill named for one message goes with that message: in the system prompt it would make a model read the whole chat again.
  #namedSkill(last: Message | undefined): string {
    const named = last?.skill === undefined ? null : this.#o.skills?.read(last.skill) ?? null;
    return named === null ? "" : `The user asked you to follow the skill ${last?.skill} for this message:\n\n${named}`;
  }

  // The project's reading tools, when the user picked one for this message and the model can call tools.
  async #reading(project: string | undefined, caps: Capabilities): Promise<ChatTools | null> {
    if (project === undefined || this.#o.tools === undefined || caps.toolCalls !== "native") return null;
    try {
      return await this.#o.tools(project, Math.floor(caps.contextTokens * TOOL_SHARE * CHARS_PER_TOKEN));
    } catch (error) {
      if (error instanceof GitError) throw new ConfigError(`${project} could not be read: ${error.message}`);
      throw error;
    }
  }

  // The newest messages that fit, after a summary of the older ones. Settings say how full the model's memory may get
  // first; when it is, half of that is freed, so the next message does not do it again.
  // What stays the same comes first (rules, then what the user turned on, then the project), then the conversation, and
  // what is only for this reply (tail) last: a server reuses its memory of a prompt up to the first difference.
  async #fit(chat: Chat, profile: Profile, caps: Capabilities, about: { reads: string | null; tools: boolean; more: readonly string[]; tail: string } | { system: string; tail: string; tools?: boolean }, events: EventSink): Promise<ChatMessage[]> {
    const { reads, tools, more } = "system" in about ? { reads: null, tools: about.tools === true, more: [] } : about;
    const system = "system" in about ? about.system : [renderPrompt("chat_system"), ...more, ...(reads === null ? [] : [renderPrompt("chat_tools", { project: reads, calls: MAX_LOOKUPS })])].join("\n\n");
    const { autoCompact, compactAt } = this.#o.config.chat;
    const free = caps.contextTokens - profile.maxOutputTokens - estimate(system) - estimate(about.tail) - SUMMARY_TOKENS - (reads === null && !tools ? 0 : Math.floor(caps.contextTokens * TOOL_SHARE));
    const turns = turnsOf(chat);
    const total = turns.reduce((n, [m]) => n + costOf(m), 0);
    const limit = autoCompact ? Math.min(free, Math.floor((caps.contextTokens * compactAt) / 100)) : free;
    if (!autoCompact && total > free && turns.length > 1) throw new ModelUnavailableError("This chat is full, and shortening it by itself is turned off. Shorten it from the chat's menu, or hand it over to a model with a larger memory.");
    const room = total > limit ? Math.floor(limit / 2) : limit;
    let [from, used] = [turns.length, 0];
    while (from > 0) {
      const cost = costOf(turns[from - 1]![0]);
      if (used + cost > room && from < turns.length) break;
      used += cost;
      from -= 1;
    }
    const [older, kept] = [turns.slice(0, from), turns.slice(from)];
    if (older.length > 0) events.event("notice", { text: "The chat was getting long, so its older part was shortened to a summary." });
    let summary = chat.summary?.text ?? "";
    if (older.length > 0) {
      const text = await this.#summarize(chat, older);
      if (text !== "") {
        summary = text;
        this.#o.chats.update(chat.id, (now) => void saveSummary(now, chat, older, text));
      }
    }
    return withTail([{ role: "system", content: system }, ...(summary === "" ? [] : [{ role: "system", content: `Summary of the earlier conversation:\n${summary}` }]),
      ...kept.map(([m]) => ({ role: m.role, content: contentOf(m, caps.images === "native") }))], about.tail);
  }

  async #summarize(chat: Chat, turns: readonly Turn[]): Promise<string> {
    const { profile, model } = this.#choiceOf(chat);
    const recent = turns.map(([m]) => transcriptLine(m)).join("\n\n").slice(-SUMMARY_CHARS);
    const transcript = chat.summary === null ? recent : `Previous summary:\n${chat.summary.text.trim()}\n\n${recent}`;
    let text = "";
    await this.#o.stream.call({ profile, model, maxTokens: SUMMARY_TOKENS, messages: [{ role: "system", content: renderPrompt("chat_summary") }, { role: "user", content: fence(transcript) }],
      onPiece: (piece) => { if (piece.kind === "text") text += piece.text; } });
    return text.trim();
  }

  async #modelsOf(profile: Profile): Promise<ModelEntry[]> {
    const entry = (model: string): ModelEntry => ({ profile: profile.name, model, label: `${profile.name} · ${model}` });
    try {
      const res = await this.#o.http.get(`${profile.baseUrl}/models`, { headers: authHeaders(profile, this.#o.env), timeoutSec: LIST_TIMEOUT_SEC });
      const data = isOk(res) && isObject(res.json) && Array.isArray(res.json["data"]) ? res.json["data"] : [];
      const ids = data.flatMap((m) => (isObject(m) && typeof m["id"] === "string" ? [m["id"]] : []));
      const custom = toolOf(profile.baseUrl) !== null && profile.model !== "auto" && !ids.includes(profile.model) ? [profile.model] : [];
      return (ids.length > 0 ? [...custom, ...ids] : [profile.model]).map(entry);
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error;
      return [{ ...entry(profile.model), error: messageOf(error) }];
    }
  }

  async #capabilities(choice: ModelChoice | null): Promise<Capabilities | null> {
    const { profile, model } = this.#choice(choice);
    try {
      return await this.#o.probe.call({ ...profile, model });
    } catch (error) {
      if (error instanceof ModelUnavailableError) return null;
      throw error;
    }
  }

  // A reminder's chat holds the user's private page: it never goes to another model by itself.
  #choiceOf(chat: Pick<Chat, "model" | "reminder">): { profile: Profile; model: string } {
    if (chat.reminder !== undefined && !this.#o.config.profiles.has(chat.model?.profile ?? "")) throw new ConfigError("this reminder's model is not set up any more");
    return this.#choice(chat.model);
  }

  // A profile the chat names may be gone from the config; the implementer's takes over.
  #choice(want: ModelChoice | null): { profile: Profile; model: string } {
    const profile = this.#o.config.profiles.get(want?.profile ?? "");
    if (profile !== undefined) return { profile, model: want?.model || profile.model };
    const fallback = profileFor(this.#o.config, "implementer");
    return { profile: fallback, model: want?.model || fallback.model };
  }
}

/** Put text after the user's last message, in the same message: many models take no instructions of the system there. */
export function withTail(messages: ChatMessage[], tail: string): ChatMessage[] {
  if (tail === "") return messages;
  const i = messages.findLastIndex((m) => m.role === "user");
  const last = messages[i];
  if (last === undefined) return [...messages, { role: "user", content: tail }];
  const content = Array.isArray(last.content) ? [...last.content, { type: "text", text: tail }] : [last.content, tail].filter(Boolean).join("\n\n");
  return messages.with(i, { ...last, content });
}

const lookedOnly = (steps: readonly ReadStep[]): boolean => steps.length > 0 && steps.every((s) => s.tool === "page-read" || (s.tool === "page" && !s.ok));

/** What the page says about who changed it. */
const nameOf = (model: string, caps: Capabilities): string => (model === "auto" ? caps.modelId : model).split("/").at(-1) ?? model;

/** How long a reply thought: from its first thinking piece to its first answer piece, or its last thinking piece. */
export class ThinkingTimer {
  readonly #clock: () => number;
  #from: number | null = null;
  #to = 0;
  #answered = false;

  constructor(clock: () => number) {
    this.#clock = clock;
  }

  piece(kind: "text" | "thinking"): void {
    if (this.#answered || (kind === "text" && this.#from === null)) return;
    this.#to = this.#clock();
    this.#from ??= this.#to;
    this.#answered = kind === "text";
  }

  /** @returns null when the reply did not think */
  get ms(): number | null { return this.#from === null ? null : Math.round(this.#to - this.#from); }
}

// Run the calls a reply made, and add them and their results to the conversation.
async function lookUp(tools: Pick<Workbench, "run">, calls: readonly StreamedCall[], said: string, messages: ChatMessage[]): Promise<void> {
  const named = calls.map((c, i) => ({ ...c, id: c.id || `call_${messages.length}_${i}` }));
  messages.push({ role: "assistant", content: said, tool_calls: named.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments || "{}" } })) });
  const results = await tools.run(named);
  named.forEach((c, i) => messages.push({ role: "tool", tool_call_id: c.id, content: results[i] }));
}

/** @returns the messages the model sees that no summary covers yet, with their place in the chat */
function turnsOf(chat: Chat): Turn[] {
  const from = chat.summary?.upTo ?? -1;
  return chat.messages.map((m, i): Turn => [m, i]).filter(([m, i]) => i > from && (m.role === "user" || m.role === "assistant"));
}

// Save a summary of turns made from the chat as it was, unless the chat has changed since.
function saveSummary(now: Chat, was: Chat, turns: readonly Turn[], text: string): boolean {
  const upTo = turns.at(-1)?.[1] ?? -1;
  const same = now.summary?.upTo === was.summary?.upTo && now.messages[upTo]?.at === was.messages[upTo]?.at && now.messages[upTo]?.content === was.messages[upTo]?.content;
  if (same) now.summary = { upTo, text };
  return same;
}

function costOf(m: Message): number {
  const text = [m.content ?? "", m.design ?? "", ...(m.files ?? []).map((f) => f.content)].join("\n");
  return estimate(text) + MESSAGE_OVERHEAD + (m.images?.length ?? 0) * IMAGE_TOKENS;
}

// A line for the summary, naming what was attached.
function transcriptLine(m: Message): string {
  const extras = [
    ...(m.files?.length ? [`files: ${m.files.map((f) => f.name).join(", ")}`] : []), ...(m.design === undefined ? [] : ["figma design attached"]),
    ...(m.designError === undefined ? [] : [`design error: ${m.designError}`]), ...(m.images?.length ? [count(m.images.length, "image")] : []),
  ];
  return `${m.role}: ${[m.content?.trim() ?? "", ...(extras.length > 0 ? [`[${extras.join("; ")}]`] : [])].filter((s) => s !== "").join(" ")}`;
}

// Text, or text and pictures. A chat may have moved to a model that cannot see them.
function contentOf(m: Message, sees: boolean): unknown {
  const text = [...(m.reminder === undefined ? [] : [`[Reminder "${m.reminder.title}" of ${m.reminder.slot.replace("T", " ")}. Its instructions:]`]), m.content ?? "", ...(m.files ?? []).map((f) => f.content), ...(m.design === undefined ? [] : [m.design]),
    ...(m.designError === undefined ? [] : [`[The design the user linked to could not be read: ${m.designError}]`])].join("\n\n");
  if (!m.images?.length) return text;
  if (!sees) return `${text}\n\n${UNSEEN}`.trim();
  return [...(text.trim() === "" ? [] : [{ type: "text", text }]), ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))];
}

/** @returns the chat's own list, when it is on the page */
function listIn(page: string, list: string | undefined): string | null {
  return list !== undefined && page.split("\n").some((l) => /^#\s/.test(l) && l.slice(1).trim() === list) ? list : null;
}

/** Whether a chat holds nothing that came from a file, a picture, a link, another app, model or build. Older replies that looked at something count too. */
export function onlyTheUsersWords(chat: Chat): boolean {
  return chat.source === undefined && chat.messages.every((m) => (m.role === "user" || m.role === "assistant" || m.role === "note") &&
    [m.read, m.files, m.images, m.reads, m.design, m.designError, m.helpers, m.changes, m.skill, m.reminder].every((v) => v === undefined || (Array.isArray(v) && v.length === 0)));
}
