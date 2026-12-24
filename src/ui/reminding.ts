// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ConfigError, ParseError, messageOf } from "../errors.ts";
import { type Place, placeOf } from "../model/place.ts";
import type { Profile } from "../model/profiles.ts";
import type { Json } from "../parse.ts";
import type { Assistants } from "../providers/assistants.ts";
import { toolOf } from "../providers/assistants.ts";
import { type Reminder, Reminders, type Slot, dueSlot, nextSlot, slotOf } from "../reminders.ts";
import type { Chat, Chats, ModelChoice } from "./chats.ts";
import type { Conversation } from "./conversation.ts";

const TICK_MS = 10_000;
const PLACES: Record<Exclude<Place, "here">, string> = { online: "is an online model", network: "runs on another computer" };

export interface RemindingOptions {
  home: string;
  chats: Chats;
  assistants: Assistants;
  /** the configured models and what talks to them; null before a model is set up */
  loaded: () => { profiles: ReadonlyMap<string, Profile>; conversation: Conversation } | null;
  now: () => Date;
}

/**
 * Brings the user's reminders when they are due. Each writes in one chat of its own, with the one model the user chose for
 * it. That model gets the Taskmaster page and a way to ask for a change to it, and nothing else: see Conversation.
 */
export class Reminding {
  readonly #o: RemindingOptions;
  readonly #store: Reminders;
  readonly #writing = new Map<string, AbortController>();
  #timer: NodeJS.Timeout | null = null;
  /** one message after another: a model on this computer has room for one */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: RemindingOptions) {
    this.#o = options;
    this.#store = new Reminders(options.home);
  }

  start(): void {
    this.tick();
    this.#timer ??= setInterval(() => this.tick(), TICK_MS).unref();
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    for (const abort of this.#writing.values()) abort.abort();
    await this.#queue;
  }

  /** Bring what is due now. */
  tick(): void {
    const now = this.#o.now();
    for (const r of this.#store.list()) {
      const due = dueSlot(r, now);
      if (due === null || this.#isBusy(r)) continue; // it comes right after the reply that is being written
      if (this.#store.claim("due", r.id, due.slot)) {
        this.#put(this.#store.update(r.id, { after: due.slot, last: due, unread: true }), due.slot, due.missed);
        this.#write(r.id);
      } else if (this.#store.isStale(r.id, due.slot)) this.#store.update(r.id, { after: due.slot });
    }
  }

  /** @returns what the page shows */
  view(): Json[] {
    const now = this.#o.now();
    return this.#store.list().map((r) => {
      const profile = this.#o.loaded()?.profiles.get(r.model.profile);
      return { ...r, next: nextSlot(r, now), writing: this.#writing.has(r.id), place: profile === undefined ? null : placeOf(profile, r.model.model) };
    });
  }

  /** @throws ParseError */
  save(id: string | null, data: Json): Reminder {
    if (id !== null) this.#free(id);
    const before = id === null ? null : this.#store.get(id);
    const model = data["model"] as ModelChoice | null;
    if (model == null) throw new ParseError("choose a model");
    if (this.#check(model, data["online"] === true) === "here") data = { ...data, online: false };
    const r = this.#store.save(id, data, this.#o.now());
    if (r.chat !== null && this.#o.chats.summaryOf(r.chat) !== null) {
      this.#o.chats.update(r.chat, (c) => {
        if (before?.title === c.title) c.title = r.title;
        c.model = r.model;
      });
    }
    return r;
  }

  /** The user picked another model in the reminder's chat: from now on the reminder uses it. @throws ParseError */
  choose(chat: Chat, model: ModelChoice, online: boolean): void {
    const r = this.#of(chat);
    this.#free(r.id);
    this.#store.update(r.id, { model, online: this.#check(model, online) !== "here" });
  }

  /** Write a message now; the schedule stays as it is. A message that did not get written is written instead. @returns its chat */
  run(id: string): string {
    const r = this.#store.get(id);
    this.#free(id);
    const chat = r.chat === null || this.#o.chats.summaryOf(r.chat) === null ? null : this.#o.chats.get(r.chat);
    const last = chat?.messages.findLast((m) => m.role === "user" || m.role === "assistant");
    const at = last?.reminder === undefined ? this.#put(r, slotOf(this.#o.now()), false) : chat!.id;
    this.#write(id);
    return at;
  }

  pause(id: string, paused: boolean): void { this.#store.pause(id, paused, this.#o.now()); }

  delete(id: string): void {
    this.#writing.get(id)?.abort();
    this.#store.delete(id);
  }

  /** The user opened its chat. */
  seen(id: string): void {
    if (this.#store.get(id).unread) this.#store.update(id, { unread: false });
  }

  /** @returns whether the caller shall show the notification: the first to ask does */
  tell(id: string): boolean {
    const { last, unread } = this.#store.get(id);
    return unread && last !== null && this.#store.claim("told", id, last.slot);
  }

  isWriting(chat: string): boolean { return this.#store.list().some((r) => r.chat === chat && this.#writing.has(r.id)); }

  /**
   * What must hold before a reminder's chat goes to a model: it is the one the user chose for this reminder, it runs where
   * the user was told, and its server really has it. Nothing else is asked instead.
   * @throws ConfigError, ParseError, ModelUnavailableError
   */
  async guard(chat: Chat): Promise<void> {
    const r = this.#of(chat);
    if (chat.model?.profile !== r.model.profile || chat.model.model !== r.model.model) throw new ConfigError("this reminder's model was changed: open the reminder and choose it again");
    this.#check(r.model, r.online);
    await this.#o.loaded()?.conversation.mustList(r.model);
  }

  #of(chat: Chat): Reminder {
    const r = this.#store.list().find((x) => x.id === chat.reminder);
    if (r === undefined || r.chat !== chat.id) throw new ConfigError("the reminder of this chat was deleted, so nothing more is written here");
    return r;
  }

  /** @returns where the model runs. @throws ParseError when a reminder may not use it, or the user was not told where it runs */
  #check({ profile: name, model }: ModelChoice, told: boolean): Place {
    const profile = this.#o.loaded()?.profiles.get(name);
    if (profile === undefined) throw new ParseError(`the model ${model} is not set up here any more: choose one for this reminder`);
    if (model === "auto") throw new ParseError("start this model first, then choose it by its name");
    const tool = toolOf(profile.baseUrl);
    if (tool !== null && !this.#o.assistants.get(tool).onlyAnswers) throw new ParseError(`${this.#o.assistants.get(tool).label} cannot be used for reminders: it could run commands by itself`);
    const place = placeOf(profile, model);
    if (place !== "here" && !told) throw new ParseError(`${model} ${PLACES[place]}, and your Taskmaster page would be sent to it: open the reminder and confirm that`);
    return place;
  }

  #isBusy(r: Reminder): boolean { return this.#writing.has(r.id) || (r.chat !== null && this.#o.loaded()?.conversation.isBusy(r.chat) === true); }

  #free(id: string): void {
    if (this.#isBusy(this.#store.get(id))) throw new ParseError("a message is being written in this reminder's chat: wait for it, or stop it first");
  }

  // Its instructions, as a message in its own chat. That chat is made once, and again only when the user deleted it.
  #put(r: Reminder, slot: Slot, missed: boolean): string {
    const { chats } = this.#o;
    let id = r.chat;
    if (id === null || chats.summaryOf(id) === null) {
      id = chats.create(r.model, { reminder: r.id, title: r.title }).id;
      this.#store.update(r.id, { chat: id });
    }
    chats.update(id, (c) => { c.model = r.model; });
    chats.append(id, { role: "user", content: r.text, mode: "chat", reminder: { title: r.title, slot, missed } });
    return id;
  }

  #write(id: string): void {
    const abort = new AbortController();
    this.#writing.set(id, abort);
    this.#queue = this.#queue.then(async () => {
      try {
        if (!abort.signal.aborted) await this.#writeNow(this.#store.get(id).chat ?? "", abort.signal);
      } finally {
        this.#writing.delete(id);
      }
    }).catch(() => undefined); // it was deleted meanwhile
  }

  async #writeNow(chat: string, signal: AbortSignal): Promise<void> {
    let why: string | null;
    try {
      why = await (this.#o.loaded()?.conversation.write(chat, signal) ?? Promise.resolve("no model is set up"));
    } catch (error) {
      why = messageOf(error);
    }
    if (why !== null && !signal.aborted) this.#o.chats.append(chat, { role: "note", content: `This was not written: ${why.replace(/[.\s]+$/, "")}. No other model was asked.` });
  }
}
