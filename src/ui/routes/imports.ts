// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../../errors.ts";
import * as parse from "../../parse.ts";
import { type Json, isObject } from "../../parse.ts";
import type { Assistants } from "../../providers/assistants.ts";
import type { ImportedChat } from "../chats.ts";
import { bodyOf, jsonReply } from "../http.ts";
import { chatFrom, chatsFromActivity, exporterOf, importSessions, sessionFiles } from "../import.ts";
import type { Routes, Core } from "./core.ts";

/** How long one step of an import reads, so the page can show how far it is. */
const IMPORT_BUDGET_MS = 1500;

export interface ImportRouteNeeds extends Pick<Core, "chats" | "env"> {
  assistants: Assistants;
}

/** Chats of other apps, brought here a step at a time. */
export class ImportRoutes {
  readonly #p: ImportRouteNeeds;

  constructor(needs: ImportRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/import$/, () => jsonReply(this.#importable())],
    ["POST", /^\/api\/import\/(sessions|chats)$/, async (r, [what]) => jsonReply(await (what === "sessions" ? this.#importSessions(bodyOf(r)) : this.#importChats(bodyOf(r))))],
  ];

  #importable(): Json {
    const all = [...this.#p.assistants.all.values()];
    return { sessions: all.flatMap((a) => {
      const count = a.sessions === null ? 0 : sessionFiles(a.sessions, this.#p.env).length;
      return count === 0 ? [] : [{ id: a.id, label: a.label, count }];
    }), exports: all.flatMap((a) => (a.export === null ? [] : [{ label: a.export.label, site: a.export.site, how: a.export.how, has: a.export.has }])) };
  }

  #counting(app: string): { counts: Record<"added" | "updated" | "known", number>; add: (chat: ImportedChat) => void } {
    const counts = { added: 0, updated: 0, known: 0 };
    return { counts, add: (chat) => { counts[this.#p.chats.addImported(app, chat)] += 1; } };
  }

  async #importSessions(data: Json): Promise<Json> {
    const { label, sessions } = this.#p.assistants.get(String(data["id"] ?? ""));
    if (sessions === null) throw new ParseError(`${label} keeps no sessions here`);
    const { counts, add } = this.#counting(label);
    const from = parse.int(data["from"] ?? 0, "from", 0);
    const step = await importSessions(sessions, { env: this.#p.env, from, budgetMs: IMPORT_BUDGET_MS, add });
    return { ...counts, ...step };
  }

  #importChats(data: Json): Json {
    const items = parse.array(data["items"], "items");
    const { counts, add } = this.#counting(items.map((i) => exporterOf(i, this.#p.assistants.all.values())).find((l) => l !== null) ?? "another app");
    const chats = items.some((i) => isObject(i) && Array.isArray(i["safeHtmlItem"])) ? chatsFromActivity(items) : items.flatMap((i) => chatFrom(i) ?? []);
    chats.forEach(add);
    return counts;
  }
}
