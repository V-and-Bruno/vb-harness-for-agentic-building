// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import { ParseError } from "../errors.ts";
import { isFile, join, readJson, writeJson } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

// Persists multiple Design Mode canvases per chat session, plus explicit per-chat sharing permissions so a model
// can read this session's designs and only the other sessions' designs that the user explicitly permitted.

const MAX_PER_CHAT = 20;
const MAX_TOTAL = 200;

export interface SavedDesign {
  id: string;
  chatId: string;
  title: string;
  project: string | null;
  mood: string;
  accent: string;
  accent2: string | null;
  overrides: Record<string, string>;
  copy: Record<string, string>;
  metrics: { label: string; value: string }[];
  sections: { title: string; summary: string; items: string[] }[];
  variations: Json[] | null;
  schemes: Json[] | null;
  updatedAt: string;
}

interface StoreFile {
  designs: SavedDesign[];
  /** chatId -> list of foreign design IDs the user explicitly permitted that chat to read */
  shared: Record<string, string[]>;
}

const cleanStr = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\r\n]+/g, " ").trim().slice(0, max) : "";

export class DesignStore {
  readonly #file: string;

  constructor(home: string) {
    this.#file = join(home, "designs.json");
  }

  #read(): StoreFile {
    if (!isFile(this.#file)) return { designs: [], shared: {} };
    try {
      const raw = readJson(this.#file);
      if (!isObject(raw)) return { designs: [], shared: {} };
      const designs = Array.isArray(raw["designs"]) ? (raw["designs"].filter((d): d is SavedDesign => isObject(d) && typeof d["id"] === "string" && typeof d["chatId"] === "string")) : [];
      const shared: Record<string, string[]> = {};
      if (isObject(raw["shared"])) {
        for (const [k, v] of Object.entries(raw["shared"])) {
          if (Array.isArray(v)) shared[k] = v.filter((id): id is string => typeof id === "string");
        }
      }
      return { designs, shared };
    } catch {
      return { designs: [], shared: {} };
    }
  }

  #write(data: StoreFile): void {
    writeJson(this.#file, data as unknown as Json);
  }

  /** Designs in this chat plus metadata of designs in other chats (with whether each is permitted here). */
  listFor(chatId: string): { current: SavedDesign[]; others: (SavedDesign & { permitted: boolean })[] } {
    const data = this.#read();
    const permitted = new Set(data.shared[chatId] ?? []);
    const current = data.designs.filter((d) => d.chatId === chatId);
    const others = data.designs
      .filter((d) => d.chatId !== chatId)
      .map((d) => ({ ...d, permitted: permitted.has(d.id) }));
    return { current, others };
  }

  /** Designs visible to the model in this chat: all of this chat's designs + explicitly permitted foreign designs. */
  accessibleTo(chatId: string): { own: SavedDesign[]; shared: SavedDesign[]; availableToRequest: { id: string; chatId: string; title: string }[] } {
    const data = this.#read();
    const permitted = new Set(data.shared[chatId] ?? []);
    const own = data.designs.filter((d) => d.chatId === chatId);
    const shared = data.designs.filter((d) => d.chatId !== chatId && permitted.has(d.id));
    const availableToRequest = data.designs
      .filter((d) => d.chatId !== chatId && !permitted.has(d.id))
      .slice(0, 20)
      .map(({ id, chatId: fromChat, title }) => ({ id, chatId: fromChat, title }));
    return { own, shared, availableToRequest };
  }

  /** Save or update a design in a chat session. */
  save(raw: Json): SavedDesign {
    const chatId = cleanStr(raw["chatId"], 80) || "scratch";
    const id = cleanStr(raw["id"], 60) || `des_${randomBytes(5).toString("hex")}`;
    const title = cleanStr(raw["title"], 80) || "Untitled design";
    const project = typeof raw["project"] === "string" && raw["project"].trim() ? raw["project"].trim().slice(0, 80) : null;
    const mood = cleanStr(raw["mood"], 32) || "crisp";
    const accent = cleanStr(raw["accent"], 16) || "#2563eb";
    const accent2 = typeof raw["accent2"] === "string" && raw["accent2"].trim() ? raw["accent2"].trim().slice(0, 16) : null;
    const overrides: Record<string, string> = {};
    if (isObject(raw["overrides"])) {
      for (const [k, v] of Object.entries(raw["overrides"])) {
        if (typeof v === "string" && v.trim()) overrides[k.slice(0, 24)] = v.trim().slice(0, 120);
      }
    }
    const copy: Record<string, string> = {};
    if (isObject(raw["copy"])) {
      for (const [k, v] of Object.entries(raw["copy"])) {
        if (typeof v === "string" && v.trim()) copy[k.slice(0, 24)] = v.trim().slice(0, 320);
      }
    }
    const metrics = Array.isArray(raw["metrics"])
      ? raw["metrics"].slice(0, 8).flatMap((m) => (isObject(m) && cleanStr(m["label"], 48) && cleanStr(m["value"], 48)
        ? [{ label: cleanStr(m["label"], 48), value: cleanStr(m["value"], 48) }] : []))
      : [];
    const sections = Array.isArray(raw["sections"])
      ? raw["sections"].slice(0, 24).flatMap((s) => {
        if (!isObject(s)) return [];
        const st = cleanStr(s["title"], 100);
        const summary = cleanStr(s["summary"], 600);
        const items = Array.isArray(s["items"]) ? s["items"].slice(0, 20).map((it) => cleanStr(it, 240)).filter(Boolean) : [];
        return st || summary || items.length > 0 ? [{ title: st || "Section", summary, items }] : [];
      })
      : [];
    const variations = Array.isArray(raw["variations"]) ? raw["variations"].slice(0, 5).filter(isObject) : null;
    const schemes = Array.isArray(raw["schemes"]) ? raw["schemes"].slice(0, 5).filter(isObject) : null;

    const data = this.#read();
    const foreignCollision = data.designs.some((d) => d.id === id && d.chatId !== chatId);
    const finalId = foreignCollision ? `des_${randomBytes(5).toString("hex")}` : id;
    const entry: SavedDesign = {
      id: finalId, chatId, title, project, mood, accent, accent2, overrides, copy, metrics, sections, variations, schemes,
      updatedAt: new Date().toISOString(),
    };
    const rest = data.designs.filter((d) => d.id !== finalId);
    const sameChat = rest.filter((d) => d.chatId === chatId).slice(0, MAX_PER_CHAT - 1);
    const otherChats = rest.filter((d) => d.chatId !== chatId);
    data.designs = [entry, ...sameChat, ...otherChats].slice(0, MAX_TOTAL);
    this.#write(data);
    return entry;
  }

  /** Delete a saved design by ID (and remove any share grants pointing to it). */
  remove(id: string): boolean {
    const clean = cleanStr(id, 60);
    if (!clean) throw new ParseError("missing design id");
    const data = this.#read();
    const before = data.designs.length;
    data.designs = data.designs.filter((d) => d.id !== clean);
    for (const [chatId, list] of Object.entries(data.shared)) {
      const next = list.filter((x) => x !== clean);
      if (next.length === 0) delete data.shared[chatId];
      else data.shared[chatId] = next;
    }
    if (data.designs.length !== before) this.#write(data);
    return data.designs.length !== before;
  }

  /** Grant or revoke permission for `chatId` to read a design from another session. */
  setPermission(chatId: string, designId: string, allow: boolean): boolean {
    const c = cleanStr(chatId, 80);
    const d = cleanStr(designId, 60);
    if (!c || !d) throw new ParseError("chatId and designId are required");
    const data = this.#read();
    if (!data.designs.some((x) => x.id === d)) throw new ParseError("design not found");
    const cur = new Set(data.shared[c] ?? []);
    if (allow) cur.add(d);
    else cur.delete(d);
    if (cur.size === 0) delete data.shared[c];
    else data.shared[c] = [...cur];
    this.#write(data);
    return allow;
  }
}
