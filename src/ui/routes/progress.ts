// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Json } from "../../parse.ts";
import type { ProgressBook } from "../../progress.ts";
import type { Builds } from "../builds.ts";
import type { ChatSummary } from "../chats.ts";
import { jsonReply } from "../http.ts";
import type { Routes, Core } from "./core.ts";

export interface ProgressRouteNeeds extends Pick<Core, "builds" | "chats" | "demos" | "loaded"> {
  /** the text of the Taskmaster page: read, never changed from here */
  taskText: () => string;
  pageOf: (id: string) => string | null;
  progress: ProgressBook;
  statusOf: (chat: ChatSummary, builds: Builds) => string | null;
}

/** The user's progress: points, days, milestones and the collection. */
export class ProgressRoutes {
  readonly #p: ProgressRouteNeeds;

  constructor(needs: ProgressRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/progress$/, () => jsonReply(this.#progressNow())],
    ["GET", /^\/api\/collection$/, () => jsonReply(this.#p.progress.collection().map((k) => ({ ...k, page: this.#p.pageOf(k.id) !== null, chat: this.#p.chats.list().find((c) => c.run === k.id)?.id ?? null })))],
  ];

  #progressNow(): Json {
    const rewards = this.#p.loaded()?.config.rewards ?? { on: true, goal: 3, sound: false, rest: [] };
    let [chats, helpers, messages, longestChat, reused, savedMs] = [0, 0, 0, 0, 0, 0];
    const models = new Set<string>();
    for (const s of this.#p.chats.list()) {
      try {
        const chat = this.#p.chats.get(s.id);
        const replies = chat.messages.filter((m) => m.role === "assistant");
        if (replies.length > 0) chats += 1;
        messages += chat.messages.filter((m) => m.role === "user").length;
        longestChat = Math.max(longestChat, replies.length);
        for (const m of replies) {
          if (m.model) models.add(m.model);
          helpers += m.helpers?.length ?? 0;
          reused += m.usage?.cached ?? 0;
          savedMs += m.usage?.savedMs ?? 0;
        }
      } catch { /* unreadable chat file */ }
    }
    const pad = this.#p.taskText();
    const tasks = (pad.match(/^[ \t]*[-*][ \t]+\[[xX]\]/gm) ?? []).length;
    const nextTask = /^[ \t]*[-*] \[ \][ \t]+(\S.*)$/m.exec(pad)?.[1]?.trim() ?? null;
    return { ...rewards, nextTask, last: this.#lastBuild(), ...this.#p.progress.read(rewards.goal, new Date(), { chats, helpers, tasks, models: models.size, messages, longestChat, reused, savedMs, projects: this.#p.loaded()?.projects.list().length ?? 0 }, rewards.rest) };
  }

  // The user's latest build, to go on with. Demos and builds that went wrong are not worth coming back to.
  #lastBuild(): Json | null {
    for (const c of this.#p.chats.list()) {
      if (c.run === undefined || this.#p.demos.has(c.run)) continue;
      const status = this.#p.statusOf(c, this.#p.builds);
      return ["done", "stopped", "waiting"].includes(status ?? "") ? { chat: c.id, title: c.title, status, at: c.updated } : null;
    }
    return null;
  }
}
