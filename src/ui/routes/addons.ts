// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Bridge } from "../../addons/bridge.ts";
import { type Fetch, checkPaths, download, newestCommit, sourceOf } from "../../addons/github.ts";
import { type Manifest, MANIFEST, asksMore, originOf } from "../../addons/manifest.ts";
import { type Addon, type AddonModel, AddonStore, type Files, type Source, isAgreed, manifestOf } from "../../addons/store.ts";
import { AddonTools } from "../../addons/tools.ts";
import { ConfigError, ParseError, messageOf } from "../../errors.ts";
import { envLookup } from "../../exec.ts";
import { join, readTextOrNull, slash, walk } from "../../fsx.ts";
import { type Place, placeOf, placeOfHost } from "../../model/place.ts";
import { type Profile } from "../../model/profiles.ts";
import { type Json, isObject } from "../../parse.ts";
import { openProjectFolder } from "../../projects.ts";
import { isSecretName } from "../attachments.ts";
import type { ModelChoice } from "../chats.ts";
import { type Reply, type Request, bodyOf, errorReply, jsonReply, streamReply, textReply } from "../http.ts";
import { type FolderServer, serveFolder } from "../static-files.ts";
import type { Core, Routes } from "./core.ts";

/** What ships with VB Harness for add-ons: the file they talk through, a starter, an example, and words for an AI. */
export const KIT = slash(fileURLToPath(new URL("../../../addon-kit", import.meta.url)));
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; " +
  "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors http://127.0.0.1:* http://localhost:*; webrtc 'block'";
// A tool's frame has no origin, no page of the add-on and no way out: scripts of the add-on, in a worker, and that is all.
const TOOL_POLICY = "default-src 'none'; script-src {own}; worker-src blob:; connect-src {own}; form-action 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors http://127.0.0.1:* http://localhost:*; sandbox allow-scripts";
// Its own address is written out, as 'self' means nothing to a frame without an origin.
/** Looks like a key in a file that is about to be published. */
const KEY_LIKE = /\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[abpr]-)[A-Za-z0-9_-]{16,}|-{5}BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{16,}["']/i;
const STAGE_MS = 30 * 60_000;

export interface AddonRouteNeeds extends Pick<Core, "env" | "home" | "loaded" | "ready"> {
  fetcher: Fetch;
  nameOf: (choice: ModelChoice) => string;
  /** false for an assistant that can do more than answer */
  onlyAnswers: (profile: Profile) => boolean;
  choiceOf: (data: unknown) => ModelChoice | null;
}

/** Add-ons: the list, what comes in, and what an open one asks for. All of it on this computer only. */
export class AddonRoutes {
  readonly #p: AddonRouteNeeds;
  readonly #store: AddonStore;
  readonly #bridge: Bridge;
  readonly #open = new Map<string, Promise<FolderServer>>();
  readonly #frames = new Map<string, Promise<{ server: FolderServer; url: string }>>();
  /** what the add-ons offer to Chat and Agent */
  readonly tools: AddonTools;
  /** an add-on that was fetched and waits for the user's yes */
  #stage: { id: string; files: Files; source: Source; at: number } | null = null;
  readonly routes: Routes;

  constructor(needs: AddonRouteNeeds) {
    this.#p = needs;
    this.#store = new AddonStore(needs.home);
    this.#bridge = new Bridge({ store: this.#store, env: needs.env, fetcher: needs.fetcher, modelInfo: (c) => this.#modelInfo(c), model: async (c, signal) => {
      const info = this.#modelInfo(c);
      if (info === null) throw new ParseError(`the model of this add-on (${c.model}) is not set up any more: choose another one in its settings`);
      const author = await this.#p.ready().conversation.author({ model: c }, signal);
      return { ...info, room: author.room, ask: (messages, onText) => author.ask([...messages], onText) };
    } });
    this.tools = new AddonTools({ store: this.#store, bridge: this.#bridge, frame: (id) => this.#frameOf(id) });
    const RUN = "([0-9a-f]{32})";
    const portOf = (r: Request): string => /:(\d+)$/.exec(r.headers["host"] ?? "")?.[1] ?? "80";
    const here = (run: (r: Request, id: string) => Promise<Reply> | Reply) => (r: Request, [id = ""]: string[]) => (r.remote ? errorReply(403, "add-ons are only available on this computer") : run(r, id));
    const ONE = "([a-z][a-z0-9-]{1,39})";
    const at = (action: string): RegExp => new RegExp(`^/api/addons/${ONE}/${action}$`);
    this.routes = [
      ["GET", /^\/api\/addons$/, here(() => jsonReply({ addons: this.#store.list().map((a) => this.#view(a)), folder: this.#store.folder }))],
      ["POST", /^\/api\/addons\/look$/, here(async (r) => {
        const { from, isMine } = bodyOf(r);
        return jsonReply(await (typeof isMine === "string" ? this.#lookAtMine(String(from ?? ""), isMine) : this.#look(String(from ?? ""))));
      })],
      ["POST", /^\/api\/addons\/add$/, here((r) => jsonReply(this.#add(String(bodyOf(r)["stage"] ?? ""))))],
      ["POST", /^\/api\/addons\/make$/, here((r) => jsonReply(this.#make(bodyOf(r))))],
      ["POST", /^\/api\/addons\/folder$/, here(async () => {
        fs.mkdirSync(this.#store.folder, { recursive: true });
        await openProjectFolder(this.#store.folder, this.#p.env);
        return jsonReply({ ok: true });
      })],
      ["POST", new RegExp(`^/api/addon-tools/${RUN}/call$`), here(async (r, run) => {
        const { method, params } = bodyOf(r);
        return jsonReply({ result: await this.tools.call(run, String(method ?? ""), isObject(params) ? params : {}, portOf(r)) });
      })],
      ["POST", new RegExp(`^/api/addon-tools/${RUN}/end$`), here((r, run) => jsonReply({ taken: this.tools.end(run, bodyOf(r)) }))],
      ["GET", at("prompt"), here((_, id) => textReply(this.#prompt(id)))],
      ["GET", at("check"), here((_, id) => jsonReply(this.#check(id)))],
      ["POST", at("open"), here(async (_, id) => jsonReply(await this.#show(id)))],
      ["POST", at("agree"), here((r, id) => {
        const data = bodyOf(r);
        this.#store.agree(id, isObject(data["settings"]) ? data["settings"] : {}, this.#choice(data["model"]));
        return jsonReply(this.#view(this.#store.get(id)));
      })],
      ["POST", at("switch"), here(async (r, id) => {
        const on = bodyOf(r)["on"] === true;
        this.#store.get(id);
        this.#store.decide(id, { on });
        if (!on) await this.#shut(id);
        return jsonReply(this.#view(this.#store.get(id)));
      })],
      ["POST", at("update"), here(async (_, id) => jsonReply(await this.#newer(id)))],
      ["POST", at("published"), here((r, id) => {
        this.#store.get(id);
        this.#store.decide(id, { published: sourceOf(String(bodyOf(r)["address"] ?? "")).repo });
        return jsonReply(this.#view(this.#store.get(id)));
      })],
      ["POST", at("folder"), here(async (_, id) => {
        if (!this.#store.has(id)) throw new ConfigError(`no add-on ${JSON.stringify(id)}`);
        await openProjectFolder(join(this.#store.folder, id), this.#p.env);
        return jsonReply({ ok: true });
      })],
      ["POST", at("remove"), here(async (_, id) => {
        await this.#shut(id);
        this.#store.remove(id);
        return jsonReply({ removed: id });
      })],
      ["POST", at("call"), here(async (r, id) => {
        const { method, params } = bodyOf(r);
        return jsonReply({ result: await this.#bridge.call(id, String(method ?? ""), isObject(params) ? params : {}, portOf(r)) });
      })],
      ["POST", at("ask"), here((r, id) => {
        const params = bodyOf(r);
        return streamReply(async (events) => {
          const abort = new AbortController();
          const watch = setInterval(() => { if (events.closed) abort.abort(); }, 300); // the user stopped it, or closed the add-on
          try {
            events.event("done", { text: await this.#bridge.ask(id, params, abort.signal, (text) => events.event("piece", { text })) });
          } catch (error) {
            events.event("fault", { error: messageOf(error) });
          } finally {
            clearInterval(watch);
          }
        });
      })],
    ];
  }

  /** Stop showing every add-on. */
  async close(): Promise<void> { await Promise.all([...new Set([...this.#open.keys(), ...this.#frames.keys()])].map((id) => this.#shut(id))); }

  async #shut(id: string): Promise<void> {
    const server = this.#open.get(id);
    this.#open.delete(id);
    await (await server?.catch(() => undefined))?.stop();
    const frame = this.#frames.get(id);
    this.#frames.delete(id);
    await (await frame?.catch(() => undefined))?.server.stop();
  }

  // The frame has no origin, so its files are given to any page that knows the address: the secret in it is what keeps others out.
  async #frameOf(id: string): Promise<{ url: string }> {
    let frame = this.#frames.get(id);
    if (frame === undefined) {
      const secret = randomBytes(16).toString("hex");
      frame = serveFolder(this.#store.ready(id).dir, 0, { headers: { "Content-Security-Policy": TOOL_POLICY, "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": "*" }, extra: { "/vbh/": join(KIT, "vbh") }, secret })
        .then((server) => ({ server, url: `http://127.0.0.1:${server.port}/${secret}/vbh/tools-v1.html` }));
      this.#frames.set(id, frame);
      frame.catch(() => this.#frames.delete(id));
    }
    return { url: (await frame).url };
  }

  // Each add-on has an address of its own, so the browser keeps it apart from the app and from the other add-ons.
  async #show(id: string): Promise<Json> {
    const { manifest, dir } = this.#store.ready(id);
    let server = this.#open.get(id);
    if (server === undefined) {
      server = serveFolder(dir, 0, { headers: { "Content-Security-Policy": POLICY, "Referrer-Policy": "no-referrer" }, extra: { "/vbh/": join(KIT, "vbh") } });
      this.#open.set(id, server);
      server.catch(() => this.#open.delete(id));
    }
    return { url: `http://127.0.0.1:${(await server).port}/${manifest.page}`, addon: this.#view(this.#store.get(id)) };
  }

  #modelInfo(choice: AddonModel): { name: string; place: Place } | null {
    const profile = this.#p.loaded()?.config.profiles.get(choice.profile);
    return profile === undefined || !this.#p.onlyAnswers(profile) ? null : { name: this.#p.nameOf(choice), place: placeOf(profile, choice.model) };
  }

  // The user's choice is written down with its name, so a change in Settings never sends an add-on's data somewhere else.
  #choice(data: unknown): AddonModel | null {
    const choice = this.#p.choiceOf(data);
    if (choice === null) return null;
    if (choice.model === "auto" || this.#modelInfo(choice) === null) throw new ParseError("choose another model: this one can do more than answer");
    return { profile: choice.profile, model: choice.model };
  }

  #view(a: Addon | { id: string; dir: string; problem: string }): Json {
    if ("problem" in a) return { id: a.id, name: a.id, state: "broken", problem: a.problem, dir: a.dir };
    const { decisions: d } = a;
    return { ...this.#about(a.manifest, d.settings), dir: a.dir, on: d.on, state: isAgreed(a) ? "ready" : "ask", source: d.source, published: d.published,
      model: d.model, modelInfo: d.model === null ? null : this.#modelInfo(d.model) };
  }

  /** What the user is shown before they say yes, and in the settings. */
  #about(m: Manifest, values: Readonly<Record<string, string>>): Json {
    return { id: m.id, name: m.name, version: m.version, about: m.about, author: m.author, icon: m.icon, asks: {
      model: m.allow.model, addresses: m.allow.addresses.map((address) => ({ address, place: placeOfHost(new URL(address).hostname) })),
      tools: m.tools.map((t) => ({ name: t.name, about: t.about, readsByPost: t.readsByPost.map((r) => `${labelOf(m, r.to)}${r.path}`) })),
      settings: m.settings.map((s) => {
        const value = values[s.name] ?? "";
        return { ...s, value, ...(s.kind === "key" ? { isSet: value !== "" && Boolean(envLookup(this.#p.env, value)), goesTo: labelOf(m, s.to) } : {}) };
      }) } };
  }

  // --- from GitHub ---

  async #look(text: string): Promise<Json> {
    const from = sourceOf(text);
    return this.#staged({ ...from, commit: await newestCommit(from, this.#p.fetcher) });
  }

  /** Whether the user's own add-on arrived on GitHub, as others would get it. Nothing is kept. */
  async #lookAtMine(text: string, id: string): Promise<Json> {
    const from = sourceOf(text);
    const manifest = manifestOf(await download({ ...from, commit: await newestCommit(from, this.#p.fetcher) }, this.#p.fetcher));
    const mine = this.#store.get(id).manifest;
    if (manifest.id !== mine.id) throw new ParseError(`another add-on is there: ${manifest.name}`);
    if (manifest.version !== mine.version) throw new ParseError(`GitHub still has version ${manifest.version}, and yours is ${mine.version}`);
    return { addon: this.#about(manifest, {}) };
  }

  async #newer(id: string): Promise<Json> {
    const { decisions: { source } } = this.#store.get(id);
    if (source === null) throw new ParseError("this add-on was made here, so there is nothing to fetch");
    const commit = await newestCommit(source, this.#p.fetcher);
    return commit === source.commit ? { newest: true } : this.#staged({ ...source, commit }, id);
  }

  async #staged(source: Source, isFor?: string): Promise<Json> {
    const files = await download(source, this.#p.fetcher);
    const manifest = manifestOf(files);
    if (isFor !== undefined && manifest.id !== isFor) throw new ParseError(`the add-on changed its id to "${manifest.id}": add it as a new one`);
    const was = this.#store.has(manifest.id) ? this.#store.list().find((a) => a.id === manifest.id) : undefined;
    if (was !== undefined && (!("manifest" in was) || was.decisions.source?.repo !== source.repo)) {
      throw new ParseError(`you already have an add-on with the id "${manifest.id}", from somewhere else. Remove that one first.`);
    }
    this.#stage = { id: randomBytes(8).toString("hex"), files, source, at: Date.now() };
    return { stage: this.#stage.id, source, addon: this.#about(manifest, was?.decisions.settings ?? {}), was: was === undefined ? null : was.manifest.version,
      asksMore: was !== undefined && asksMore(was.decisions.agreed, manifest) };
  }

  #add(stage: string): Json {
    const s = this.#stage;
    if (s === null || s.id !== stage || Date.now() - s.at > STAGE_MS) throw new ParseError("that took too long: fetch it again");
    this.#stage = null;
    return this.#view(this.#store.put(s.files, s.source));
  }

  // --- made here ---

  #make(data: Json): Json {
    const from = data["example"] === true ? "example" : "starter";
    const dir = join(KIT, from);
    const files = new Map(walk(dir).map((f): [string, Uint8Array] => [f, fs.readFileSync(join(dir, f))]));
    if (from === "starter") {
      const name = String(data["name"] ?? "").replace(/[\p{Cc}\p{Cf}"\\<>&]+/gu, " ").replace(/\s+/g, " ").trim();
      if (name === "" || name.length > 40) throw new ParseError("give it a name of at most 40 characters");
      let id = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 36).replace(/-+$/, "");
      if (id.length < 2) id = "my-addon";
      for (let n = 2, base = id; this.#store.has(id); n += 1) id = `${base}-${n}`;
      for (const [f, bytes] of files) files.set(f, Buffer.from(Buffer.from(bytes).toString("utf8").replaceAll("{{NAME}}", name).replaceAll("{{ID}}", id)));
    }
    const { id } = manifestOf(files);
    if (this.#store.has(id)) throw new ParseError("you have this add-on already");
    return this.#view(this.#store.put(files, null));
  }

  /** The words for an AI that builds or changes this add-on. */
  #prompt(id: string): string {
    if (!this.#store.has(id)) throw new ConfigError(`no add-on ${JSON.stringify(id)}`);
    return fs.readFileSync(join(KIT, "PROMPT.md"), "utf8").replace(/^(?:<!--[^]*?-->\s*)+/, "").replaceAll("{{FOLDER}}", join(this.#store.folder, id));
  }

  /** Before the user publishes it: what would go out, and what should be put right first. */
  #check(id: string): Json {
    const { manifest, dir } = this.#store.get(id);
    const files = this.#store.filesOf(id);
    const fix: string[] = [];
    const missing = (what: string): void => void fix.push(`Write ${what} in ${MANIFEST}.`);
    if (manifest.about === "") missing(`one sentence as "about"`);
    if (manifest.author === "") missing(`your name as "author"`);
    if (!files.some((f) => /^readme\.md$/i.test(f))) fix.push("Add a README.md that says what it does.");
    try {
      checkPaths(files);
    } catch (error) {
      fix.push(messageOf(error));
    }
    for (const f of files) {
      const isText = /\.(?:json|js|mjs|html|css|md|txt|csv|ya?ml|toml)$/i.test(f);
      if (isSecretName(f) || (isText && KEY_LIKE.test(readTextOrNull(join(dir, f)) ?? ""))) fix.push(`${f} looks like it holds a key or a password. Take it out: anyone could read it.`);
    }
    // What is only right on this computer is not right for others.
    for (const a of manifest.allow.addresses) if (placeOfHost(new URL(originOf(a)).hostname) !== "online") fix.push(`${a} exists only on your network. Make it an "address" setting, so that others write their own.`);
    return { files, fix, ready: fix.length === 0, name: manifest.id, about: manifest.about };
  }
}

/** An address as the user knows it: by the label of its setting, or as it is. */
const labelOf = (m: Manifest, to: string): string => m.settings.find((s) => s.kind === "address" && s.name === to)?.label ?? to;
