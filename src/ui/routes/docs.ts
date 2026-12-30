// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../../errors.ts";
import { openProjectFolder } from "../../projects.ts";
import type { Documentation } from "../documentation.ts";
import { type Reply, type Request, bodyOf, errorReply, jsonReply, streamReply } from "../http.ts";
import type { Handler, Routes, Core } from "./core.ts";

export interface DocsRouteNeeds extends Pick<Core, "chats" | "env" | "ready"> {
  docs: Documentation;
}

/** Documentation: the shelf and its books. */
export class DocsRoutes {
  readonly #p: DocsRouteNeeds;
  readonly routes: Routes;

  constructor(needs: DocsRouteNeeds) {
    this.#p = needs;
    this.routes = this.#docsRoutes();
  }

  // Documentation is made on this computer only: a phone starts no downloads and no programs.
  #docsRoutes(): (readonly [method: string, path: RegExp, handler: Handler])[] {
    const here = (run: (r: Request, id: string) => Promise<Reply> | Reply) => (r: Request, [id = ""]: string[]) => (r.remote ? errorReply(403, "Documentation is only available on this computer") : run(r, id));
    const file = (type: string, bytes: Uint8Array, more: Record<string, string> = {}): Reply => ({ status: 200, headers: { "Content-Type": type, "Cache-Control": "no-store", ...more }, body: bytes });
    return [
      ["GET", /^\/api\/docs$/, here(() => jsonReply(this.#p.docs.state()))],
      ["POST", /^\/api\/docs$/, here(async (r) => {
        const data = bodyOf(r);
        const project = typeof data["project"] === "string" && data["project"] !== "" ? data["project"] : null;
        if (project !== null) this.#p.ready().projects.find(project);
        // What the user wrote themselves is a chat of its own: the book is written from what is said there.
        const about = project === null && typeof data["about"] === "string" ? data["about"].trim() : null;
        if (about === "") throw new ParseError("write what it is about");
        let chat = about === null ? String(data["chat"] ?? "") : "";
        if (chat === "" && project === null && about === null) throw new ParseError("choose a project first");
        if (chat === "") {
          chat = this.#p.chats.create().id;
          this.#p.chats.rename(chat, `Documentation${project === null ? "" : ` of ${project}`}`);
          if (about !== null) this.#p.chats.append(chat, { role: "user", content: about });
        }
        if (project === null && !this.#p.chats.get(chat).messages.some((m) => m.role === "user")) throw new ParseError("choose a project first");
        return jsonReply(await this.#p.docs.create(data, this.#p.chats.get(chat).id, project));
      })],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})$/, here((_, id) => jsonReply(this.#p.docs.get(id)))],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/events$/, here((_, id) => streamReply((events) => this.#p.docs.events(id, events)))],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/page$/, here((r, id) => jsonReply({ text: this.#p.docs.pageText(id, r.query["name"] ?? "") }))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/page$/, here(async (r, id) => jsonReply(await this.#p.docs.write(id, String(bodyOf(r)["name"]), bodyOf(r)["text"])))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/go$/, here((r, id) => jsonReply(this.#p.docs.goOn(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/stop$/, here((_, id) => jsonReply({ stopped: this.#p.docs.stop(id) }))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/style$/, here(async (r, id) => jsonReply(await this.#p.docs.restyle(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/open$/, here(async (r, id) => jsonReply(await this.#p.docs.open(id, bodyOf(r)["install"] === true)))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pdf$/, here(async (_, id) => {
        const { name, bytes } = await this.#p.docs.pdf(id);
        return file("application/pdf", bytes, { "X-File-Name": encodeURIComponent(name) });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/folder$/, here(async (_, id) => {
        await openProjectFolder(this.#p.docs.folder(id), this.#p.env);
        return jsonReply({ ok: true });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/delete$/, here(async (_, id) => {
        await this.#p.docs.delete(id);
        return jsonReply({ deleted: id });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pictures$/, here(async (r, id) => jsonReply(await this.#p.docs.addPicture(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pictures\/change$/, here(async (r, id) => {
        const data = bodyOf(r);
        const name = String(data["name"] ?? "");
        return jsonReply(data["remove"] === true ? await this.#p.docs.removePicture(id, name) : this.#p.docs.describePicture(id, name, data["alt"]));
      })],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/picture$/, here((r, id) => {
        const { type, bytes } = this.#p.docs.picture(id, r.query["name"] ?? "");
        return file(type, bytes, { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      })],
    ];
  }
}
