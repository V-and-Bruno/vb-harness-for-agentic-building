// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Fetch } from "../addons/github.ts";
import { type Config, loadConfig } from "../config.ts";
import { demoEnv } from "../demo.ts";
import { ConfigError, GitError, ModelUnavailableError, ParseError, PathError } from "../errors.ts";
import { type Env, envLookup, resolveExecutable } from "../exec.ts";
import { absolute, basename, dirname, isDir, isFile, join, realpath, slash } from "../fsx.ts";
import { gateEnv } from "../gates/env.ts";
import { AnyStream, Gateway } from "../model/gateway.ts";
import { Http, type HttpLike, isOk } from "../model/http.ts";
import { type Place, placeOf } from "../model/place.ts";
import type { Profile } from "../model/profiles.ts";
import { Probe } from "../model/probe.ts";
import { Stream } from "../model/stream.ts";
import { currentMode } from "../modes.ts";
import * as parse from "../parse.ts";
import type { Json } from "../parse.ts";
import type { Pipeline } from "../pipeline.ts";
import { Projects } from "../projects.ts";
import { ProgressBook } from "../progress.ts";
import { Assistants, toolOf } from "../providers/assistants.ts";
import type { DetectOptions } from "../providers/detect.ts";
import { Git } from "../repo/git.ts";
import { topLevel } from "../repo/worktree.ts";
import { Skills } from "../skills.ts";
import { Notepad, NotepadDesk, renamedList } from "../taskmaster.ts";
import { type Trusted, TrustList } from "../trust.ts";
import { REASON_TEXT } from "../state/reasons.ts";
import { VERSION } from "../version.ts";
import { loadLook, lookCss, saveLook } from "./appearance.ts";
import { Carrier } from "./carrier.ts";
import { CARES } from "./changes.ts";
import { Documentation } from "./documentation.ts";
import { type FolderPlace, MAX_FOLDERS, openable } from "./folders.ts";
import { NamedFiles } from "./named-files.ts";
import { parseAttachments, roomForFiles } from "./attachments.ts";
import { Builds } from "./builds.ts";
import { ChatTools } from "./chat-tools.ts";
import { type Chat, type ChatSummary, Chats, type ModelChoice } from "./chats.ts";
import { MODEL_ID, configForChoice, parseModelChoice } from "./model-choice.ts";
import { Conversation, checkImages } from "./conversation.ts";
import { DesignDirections } from "./design.ts";
import { DesignStore } from "./design-store.ts";
import { keepBranch } from "./keep.ts";
import { Reminding } from "./reminding.ts";
import { Suggestions } from "./suggestions.ts";
import { type Reply, type Request, bodyOf, errorReply, jsonReply, streamReply, textReply } from "./http.ts";
import { RELEASE_API, updateGitCheckout, updateView } from "./update.ts";
import { Previews } from "./previews.ts";
import { Publisher, type PublishRunner } from "./publish.ts";
import { AddonRoutes } from "./routes/addons.ts";
import { ConnectionRoutes } from "./routes/connections.ts";
import { type Core, type Loaded, type Routes, modeList } from "./routes/core.ts";
import { DesignRoutes } from "./routes/design.ts";
import { DocsRoutes } from "./routes/docs.ts";
import { ImportRoutes } from "./routes/imports.ts";
import { ModelRoutes } from "./routes/models.ts";
import { PreviewRoutes } from "./routes/previews.ts";
import { ProgressRoutes } from "./routes/progress.ts";
import { ProjectRoutes } from "./routes/projects.ts";
import { RunRoutes } from "./routes/runs.ts";
import { PUBLIC_DIR, page } from "./server.ts";

const SCRIPT = "text/javascript; charset=utf-8";
// What other sessions start to reach Taskmaster.
const PROGRAM = slash(fileURLToPath(new URL("../cli/main.ts", import.meta.url)));
/** The folder VB Harness runs from. */
const INSTALLED = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");
const TYPES: Record<string, string> = { css: "text/css; charset=utf-8", js: SCRIPT, woff2: "font/woff2", svg: "image/svg+xml", png: "image/png", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8" };
const STATIC = /^\/(?:[a-z][a-z-]*|js\/[a-z][a-z-]*|fonts\/[A-Za-z][A-Za-z-]*)\.(css|js|woff2|svg|png|webmanifest|txt)$/;
const NO_MODEL = "set up a model provider first (Settings)";

export interface AppOptions {
  /** config.json; chats/, runs/ and .cache/ live next to it */
  configPath: string;
  /** put in the page, for POST requests */
  token: string;
  env: Env;
  /** the demo passes its own env */
  pipelineFor: (config: Config, home: string, env: Env) => Pipeline;
  http?: HttpLike;
  /** where to look for providers, instead of the defaults */
  detect?: Pick<DetectOptions, "clis" | "urls">;
  /** describes the assistants, instead of assistants.json */
  assistantsFile?: string;
  /** test hook for running `vbs deploy --json` */
  publishRunner?: PublishRunner;
  /** how add-ons are fetched and reach their addresses, instead of the real network */
  fetcher?: Fetch;
  /** the time, for reminders */
  now?: () => Date;
  /** test hook for the installation folder checked/updated by /api/update */
  installDir?: string;
}

/**
 * The app's routes (DESIGN.md 11.3). The server has already checked Host, token and Origin (I15). Every action follows a
 * user's click or keypress, or the time of a reminder the user set; nothing a model writes can start one. No route runs an arbitrary command: provider actions,
 * setup fixes and previews are fixed lists or come from the config.
 */
export class App {
  readonly #o: AppOptions;
  readonly #file: string;
  readonly #home: string;
  readonly #http: HttpLike;
  readonly #chats: Chats;
  readonly #assistants: Assistants;
  readonly #skills: Skills;
  readonly #progress: ProgressBook;
  readonly #notepad: Notepad;
  readonly #trust: TrustList;
  /** the user's reminders; they come once start() was called */
  readonly reminding: Reminding;
  readonly #builds: Builds;
  /** the demo has its own folder and config, so the user's config and runs are never touched */
  readonly #demos: Builds;
  readonly #previews = new Previews();
  readonly #docs: Documentation;
  readonly #carrier: Carrier;
  readonly #publisher: Publisher;
  readonly #designStore: DesignStore;
  readonly #static = new Map<string, { at: number; body: Buffer; etag: string }>();
  #loaded: Loaded | null = null;
  #updateCache: { at: number; ttl: number; result: Json } | null = null;
  readonly #files: NamedFiles;
  #missingTools: string[] | null = null;

  // The areas of the app. Each names what it needs in its own file, and gets no more.
  readonly #models: ModelRoutes;
  readonly #connectionRoutes: ConnectionRoutes;
  readonly #addons: AddonRoutes;
  readonly #runs: RunRoutes;
  readonly #previewRoutes: PreviewRoutes;
  readonly #routes: Routes;

  // Chats, the page itself and what the guardrail tests watch here: Keep, Update, installing an assistant, Agent's changes and Taskmaster.
  readonly #own: Routes = [
    ["GET", /^\/$/, () => this.#index()],
    ["GET", /^\/theme\.css$/, () => textReply(lookCss(loadLook(this.#home)), TYPES["css"])],
    ["GET", /^\/api\/state$/, async (r) => jsonReply(await this.#state(r.remote, r.query["fast"] === "1"))],
    ["GET", /^\/api\/update$/, async (r) => jsonReply(r.remote ? { current: VERSION, latest: null, available: false } : await this.#updateCheck(r.query["refresh"] === "1"))],
    ["POST", /^\/api\/update$/, async (r) => (r.remote ? errorReply(403, "updates are only available on this computer") : jsonReply(await this.#applyUpdate(bodyOf(r))))],
    ["GET", /^\/api\/context$/, async (r) => jsonReply(await this.#usage(r.query))],
    ["GET", /^\/api\/abilities$/, async (r) => jsonReply(await this.#abilities(r.query))],
    ["GET", /^\/api\/appearance$/, () => jsonReply(loadLook(this.#home))],
    ["POST", /^\/api\/appearance$/, (r) => jsonReply(saveLook(this.#home, bodyOf(r)))],

    ["GET", /^\/api\/chats$/, (r) => jsonReply(this.#chatList(r.remote))],
    ["POST", /^\/api\/chats$/, (r) => jsonReply(this.#chats.create(this.#modelChoice(bodyOf(r)["model"])))],
    ["GET", /^\/api\/chats\/([\w-]+)$/, (_, [id]) => jsonReply(this.#chats.get(id))],
    ["POST", /^\/api\/chats\/([\w-]+)\/(rename|delete|archive|model|send|compact|clear)$/, (r, [id = "", action]) => this.#chatAction(id, action, bodyOf(r), r.remote)],
    ["GET", /^\/api\/streams\/([0-9a-f]{16})$/, (r, [id = ""]) => streamReply(async (events) =>
      this.#loaded === null ? events.event("error", { error: "no model is set up" }) : this.#loaded.conversation.run(id, events, r.remote))],
    ["POST", /^\/api\/streams\/([0-9a-f]{16})\/stop$/, (_, [id = ""]) => jsonReply({ stopped: this.#loaded?.conversation.stop(id) ?? false })],

    ["GET", /^\/api\/agent\/folders$/, (r) => (r.remote ? errorReply(403, "Agent is only available on this computer") : jsonReply({ folders: this.#usualFolders() }))],
    ["POST", /^\/api\/agent\/commands\/([0-9a-f]{16})$/, (r, [id = ""]) => (r.remote ? errorReply(403, "Agent is only available on this computer") : jsonReply({ taken: this.#ready().conversation.answerCommand(id, bodyOf(r)["allow"] === true) }))],
    ["GET", /^\/api\/agent\/changes\/([0-9a-f]{16})$/, (r, [id = ""]) => {
      if (r.remote) return errorReply(403, "Agent is only available on this computer");
      return jsonReply(r.query["step"] === undefined ? { ...this.#carrier.get(id) } : this.#carrier.texts(id, Number(r.query["step"])));
    }],
    ["POST", /^\/api\/agent\/changes\/([0-9a-f]{16})\/(do|undo|drop|forget)$/, async (r, [id = "", what]) => {
      if (r.remote) return errorReply(403, "Agent is only available on this computer");
      const c = this.#carrier;
      return jsonReply({ ...await (what === "do" ? c.carryOut(id, listOf(bodyOf(r)["steps"]).map(Number)) : what === "undo" ? c.undo(id) : what === "drop" ? c.drop(id) : c.forget(id)) });
    }],
    ["POST", /^\/api\/agent\/folder$/, (r) => {
      if (r.remote) return errorReply(403, "Agent is only available on this computer");
      const path = openable(String(bodyOf(r)["path"] ?? ""), this.#folderPlace());
      return jsonReply({ name: basename(path), path });
    }],
    ["POST", /^\/api\/files\/find$/, (r) => (r.remote ? errorReply(403, "files are only available on this computer") : jsonReply(this.#files.find(String(bodyOf(r)["text"] ?? ""))))],
    ["POST", /^\/api\/files\/open$/, (r) => {
      if (r.remote) return errorReply(403, "files are only available on this computer");
      return { status: 200, headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }, body: this.#files.open(String(bodyOf(r)["id"] ?? "")).bytes };
    }],
    ["POST", /^\/api\/suggest$/, async (r) => jsonReply({ text: await this.#suggest(bodyOf(r)) })],

    ["POST", /^\/api\/runs\/([\w-]+)\/keep$/, async (r, [id = ""]) => (r.remote ? errorReply(403, "keeping changes is only available on this computer") : jsonReply(await this.#keepRun(id, bodyOf(r))))],

    ["POST", /^\/api\/assistants\/install$/, async (r) => (r.remote ? errorReply(403, "installing assistants is only available on this computer") : jsonReply(await this.#installAssistant(bodyOf(r))))],
    ["GET", /^\/api\/taskmaster$/, () => jsonReply({ text: this.#notepad.text(), version: this.#notepad.version(), waiting: this.#notepad.waiting(), changes: this.#notepad.changes(), trusted: this.#trust.list(this.#loaded?.config.profiles ?? new Map(), this.#defaultTrusted()), command: `node "${PROGRAM}" taskmaster --config "${this.#file}"` })],
    ["POST", /^\/api\/taskmaster$/, (r) => {
      const before = this.#notepad.text();
      const version = this.#notepad.save(bodyOf(r)["text"], bodyOf(r)["version"]);
      const renamed = renamedList(before, this.#notepad.text());
      if (renamed !== null) this.#chats.renameTasks(renamed);
      return jsonReply({ version });
    }],
    ["POST", /^\/api\/chats\/([\w-]+)\/tasks$/, (r, [id]) => {
      if (r.remote) return errorReply(403, "Taskmaster is only available on this computer");
      this.#chats.setTasks(id, bodyOf(r)["list"]);
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/taskmaster\/([0-9a-f]{12})\/(approve|decline)$/, (r, [id = "", answer]) => {
      this.#notepad.answer(id, answer === "approve", String(bodyOf(r)["seen"] ?? ""));
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/taskmaster\/([0-9a-f]{12})\/undo$/, (_, [id = ""]) => {
      this.#notepad.undo(id);
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/taskmaster\/seen$/, (r) => {
      this.#notepad.putAway(parse.array(bodyOf(r)["ids"], "ids"));
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/taskmaster\/trust$/, (r) => jsonReply(this.#setTrust(bodyOf(r)))],
    ["GET", /^\/api\/reminders$/, () => jsonReply(this.reminding.view())],
    ["POST", /^\/api\/reminders$/, (r) => {
      const data = bodyOf(r);
      return jsonReply(this.reminding.save(data["id"] == null ? null : String(data["id"]), { ...data, model: this.#modelChoice(data["model"]) }));
    }],
    ["POST", /^\/api\/reminders\/([0-9a-f]{12})\/(pause|resume|delete|seen|run|tell)$/, (_, [id = "", action]) => jsonReply(this.#remind(id, action))],

  ];

  /** @throws ConfigError, ParseError when there is a config and it is not valid */
  constructor(options: AppOptions) {
    this.#o = options;
    this.#file = absolute(options.configPath);
    this.#home = dirname(this.#file);
    this.#assistants = new Assistants({ env: options.env, dir: join(this.#home, ".cache"), ...(options.assistantsFile === undefined ? {} : { file: options.assistantsFile }) });
    this.#http = new Gateway(options.http ?? new Http(), this.#assistants);
    this.#skills = new Skills(this.#home, options.env);
    this.#files = new NamedFiles(options.env);
    this.#progress = new ProgressBook(this.#home);
    this.#notepad = new Notepad(this.#home);
    this.#trust = new TrustList(this.#home);
    this.#carrier = new Carrier(this.#home, this.#folderPlace());
    this.#docs = new Documentation({ home: this.#home, env: gateEnv(options.env), author: (chat, signal) => this.#ready().conversation.author(this.#chats.list().some((c) => c.id === chat) ? this.#chats.get(chat) : { model: null }, signal), copy: (name) => this.#previewRoutes.readingCopy(name),
      // A book outlives its chat, and the harness's own book never had one.
      talk: (chat) => (this.#chats.list().some((c) => c.id === chat) ? this.#chats.get(chat).messages : []).flatMap((m) => (m.role === "user" || m.role === "assistant" ? [`${m.role === "user" ? "User" : "Model"}: ${m.content}`] : [])).join("\n\n").slice(-40_000) });
    this.#publisher = new Publisher(options.publishRunner);
    this.#designStore = new DesignStore(this.#home);
    this.#chats = new Chats(join(this.#home, "chats"));
    const pipeline = (choice?: ModelChoice | null): Pipeline => options.pipelineFor(configForChoice(this.#ready().config, choice), this.#home, options.env);
    this.#builds = new Builds({ runsDir: join(this.#home, "runs"), pipeline, extras: (run) => this.#runs.runExtras(run) });
    this.#demos = new Builds({ runsDir: join(this.#demoDir, "runs"), pipeline: () => options.pipelineFor(loadConfig(join(this.#demoDir, "config.json"), options.env), this.#demoDir, demoEnv(options.env)) });
    this.reminding = new Reminding({ home: this.#home, chats: this.#chats, assistants: this.#assistants, now: options.now ?? (() => new Date()), loaded: () => (this.#loaded === null ? null : { profiles: this.#loaded.config.profiles, conversation: this.#loaded.conversation }) });
    const core: Core = { home: this.#home, file: this.#file, env: options.env, http: this.#http, chats: this.#chats, builds: this.#builds, demos: this.#demos,
      loaded: () => this.#loaded, ready: () => this.#ready(), load: () => this.#load(), buildsOf: (id) => this.#buildsOf(id) };
    const [assistants, previews] = [this.#assistants, this.#previews];
    const projects = new ProjectRoutes(core);
    this.#models = new ModelRoutes({ ...core, assistants, detect: options.detect, onlyAnswers: (profile) => this.#onlyAnswers(profile) });
    this.#connectionRoutes = new ConnectionRoutes({ ...core, assistants, skills: this.#skills, nameOf: (choice) => this.#nameOf(choice) });
    this.#addons = new AddonRoutes({ ...core, fetcher: options.fetcher ?? fetch, nameOf: (choice) => this.#nameOf(choice), onlyAnswers: (profile) => this.#onlyAnswers(profile), choiceOf: (data) => this.#modelChoice(data) });
    this.#runs = new RunRoutes({ ...core, demoDir: this.#demoDir, pipelineFor: options.pipelineFor, applyFix: (fixes, path, data) => projects.applyFix(fixes, path, data) });
    this.#previewRoutes = new PreviewRoutes({ ...core, previews, publisher: this.#publisher, isKept: (repo, branch) => this.#runs.isKept(repo, branch) });
    const design = new DesignRoutes({ ...core, previews, directions: new DesignDirections(this.#home), designStore: this.#designStore,
      changes: (id, writing) => this.#runs.changes(id, writing), buildContext: (builds) => this.#runs.buildContext(builds) });
    const progress = new ProgressRoutes({ ...core, taskText: () => this.#notepad.text(), progress: this.#progress, pageOf: (id) => this.#runs.pageOf(id), statusOf: (chat, builds) => this.#statusOf(chat, builds) });
    this.#routes = [this.#own, new DocsRoutes({ ...core, docs: this.#docs }).routes, this.#runs.routes, this.#previewRoutes.routes, design.routes, this.#models.routes, new ImportRoutes({ ...core, assistants }).routes,
      this.#connectionRoutes.routes, this.#addons.routes, progress.routes, projects.routes].flat();
    this.#load();
  }

  /** "system", "dark" or "light" */
  get look(): string { return loadLook(this.#home).mode; }

  async call(request: Request): Promise<Reply> {
    try {
      // Like the Taskmaster page it was written from, a reminder's chat stays on this computer.
      const chat = /^\/api\/chats\/([\w-]+)/.exec(request.path)?.[1] ?? request.query["chat"] ?? "";
      if (request.remote && this.#chats.summaryOf(chat)?.reminder !== undefined) return errorReply(403, "a reminder's chat can be opened only on the computer running the harness");
      for (const [method, path, handler] of this.#routes) {
        const match = method === request.method ? path.exec(request.path) : null;
        if (match !== null) return await handler(request, match.slice(1));
      }
      return request.method === "GET" && STATIC.test(request.path) ? this.#asset(request) : errorReply(404, "not found");
    } catch (error) {
      if (error instanceof ConfigError) return errorReply(error.message.startsWith("no ") ? 404 : 400, error.message);
      if (error instanceof ParseError || error instanceof GitError || error instanceof PathError) return errorReply(400, error.message);
      if (error instanceof ModelUnavailableError) return errorReply(503, error.message);
      throw error;
    }
  }

  /** Stop what the app started that outlives a request. */
  async close(): Promise<void> {
    await Promise.all([this.#publisher.stopAll(), this.#previews.stopAll(), this.#docs.stopAll(), this.#addons.close(), this.reminding.stop()]);
  }

  // --- the page and its state ---

  // The page, with the token and the look filled in, so it opens in its colours without a flash. Both come from fixed
  // sets, never from a request.
  #index(): Reply {
    return textReply(page("index.html").replace("{{TOKEN}}", this.#o.token).replace("{{MODE}}", this.look).replace("{{MASCOT}}", loadLook(this.#home).mascot ? "on" : "off"), "text/html; charset=utf-8");
  }

  #asset({ path, headers }: Request): Reply {
    const full = `${PUBLIC_DIR}${path.slice(1)}`;
    const at = fs.statSync(full, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined) return errorReply(404, "not found");
    let entry = this.#static.get(path);
    if (entry?.at !== at) {
      const body = fs.readFileSync(full);
      entry = { at, body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"` };
      this.#static.set(path, entry);
    }
    const type = TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream";
    const common = { ETag: entry.etag, "Cache-Control": type === "font/woff2" ? "public, max-age=31536000, immutable" : "no-cache" };
    const known = (headers["if-none-match"] ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
    return known.includes(entry.etag) ? { status: 304, headers: common, body: "" } : { status: 200, headers: { ...common, "Content-Type": type }, body: entry.body };
  }

  async #state(remote = false, fast = false): Promise<Json> {
    this.#missingTools ??= ["git", "npm"].filter((tool) => resolveExecutable(tool, { path: envLookup(this.#o.env, "PATH"), pathext: envLookup(this.#o.env, "PATHEXT") }) === null);
    return { version: VERSION, ...(remote ? {} : { runtime: { node: process.version, platform: process.platform }, configPath: this.#file }), configured: this.#loaded !== null, suggests: this.#loaded?.config.chat.suggest === true && this.#loaded.suggestions.model(null) !== null, android: process.platform === "android", chats: this.#chatList(remote), models: await this.#models.modelList(fast),
      reasons: Object.fromEntries(REASON_TEXT), appearance: loadLook(this.#home), mode: this.#models.rawConfig() === null ? null : currentMode(this.#models.rawConfig() ?? {}), efforts: modeList(), probe: this.#models.probing, assistants: this.#connectionRoutes.connected(), assistantNames: [...this.#assistants.all.values()].map((a) => a.label), skills: this.#skills.list().map(({ name, description }) => ({ name, description })),
      mcp: [...(this.#loaded?.config.mcp.values() ?? [])].map(({ name, on, url, tools }) => ({ name, on, ...(remote ? {} : { url }), tools })),
      missing: this.#missingTools };
  }

  // --- chats of other apps ---

  // An assistant that can run commands by itself gets neither a reminder nor the page, unless auto-trusted in assistants.json.
  #onlyAnswers(profile: Profile): boolean {
    const tool = toolOf(profile.baseUrl);
    return tool === null || this.#assistants.get(tool).onlyAnswers;
  }

  #autoTrusts(profile: Profile, model: string | null): boolean {
    const tool = toolOf(profile.baseUrl);
    if (tool === null) return false;
    const list = this.#assistants.get(tool).autoTrust;
    return list.includes("*") || (model !== null && list.includes(model));
  }

  #defaultTrusted(): Trusted[] {
    const profiles = this.#loaded?.config.profiles;
    if (profiles === undefined) return [];
    return [...profiles.values()].flatMap((p): Trusted[] => {
      const tool = toolOf(p.baseUrl);
      const list = tool === null ? [] : this.#assistants.get(tool).autoTrust;
      if (list.includes("*")) return [{ profile: p.name, model: null }];
      return list.map((model) => ({ profile: p.name, model }));
    });
  }

  // The user ticked a provider or one of its models, or took the tick away.
  #setTrust(data: Json): Json {
    const profile = this.#ready().config.profiles.get(String(data["profile"]));
    const model = data["model"] == null ? null : String(data["model"]);
    if (profile === undefined || (model !== null && (!MODEL_ID.test(model) || model === "auto"))) throw new ParseError("choose a configured model");
    const auto = this.#autoTrusts(profile, model);
    if (!this.#onlyAnswers(profile) && !auto) throw new ParseError("this assistant cannot be trusted with the page: it could run commands by itself");
    this.#trust.set(profile, model, data["on"] === true, data["online"] === true, auto);
    return { trusted: this.#trust.list(this.#ready().config.profiles, this.#defaultTrusted()) };
  }

  #remind(id: string, action: string | undefined): Json {
    if (action === "run") return { chat: this.reminding.run(id) };
    if (action === "tell") return { show: this.reminding.tell(id) };
    if (action === "delete") this.reminding.delete(id);
    else if (action === "seen") this.reminding.seen(id);
    else this.reminding.pause(id, action === "pause");
    return { ok: true };
  }

  // --- chats ---

  // Each with the status of its latest build, so the list shows which chat is building or waits for an answer.
  #chatList(remote = false): (ChatSummary & { runStatus?: string | null })[] {
    return this.#chats.list().filter((c) => !remote || c.reminder === undefined).map((c) => (c.run === undefined ? c : { ...c, runStatus: this.#statusOf(c, this.#buildsOf(c.run)) }));
  }

  async #chatAction(id: string, action: string | undefined, data: Json, remote = false): Promise<Reply> {
    this.#loaded?.suggestions.stop();
    if (this.reminding.isWriting(id)) return errorReply(409, "a reminder is being written here: wait until it is finished");
    if (action === "send" && this.#chats.summaryOf(id)?.reminder !== undefined && (data["mode"] === "build" || "reads" in data)) throw new ParseError("this chat belongs to a reminder: it can only talk about your Taskmaster page. Start a new chat for other work");
    if (action === "delete" || action === "clear") {
      if (this.#carrier.keeps(id)) throw new ConfigError("Agent moved files of yours to its bin in this chat: undo that first, or delete them for good on the card in the chat");
      const run = this.#chats.summaryOf(id)?.run;
      if (run !== undefined && this.#buildsOf(run).isGoing(run)) return errorReply(409, `this chat's build is still going: stop it first, then ${action} the chat`);
      if (action === "clear") return jsonReply(this.#chats.clear(id));
      this.#chats.delete(id);
      return jsonReply({ deleted: id });
    }
    if (action === "rename") return jsonReply(this.#chats.rename(id, data["title"]));
    if (action === "archive") return jsonReply(this.#chats.setArchived(id, data["archived"] !== false));
    if (action === "compact") return jsonReply(await this.#ready().conversation.compact(id));
    if (action === "model") return jsonReply(this.#switchModel(id, data));
    if (data["mode"] === "agent") return await this.#sendAgent(id, data, remote);
    return data["mode"] === "build" ? this.#sendBuild(id, data) : this.#sendChat(id, data);
  }

  // A question the user answered with another message waits for nobody.
  #statusOf({ run = "", said }: ChatSummary, builds: Builds): string | null {
    const status = builds.status(run);
    return status === "waiting" && said !== undefined && Date.parse(said) >= builds.askedAt(run) ? "skipped" : status;
  }

  #switchModel(id: string, data: Json): Chat {
    const choice = this.#modelChoice(data);
    if (choice === null) throw new ParseError("choose a configured model");
    const chat = this.#chats.get(id);
    if (chat.reminder !== undefined) this.reminding.choose(chat, choice, data["online"] === true);
    return this.#chats.update(id, (c) => {
      const isNew = c.model?.profile !== choice.profile || c.model.model !== choice.model;
      if (c.model !== null && isNew && c.messages.length > 0) c.messages.push({ role: "note", content: `Handed over from ${this.#nameOf(c.model)} to ${this.#nameOf(choice)}, with the whole conversation` });
      c.model = choice;
    });
  }

  async #sendBuild(id: string, data: Json): Promise<Reply> {
    if (listOf(data["images"]).length > 0) throw new ParseError("pictures go to Chat: ask for a description there, then build from it");
    if (listOf(data["files"]).length > 0) throw new ParseError("files go to Chat (read-only): inspect them there, then build from a summary");
    const text = String(data["text"] ?? "");
    if (text.trim() === "") throw new ParseError("the message is empty");
    const chat = this.#chats.get(id);
    const { projects } = this.#ready();
    const project = projects.find(String(data["project"] ?? ""));
    const { error } = await projects.status(project.path, project.name);
    if (error !== null) throw new ParseError(`${project.name}: ${error}`);
    const choice = this.#modelChoice(data["model"]) ?? chat.model;
    // Words written right under a build's question may well be the answer to it.
    const asked = chat.messages.findLast((m) => m.role !== "note");
    const run = this.#builds.start(asked?.role === "build" ? this.#buildsOf(asked.runId ?? "").withQuestion(asked.runId ?? "", text) : text, project.path, choice);
    this.#chats.append(id, { role: "user", content: text, mode: "build" });
    this.#chats.append(id, { role: "build", runId: run, project: project.name });
    return jsonReply({ run });
  }

  async #abilities(query: Request["query"]): Promise<{ images: boolean; tools: boolean }> {
    const { images = false, tools = false } = await this.#loaded?.conversation.abilities(this.#modelChoice(query)) ?? {};
    return { images, tools };
  }

  async #sendChat(id: string, data: Json): Promise<Reply> {
    const text = String(data["text"] ?? "");
    const given = checkImages(data["images"]);
    if (text.trim() === "" && given.length === 0 && listOf(data["files"]).length === 0) throw new ParseError("the message is empty");
    const { conversation, projects } = this.#ready();
    const { model } = this.#chats.get(id);
    const wanted = String(data["reads"] ?? "").trim();
    const reads = wanted === "" ? null : projects.find(wanted).name;
    const can = given.length > 0 || reads !== null || listOf(data["files"]).length > 0 ? await conversation.abilities(model) : { images: false, tools: false, contextTokens: null };
    if (reads !== null && !can.tools) throw new ParseError("this model cannot look things up: it does not call tools");
    if (given.length > 0 && !can.images) throw new ParseError("this model cannot see pictures");
    const { files, images: taken } = parseAttachments(data["files"], { seesImages: can.images, checkImages, room: roomForFiles(can.contextTokens) });
    const images = checkImages([...given, ...taken]);
    const design = await conversation.design(text);
    const named = /^\/([\w-]+)(?=\s|$)/.exec(text.trim())?.[1];
    const skill = named !== undefined && this.#skills.read(named) !== null ? { skill: named } : {};
    this.#chats.append(id, { role: "user", content: text, mode: "chat", ...skill, ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}), ...(reads === null ? {} : { reads }), ...design });
    conversation.stopChat(id);
    return jsonReply({ stream: conversation.prepare(id) });
  }

  #folderPlace(): FolderPlace { return { env: this.#o.env, own: this.#home }; }

  // The user chose these folders and pressed Send. The line under the box says when what is read there leaves this computer (I16).
  async #sendAgent(id: string, data: Json, remote: boolean): Promise<Reply> {
    if (remote) return errorReply(403, "Agent is only available on this computer");
    const text = String(data["text"] ?? "");
    if (text.trim() === "") throw new ParseError("the message is empty");
    const { conversation } = this.#ready();
    if (this.#chats.get(id).reminder !== undefined) throw new ParseError("this chat belongs to a reminder");
    const paths = listOf(data["folders"]).map(String);
    if (paths.length === 0) throw new ParseError("open a folder first");
    if (paths.length > MAX_FOLDERS) throw new ParseError(`at most ${MAX_FOLDERS} folders at a time`);
    const folders = [...new Set(paths.map((p) => openable(p, this.#folderPlace())))];
    const before = this.#chats.get(id);
    const { profile, model } = await conversation.answersWith(before);
    const { key, place } = this.#agentModel(profile, model);
    // A yes counts for these folders and this model: another folder or model asks again.
    const known = folders.every((f) => before.agent?.folders.includes(f)) ? before.agent?.agreed ?? [] : [];
    if (place !== "here" && !known.includes(key) && data["agreed"] !== true) return errorReply(409, "say first that these files may be sent to this model");
    this.#chats.update(id, (c) => { c.agent = { folders, care: CARES.find((c) => c === data["care"]) ?? "balanced", agreed: place === "here" ? known : [...new Set([...known, key])] }; });
    this.#chats.append(id, { role: "user", content: text, mode: "agent" });
    conversation.stopChat(id);
    return jsonReply({ stream: conversation.prepare(id) });
  }

  #agentModel(profile: Profile, model: string): { key: string; place: Place } {
    if (!this.#onlyAnswers(profile)) throw new ParseError("this assistant cannot be used for Agent: it could run commands by itself");
    return { key: `${profile.name} · ${model}`, place: placeOf(profile, model) };
  }

  // Checked again when the reply starts, with the model that really answers: it may have been changed since.
  #agentGuard(chat: Chat, profile: Profile, model: string): void {
    const { key, place } = this.#agentModel(profile, model);
    if (place !== "here" && !(chat.agent?.agreed ?? []).includes(key)) throw new ConfigError("these files may not be sent to this model yet: send your message again");
  }

  /** The folders the page offers first. */
  #usualFolders(): { name: string; path: string }[] {
    const home = envLookup(this.#o.env, "USERPROFILE") ?? envLookup(this.#o.env, "HOME");
    if (home === undefined || home === "") return [];
    return ["Downloads", "Documents", "Desktop"].flatMap((name) => {
      const path = [join(home, name), join(home, "OneDrive", name)].find(isDir);
      return path === undefined ? [] : [{ name, path }];
    });
  }

  // Never while a build runs: a guess must not slow down the model that is working.
  async #suggest(data: Json): Promise<string> {
    if (this.#loaded === null || this.#builds.isBusy) return "";
    const id = String(data["chat"] ?? "");
    return this.#loaded.suggestions.next(String(data["text"] ?? "").slice(-4000), id === "" ? null : this.#chats.get(id), this.#modelChoice(data["model"]), data["mode"] === "build");
  }

  async #usage(query: Request["query"]): Promise<{ used: number; total: number | null }> {
    const id = query["chat"] ?? "";
    const chat = this.#chats.summaryOf(id) === null ? null : this.#chats.get(id);
    return await this.#loaded?.conversation.usage(chat, this.#modelChoice(query)) ?? { used: 0, total: null };
  }

  // A choice from the page, when its profile is configured.
  #modelChoice(data: unknown): ModelChoice | null {
    return parseModelChoice(data, this.#loaded?.config.profiles);
  }

  // --- builds ---

  get #demoDir(): string { return join(this.#home, "demo"); }

  #buildsOf(id: string): Builds { return this.#demos.has(id) ? this.#demos : this.#builds; }

  async #keepRun(id: string, data: Json): Promise<Json> {
    if (data["confirm"] !== true) throw new ParseError("confirm before keeping changes");
    if (this.#demos.has(id)) throw new ParseError("a demo build has no project to keep into");
    const builds = this.#buildsOf(id);
    if (builds.isRunning(id)) throw new ConfigError("the build is still going: wait for it, or stop it first");
    const { config } = this.#ready();
    const run = builds.info(id);
    const repo = String(run["repo"] ?? "");
    const branch = String(run["branch"] ?? "");
    const res = await keepBranch(repo, branch, gateEnv(this.#o.env, config.gateEnvAllow), join(this.#home, ".cache"));
    return { ...res };
  }

  // --- assistants, limits, tool servers, skills, progress ---

  #nameOf(choice: ModelChoice): string {
    const a = this.#connectionRoutes.connected().find((c) => c.profile === choice.profile);
    const model = a?.models.find((m) => m.id === choice.model)?.label ?? choice.model;
    return a === undefined ? model.split("/").at(-1) ?? model : choice.model === "default" ? a.label : `${a.label} ${model}`;
  }

  async #installAssistant(data: Json): Promise<Json> {
    if (data["confirm"] !== true) throw new ParseError("confirm the install before running it");
    const { id } = this.#assistants.get(String(data["id"] ?? ""));
    return this.#assistants.install(id);
  }

  #load(): void {
    if (!isFile(this.#file)) {
      this.#loaded = null;
      return;
    }
    const { env } = this.#o;
    const config = loadConfig(this.#file, env);
    const probe = new Probe({ http: this.#http, cacheDir: join(this.#home, ".cache"), env });
    const projects = new Projects({ home: this.#home, configPath: this.#file, config, env });
    const conversation = new Conversation({ config, chats: this.#chats, probe, stream: new AnyStream(new Stream(env), this.#assistants), http: this.#http, env, skills: this.#skills, desk: new NotepadDesk(this.#home), addons: this.#addons.tools, takesServers: (tool) => this.#assistants.get(tool).ask.mcp.length > 0, designStore: this.#designStore, guard: (chat) => this.reminding.guard(chat), agent: { place: this.#folderPlace(), carrier: this.#carrier, env: gateEnv(env), guard: (chat, profile, model) => this.#agentGuard(chat, profile, model),
      trusts: (profile) => { const tool = toolOf(profile.baseUrl); return tool !== null && this.#assistants.get(tool).ownCommands; } }, trusts: (profile, model) => { const auto = this.#autoTrusts(profile, model); return (this.#onlyAnswers(profile) || auto) && this.#trust.has(profile, model, auto); }, accept: (request) => this.#notepad.accept(request), folder: (name) => this.#previewRoutes.readingCopy(name), tools: async (name, room) => {
      const { path } = projects.find(name);
      const git = new Git({ env: gateEnv(env, config.gateEnvAllow), cacheDir: join(this.#home, ".cache") });
      const root = realpath(path);
      if (realpath(await topLevel(path, git)) !== root) throw new ConfigError(`${name}: not the top folder of a git repository`);
      return ChatTools.open({ root, stack: projects.stackFor(path), settings: config.agent, git, room });
    } });
    this.#loaded = { config, probe, projects, conversation, suggestions: new Suggestions({ config, probe, stream: new Stream(env) }) };
  }

  async #updateCheck(refresh = false): Promise<Json> {
    const now = Date.now();
    if (!refresh && this.#updateCache !== null && now - this.#updateCache.at < this.#updateCache.ttl) return this.#updateCache.result;
    const release = await this.#http.get(RELEASE_API, { headers: { Accept: "application/vnd.github+json", "User-Agent": `vb-harness/${VERSION}` }, timeoutSec: 5 })
      .then((res) => (isOk(res) ? res.json : null), () => null);
    const result = updateView(release, VERSION, this.#o.installDir ?? INSTALLED);
    this.#updateCache = { at: now, ttl: result["latest"] === null ? 15 * 60 * 1000 : 6 * 60 * 60 * 1000, result };
    return result;
  }

  async #applyUpdate(data: Json): Promise<Json> {
    if (data["confirm"] !== true) throw new ParseError("confirm before updating");
    if (this.#builds.isBusy) throw new ConfigError("a build is still going: wait for it, or stop it first");
    const res = await updateGitCheckout(this.#o.installDir ?? INSTALLED, this.#o.env, join(this.#home, ".cache"));
    this.#updateCache = null;
    return { ...res };
  }

  #ready(): Loaded {
    if (this.#loaded === null) throw new ConfigError(NO_MODEL);
    return this.#loaded;
  }

}

function listOf(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

