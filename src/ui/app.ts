// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Changes } from "../changes.ts";
import { type Config, loadConfig } from "../config.ts";
import { DEMO_REQUEST, demoEnv, runDemo } from "../demo.ts";
import { checkSetup, isReady } from "../doctor.ts";
import { ConfigError, GitError, ModelUnavailableError, ParseError, PathError, messageOf } from "../errors.ts";
import { type Env, envLookup, resolveExecutable } from "../exec.ts";
import { absolute, basename, dirname, isDir, isFile, join, realpath, slash } from "../fsx.ts";
import { gateEnv } from "../gates/env.ts";
import type { Stack } from "../gates/gate.ts";
import { Runner } from "../gates/runner.ts";
import { reattach } from "../intake.ts";
import { McpClient } from "../mcp.ts";
import { AnyStream, Gateway } from "../model/gateway.ts";
import { Http, type HttpLike, isOk } from "../model/http.ts";
import { type Place, placeOf } from "../model/place.ts";
import { ENV_NAME, type Profile } from "../model/profiles.ts";
import { Probe, describeCapabilities } from "../model/probe.ts";
import { Stream } from "../model/stream.ts";
import { MODES, SECOND_PROFILE, SECOND_ROLES, currentMode, primaryProfile, secondProfile } from "../modes.ts";
import * as parse from "../parse.ts";
import { type Json, isObject } from "../parse.ts";
import type { Pipeline } from "../pipeline.ts";
import { type Fix, fixCommand, fixView, runFix, setupFixes } from "../project-setup.ts";
import { CHECKS_FIX, type ProjectPlan, Projects, isPlainSite, openProjectFolder, pickFolder } from "../projects.ts";
import { ProgressBook } from "../progress.ts";
import { actionArgv, lmStudioModels, runAction } from "../providers/actions.ts";
import { ASSISTANT_MODEL, Assistants, type Limits, toolOf } from "../providers/assistants.ts";
import { type DetectOptions, type Provider, detectCustom, detectLocal, stripSlash } from "../providers/detect.ts";
import { connectAssistant, disconnectAssistant, readConfigJson, replaceConfig, updateExtras, updateSettings, useModel } from "../providers/setup.ts";
import { stringsOf } from "../report/sources.ts";
import { Git } from "../repo/git.ts";
import { mirror } from "../repo/mirror.ts";
import { isProtected } from "../repo/paths.ts";
import { topLevel } from "../repo/worktree.ts";
import { isScoot } from "../scoot/stack.ts";
import { ScootTools } from "../scoot/tools.ts";
import { Skills, skillStates } from "../skills.ts";
import { Notepad, NotepadDesk, renamedList } from "../taskmaster.ts";
import { type Trusted, TrustList } from "../trust.ts";
import { REASON_TEXT } from "../state/reasons.ts";
import { VERSION } from "../version.ts";
import { loadLook, lookCss, saveLook } from "./appearance.ts";
import { Carrier } from "./carrier.ts";
import { Documentation } from "./documentation.ts";
import { type FolderPlace, MAX_FOLDERS, openable } from "./folders.ts";
import { NamedFiles } from "./named-files.ts";
import { parseAttachments, roomForFiles } from "./attachments.ts";
import { Builds } from "./builds.ts";
import { ChatTools, SECRETS } from "./chat-tools.ts";
import { type Chat, type ChatSummary, Chats, type ImportedChat, type ModelChoice } from "./chats.ts";
import { MODEL_ID, configForChoice, defaultThinkingFor, parseModelChoice } from "./model-choice.ts";
import { Conversation, checkImages } from "./conversation.ts";
import { DesignDirections, directionKey, inspectDesignState, patchCssRootTokens, patchScootJsonText, resolveSafeDesignPath, validateDesignTokens } from "./design.ts";
import { parseDesignPdfInput, saveDesignPdf } from "./design-pdf.ts";
import { DesignStore } from "./design-store.ts";
import { keepBranch } from "./keep.ts";
import { Reminding } from "./reminding.ts";
import { Suggestions } from "./suggestions.ts";
import { fetchGitHubSkills } from "./github-skills.ts";
import { type Reply, type Request, bodyOf, errorReply, jsonReply, streamReply, textReply } from "./http.ts";
import { RELEASE_API, updateGitCheckout, updateView } from "./update.ts";
import { chatFrom, chatsFromActivity, exporterOf, importSessions, sessionFiles } from "./import.ts";
import { Previews } from "./previews.ts";
import { Publisher, type PublishRunner, onlineOf } from "./publish.ts";
import { PUBLIC_DIR, page } from "./server.ts";
import { pageFolder, stillReply } from "./still.ts";

const SCRIPT = "text/javascript; charset=utf-8";
// What other sessions start to reach Taskmaster.
const PROGRAM = slash(fileURLToPath(new URL("../cli/main.ts", import.meta.url)));
/** The folder VB Harness runs from. */
const INSTALLED = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");
const TYPES: Record<string, string> = { css: "text/css; charset=utf-8", js: SCRIPT, woff2: "font/woff2", svg: "image/svg+xml", png: "image/png", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8" };
const STATIC = /^\/(?:[a-z][a-z-]*|js\/[a-z][a-z-]*|fonts\/[A-Za-z][A-Za-z-]*)\.(css|js|woff2|svg|png|webmanifest|txt)$/;
/** How long one step of an import reads, so the page can show how far it is. */
const IMPORT_BUDGET_MS = 1500;
const NO_MODEL = "set up a model provider first (Settings)";
const NO_PREVIEW = "no preview command for this project: set \"preview\" in its stack in config.json";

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
  /** the time, for reminders */
  now?: () => Date;
  /** test hook for the installation folder checked/updated by /api/update */
  installDir?: string;
}

/** What needs a valid config: all of it is replaced when the config changes. */
interface Loaded { config: Config; projects: Projects; conversation: Conversation; probe: Probe; suggestions: Suggestions }
type Handler = (request: Request, args: string[]) => Promise<Reply> | Reply;

/** Safe git branch name extracted from a run record, or null when missing/unsafe. */
function branchOf(run: Json): string | null {
  return typeof run["branch"] === "string" && /^[\w./-]+$/.test(run["branch"]) && !run["branch"].startsWith("-") ? run["branch"] : null;
}

/** Apply validated VB Scoot design tokens through ScootTools, throwing ParseError on rejection. */
async function applyScootTokens(scoot: ScootTools, tokens: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(tokens)) {
    const out = await scoot.call("scoot_design", { name, value });
    if (!out.ok) throw new ParseError(out.text);
  }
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
  readonly #directions: DesignDirections;
  readonly #designStore: DesignStore;
  readonly #static = new Map<string, { at: number; body: Buffer; etag: string }>();
  #loaded: Loaded | null = null;
  /** the last model check: probing, done or error */
  #probing: Json | null = null;
  #updateCache: { at: number; ttl: number; result: Json } | null = null;
  readonly #files: NamedFiles;
  #missingTools: string[] | null = null;

  readonly #routes: readonly (readonly [method: string, path: RegExp, handler: Handler])[] = [
    ["GET", /^\/$/, () => this.#index()],
    ["GET", /^\/theme\.css$/, () => textReply(lookCss(loadLook(this.#home)), TYPES["css"])],
    ["GET", /^\/api\/state$/, async (r) => jsonReply(await this.#state(r.remote, r.query["fast"] === "1"))],
    ["GET", /^\/api\/update$/, async (r) => jsonReply(r.remote ? { current: VERSION, latest: null, available: false } : await this.#updateCheck(r.query["refresh"] === "1"))],
    ["POST", /^\/api\/update$/, async (r) => (r.remote ? errorReply(403, "updates are only available on this computer") : jsonReply(await this.#applyUpdate(bodyOf(r))))],
    ["GET", /^\/api\/probe$/, () => jsonReply(this.#probing ?? {})],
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

    ...this.#docsRoutes(),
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

    ["GET", /^\/api\/runs\/([\w-]+)\/events$/, (r, [id = ""]) => streamReply((events) => this.#buildsOf(id).events(id, Number(/^\d{1,9}$/.exec(r.query["after"] ?? "")?.[0] ?? 0), events))],
    ["GET", /^\/api\/runs\/([\w-]+)\/report$/, (_, [id = ""]) => textReply(this.#buildsOf(id).report(id), "text/markdown; charset=utf-8")],
    ["POST", /^\/api\/runs\/([\w-]+)\/answer$/, (r, [id = ""]) => {
      this.#buildsOf(id).answer(id, bodyOf(r)["answers"]);
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/runs\/([\w-]+)\/stop$/, (_, [id = ""]) => jsonReply({ stopping: this.#buildsOf(id).stop(id) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/resume$/, (_, [id = ""]) => jsonReply({ run: this.#buildsOf(id).resume(id) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/note$/, (r, [id = ""]) => jsonReply({ note: this.#buildsOf(id).note(id, bodyOf(r)["text"]) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/fix$/, (r, [id = ""]) => this.#runFix(id, bodyOf(r))],
    ["GET", /^\/api\/runs\/([\w-]+)\/changes$/, async (_, [id = ""]) => jsonReply(await this.#diff(id))],
    ["GET", /^\/api\/runs\/([\w-]+)\/still$/, (_, [id = ""]) => {
      const dir = this.#pageOf(id);
      return dir === null ? errorReply(404, "this build has no page to show") : stillReply(dir);
    }],
    ["GET", /^\/api\/runs\/([\w-]+)\/files$/, async (_, [id = ""]) => jsonReply(await this.#changes(id).files())],
    ["GET", /^\/api\/runs\/([\w-]+)\/file$/, async (r, [id = ""]) => jsonReply(await this.#changes(id).read(r.query["path"]))],
    ["POST", /^\/api\/runs\/([\w-]+)\/file$/, async (r, [id = ""]) => {
      const { path, text, version } = bodyOf(r);
      return jsonReply(await this.#changes(id, true).save(path, text, version));
    }],
    ["POST", /^\/api\/runs\/([\w-]+)\/check$/, async (_, [id = ""]) => jsonReply(await this.#changes(id, true).check())],
    ["POST", /^\/api\/runs\/([\w-]+)\/keep$/, async (r, [id = ""]) => (r.remote ? errorReply(403, "keeping changes is only available on this computer") : jsonReply(await this.#keepRun(id, bodyOf(r))))],
    ["POST", /^\/api\/demo$/, (r) => this.#demo(bodyOf(r))],

    ["GET", /^\/api\/previews$/, async () => jsonReply(await this.#previews.list())],
    ["POST", /^\/api\/previews\/start$/, (r) => this.#preview(bodyOf(r))],
    ["POST", /^\/api\/previews\/stop$/, async (r) => jsonReply({ stopped: await this.#previews.stop(String(bodyOf(r)["key"])) })],

    ["GET", /^\/api\/publish$/, async (r) => (r.remote ? errorReply(403, "publishing is only available on this computer") : jsonReply(await this.#publishState(r.query)))],
    ["POST", /^\/api\/publish\/press$/, (r) => (r.remote ? errorReply(403, "publishing is only available on this computer") : jsonReply(this.#publishPress(bodyOf(r))))],

    ["GET", /^\/api\/design\/state$/, async (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(await this.#designState(r.query)))],
    ["POST", /^\/api\/design\/tokens$/, async (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : this.#designTokens(bodyOf(r)))],
    ["GET", /^\/api\/design\/directions$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designDirectionsGet(r.query)))],
    ["POST", /^\/api\/design\/directions$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designDirectionsSave(bodyOf(r))))],
    ["POST", /^\/api\/design\/pdf$/, (r) => (r.remote ? errorReply(403, "design export is only available on this computer") : jsonReply(saveDesignPdf(parseDesignPdfInput(bodyOf(r)), this.#o.env)))],
    ["GET", /^\/api\/design\/saved$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedList(r.query)))],
    ["POST", /^\/api\/design\/saved$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedMutate(bodyOf(r))))],
    ["POST", /^\/api\/design\/saved\/share$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedShare(bodyOf(r))))],

    ["GET", /^\/api\/providers$/, async () => jsonReply(await this.#providers())],
    ["POST", /^\/api\/providers\/custom$/, async (r) => jsonReply(await this.#custom(bodyOf(r)))],
    ["POST", /^\/api\/providers\/action$/, async (r) => jsonReply(await this.#providerAction(bodyOf(r)))],
    ["POST", /^\/api\/providers\/use$/, async (r) => jsonReply(await this.#useProvider(bodyOf(r)))],
    ["GET", /^\/api\/import$/, () => jsonReply(this.#importable())],
    ["POST", /^\/api\/import\/(sessions|chats)$/, async (r, [what]) => jsonReply(await (what === "sessions" ? this.#importSessions(bodyOf(r)) : this.#importChats(bodyOf(r))))],
    ["GET", /^\/api\/assistants$/, async () => jsonReply(await this.#assistantList())],
    ["POST", /^\/api\/assistants\/(connect|disconnect)$/, async (r, [action]) => jsonReply(await this.#connect(action, bodyOf(r)))],
    ["POST", /^\/api\/assistants\/install$/, async (r) => (r.remote ? errorReply(403, "installing assistants is only available on this computer") : jsonReply(await this.#installAssistant(bodyOf(r))))],
    ["GET", /^\/api\/limits$/, async (r) => jsonReply(await this.#limits(r.query["refresh"] === "1"))],
    ["GET", /^\/api\/connections$/, () => jsonReply(this.#connections())],
    ["GET", /^\/api\/connections\/skills\/([a-zA-Z0-9_-]{1,64})$/, (_, [name = ""]) => {
      const detail = this.#skills.detail(name);
      return detail === null ? errorReply(404, "skill not found") : jsonReply({ ...detail });
    }],
    ["POST", /^\/api\/connections\/skills\/github$/, async (r) => (r.remote ? errorReply(403, "importing skills is only available on this computer") : jsonReply(await this.#importGithubSkill(bodyOf(r))))],
    ["POST", /^\/api\/connections$/, (r) => jsonReply(this.#saveConnections(bodyOf(r)))],
    ["POST", /^\/api\/connections\/test$/, async (r) => jsonReply(await this.#testServer(String(bodyOf(r)["name"] ?? "")))],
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
    ["GET", /^\/api\/progress$/, () => jsonReply(this.#progressNow())],
    ["GET", /^\/api\/collection$/, () => jsonReply(this.#progress.collection().map((k) => ({ ...k, page: this.#pageOf(k.id) !== null, chat: this.#chats.list().find((c) => c.run === k.id)?.id ?? null })))],
    ["GET", /^\/api\/settings$/, () => jsonReply(this.#settings())],
    ["POST", /^\/api\/settings$/, (r) => this.#saveSettings(bodyOf(r))],
    ["GET", /^\/api\/config$/, () => jsonReply({ text: isFile(this.#file) ? fs.readFileSync(this.#file, "utf8") : "" })],
    ["POST", /^\/api\/config$/, (r) => {
      replaceConfig(this.#file, String(bodyOf(r)["text"] ?? ""), this.#o.env);
      this.#load();
      return jsonReply(this.#settings());
    }],
    ["GET", /^\/api\/doctor$/, async (r) => jsonReply(await this.#doctor(r.query["project"]))],

    ["GET", /^\/api\/projects$/, async () => {
      const { projects } = this.#ready();
      return jsonReply(await Promise.all(projects.list().map(async (p) => {
        const status = await projects.status(p.path, p.name);
        const stack = projects.stackFor(p.path);
        const scoot = stack !== null && isScoot(stack);
        return { ...status, linked: p.linked, publish: scoot, online: scoot ? onlineOf(p.path) : null };
      })));
    }],
    ["POST", /^\/api\/projects\/(validate|link|unlink|clone|create|fix|pick|init-git|open)$/, (r, [action]) => (r.remote && action === "open" ? errorReply(403, "opening folders is only available on this computer") : this.#projectAction(action, bodyOf(r)))],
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
    this.#docs = new Documentation({ home: this.#home, env: gateEnv(options.env), author: (chat, signal) => this.#ready().conversation.author(this.#chats.list().some((c) => c.id === chat) ? this.#chats.get(chat) : { model: null }, signal), copy: (name) => this.#readingCopy(name),
      // A book outlives its chat, and the harness's own book never had one.
      talk: (chat) => (this.#chats.list().some((c) => c.id === chat) ? this.#chats.get(chat).messages : []).flatMap((m) => (m.role === "user" || m.role === "assistant" ? [`${m.role === "user" ? "User" : "Model"}: ${m.content}`] : [])).join("\n\n").slice(-40_000) });
    this.#publisher = new Publisher(options.publishRunner);
    this.#directions = new DesignDirections(this.#home);
    this.#designStore = new DesignStore(this.#home);
    this.#chats = new Chats(join(this.#home, "chats"));
    const pipeline = (choice?: ModelChoice | null): Pipeline => options.pipelineFor(configForChoice(this.#ready().config, choice), this.#home, options.env);
    this.#builds = new Builds({ runsDir: join(this.#home, "runs"), pipeline, extras: (run) => this.#runExtras(run) });
    this.#demos = new Builds({ runsDir: join(this.#demoDir, "runs"), pipeline: () => options.pipelineFor(loadConfig(join(this.#demoDir, "config.json"), options.env), this.#demoDir, demoEnv(options.env)) });
    this.reminding = new Reminding({ home: this.#home, chats: this.#chats, assistants: this.#assistants, now: options.now ?? (() => new Date()), loaded: () => (this.#loaded === null ? null : { profiles: this.#loaded.config.profiles, conversation: this.#loaded.conversation }) });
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
    await Promise.all([this.#publisher.stopAll(), this.#previews.stopAll(), this.#docs.stopAll(), this.reminding.stop()]);
  }

  // --- the page and its state ---

  // The page, with the token and the look filled in, so it opens in its colours without a flash. Both come from fixed
  // sets, never from a request.
  #index(): Reply {
    return textReply(page("index.html").replace("{{TOKEN}}", this.#o.token).replace("{{MODE}}", this.look), "text/html; charset=utf-8");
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
    return { version: VERSION, ...(remote ? {} : { runtime: { node: process.version, platform: process.platform }, configPath: this.#file }), configured: this.#loaded !== null, suggests: this.#loaded?.config.chat.suggest === true && this.#loaded.suggestions.model(null) !== null, android: process.platform === "android", chats: this.#chatList(remote), models: await this.#modelList(fast),
      reasons: Object.fromEntries(REASON_TEXT), appearance: loadLook(this.#home), mode: this.#rawConfig() === null ? null : currentMode(this.#rawConfig() ?? {}), efforts: modeList(), probe: this.#probing, assistants: this.#connected(), assistantNames: [...this.#assistants.all.values()].map((a) => a.label), skills: this.#skills.list().map(({ name, description }) => ({ name, description })),
      mcp: [...(this.#loaded?.config.mcp.values() ?? [])].map(({ name, on, url, tools }) => ({ name, on, ...(remote ? {} : { url }), tools })),
      missing: this.#missingTools };
  }

  // --- chats of other apps ---

  #importable(): Json {
    const all = [...this.#assistants.all.values()];
    return { sessions: all.flatMap((a) => {
      const count = a.sessions === null ? 0 : sessionFiles(a.sessions, this.#o.env).length;
      return count === 0 ? [] : [{ id: a.id, label: a.label, count }];
    }), exports: all.flatMap((a) => (a.export === null ? [] : [{ label: a.export.label, site: a.export.site, how: a.export.how, has: a.export.has }])) };
  }

  #counting(app: string): { counts: Record<"added" | "updated" | "known", number>; add: (chat: ImportedChat) => void } {
    const counts = { added: 0, updated: 0, known: 0 };
    return { counts, add: (chat) => { counts[this.#chats.addImported(app, chat)] += 1; } };
  }

  async #importSessions(data: Json): Promise<Json> {
    const { label, sessions } = this.#assistants.get(String(data["id"] ?? ""));
    if (sessions === null) throw new ParseError(`${label} keeps no sessions here`);
    const { counts, add } = this.#counting(label);
    const from = parse.int(data["from"] ?? 0, "from", 0);
    const step = await importSessions(sessions, { env: this.#o.env, from, budgetMs: IMPORT_BUDGET_MS, add });
    return { ...counts, ...step };
  }

  #importChats(data: Json): Json {
    const items = parse.array(data["items"], "items");
    const { counts, add } = this.#counting(items.map((i) => exporterOf(i, this.#assistants.all.values())).find((l) => l !== null) ?? "another app");
    const chats = items.some((i) => isObject(i) && Array.isArray(i["safeHtmlItem"])) ? chatsFromActivity(items) : items.flatMap((i) => chatFrom(i) ?? []);
    chats.forEach(add);
    return counts;
  }

  // Each model, with where it runs, whether a reminder may use it, and what thinking levels it accepts.
  async #modelList(fast = false): Promise<Json[]> {
    const { config, conversation } = this.#loaded ?? {};
    const list = fast ? (conversation?.cachedModels() ?? []) : (await conversation?.models() ?? []);
    return list.map((m) => {
      const profile = config!.profiles.get(m.profile)!;
      const tool = toolOf(profile.baseUrl);
      const a = tool === null ? null : this.#assistants.get(tool);
      const thinkingLevels = a !== null ? [...(a.thinking?.levels ?? [])] : ["off", "low", "medium", "high"];
      const defaultThinking = defaultThinkingFor(profile, a !== null ? (a.thinking?.default ?? null) : undefined);
      return { ...m, place: placeOf(profile, m.model), reminds: m.model !== "auto" && this.#onlyAnswers(profile), thinkingLevels, defaultThinking };
    });
  }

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

  // Documentation is made on this computer only: a phone starts no downloads and no programs.
  #docsRoutes(): (readonly [method: string, path: RegExp, handler: Handler])[] {
    const here = (run: (r: Request, id: string) => Promise<Reply> | Reply) => (r: Request, [id = ""]: string[]) => (r.remote ? errorReply(403, "Documentation is only available on this computer") : run(r, id));
    const file = (type: string, bytes: Uint8Array, more: Record<string, string> = {}): Reply => ({ status: 200, headers: { "Content-Type": type, "Cache-Control": "no-store", ...more }, body: bytes });
    return [
      ["GET", /^\/api\/docs$/, here(() => jsonReply(this.#docs.state()))],
      ["POST", /^\/api\/docs$/, here(async (r) => {
        const data = bodyOf(r);
        const project = typeof data["project"] === "string" && data["project"] !== "" ? data["project"] : null;
        if (project !== null) this.#ready().projects.find(project);
        let chat = String(data["chat"] ?? "");
        if (chat === "") {
          chat = this.#chats.create().id;
          this.#chats.rename(chat, `Documentation${project === null ? "" : ` of ${project}`}`);
        }
        if (project === null && !this.#chats.get(chat).messages.some((m) => m.role === "user")) throw new ParseError("choose a project first");
        return jsonReply(await this.#docs.create(data, this.#chats.get(chat).id, project));
      })],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})$/, here((_, id) => jsonReply(this.#docs.get(id)))],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/events$/, here((_, id) => streamReply((events) => this.#docs.events(id, events)))],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/page$/, here((r, id) => jsonReply({ text: this.#docs.pageText(id, r.query["name"] ?? "") }))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/page$/, here(async (r, id) => jsonReply(await this.#docs.write(id, String(bodyOf(r)["name"]), bodyOf(r)["text"])))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/go$/, here((r, id) => jsonReply(this.#docs.goOn(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/stop$/, here((_, id) => jsonReply({ stopped: this.#docs.stop(id) }))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/style$/, here(async (r, id) => jsonReply(await this.#docs.restyle(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/open$/, here(async (r, id) => jsonReply(await this.#docs.open(id, bodyOf(r)["install"] === true)))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pdf$/, here(async (_, id) => {
        const { name, bytes } = await this.#docs.pdf(id);
        return file("application/pdf", bytes, { "X-File-Name": encodeURIComponent(name) });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/folder$/, here(async (_, id) => {
        await openProjectFolder(this.#docs.folder(id), this.#o.env);
        return jsonReply({ ok: true });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/delete$/, here(async (_, id) => {
        await this.#docs.delete(id);
        return jsonReply({ deleted: id });
      })],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pictures$/, here(async (r, id) => jsonReply(await this.#docs.addPicture(id, bodyOf(r))))],
      ["POST", /^\/api\/docs\/([0-9a-f]{12})\/pictures\/change$/, here(async (r, id) => {
        const data = bodyOf(r);
        const name = String(data["name"] ?? "");
        return jsonReply(data["remove"] === true ? await this.#docs.removePicture(id, name) : this.#docs.describePicture(id, name, data["alt"]));
      })],
      ["GET", /^\/api\/docs\/([0-9a-f]{12})\/picture$/, here((r, id) => {
        const { type, bytes } = this.#docs.picture(id, r.query["name"] ?? "");
        return file(type, bytes, { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      })],
    ];
  }

  #folderPlace(): FolderPlace { return { env: this.#o.env, own: this.#home }; }

  // The user opened these folders on the page, and was told there when the model is not on this computer (I16).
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
    this.#chats.update(id, (c) => { c.agent = { folders, care: data["care"] === "careful" ? "careful" : "balanced", agreed: place === "here" ? known : [...new Set([...known, key])] }; });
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

  // The bundled project and a scripted model, shown in a chat like any build. Needs no model and no config.
  #demo(data: Json): Reply {
    const { id } = this.#chats.get(data["chat"]);
    const run = this.#demos.begin((runId, stop) => runDemo({ dir: this.#demoDir, env: this.#o.env, pipelineFor: this.#o.pipelineFor, runId, stop }));
    this.#chats.append(id, { role: "user", content: DEMO_REQUEST, mode: "build" });
    this.#chats.append(id, { role: "build", runId: run, project: "demo (scripted model)" });
    return jsonReply({ run });
  }

  // The one-click fixes for a failed run's project, and whether what was built can be previewed or published.
  async #runExtras(run: Json): Promise<Json> {
    if (this.#loaded === null) return {};
    const [repo, tree] = [String(run["repo"] ?? ""), String(run["worktree"] ?? "")];
    const setup = run["status"] === "failed" && isDir(repo) ? { setupFixes: (await this.#runFixes(repo, run)).map(fixView) } : {};
    const stack = isDir(repo) ? this.#loaded.projects.stackFor(repo) : null;
    const scoot = stack !== null && isScoot(stack);
    const branch = branchOf(run);
    const kept = branch !== null && run["status"] === "done" && isDir(repo) ? await this.#isKept(repo, branch) : false;
    return {
      ...setup,
      page: pageFolder(tree) !== null,
      canPreview: tree !== "" && isDir(tree) && (isPlainSite(tree) || (stack?.preview ?? null) !== null),
      isScoot: scoot,
      kept,
      online: scoot && isDir(repo) ? onlineOf(repo) : null,
    };
  }

  async #isKept(repo: string, branch: string): Promise<boolean> {
    if (this.#loaded === null) return false;
    try {
      const git = new Git({ env: gateEnv(this.#o.env, this.#loaded.config.gateEnvAllow), cacheDir: join(this.#home, ".cache") });
      const unmerged = await git.run(["log", "-n", "1", "--format=%H", `HEAD..${branch}`], repo);
      return unmerged.trim() === "";
    } catch {
      return false;
    }
  }

  #scootProject(name: string): { name: string; path: string } {
    const { projects } = this.#ready();
    const project = projects.find(name);
    const stack = projects.stackFor(project.path);
    if (stack === null || !isScoot(stack)) throw new ConfigError(`${project.name} is not a VB Scoot project`);
    return { name: project.name, path: project.path };
  }

  async #publishState(query: Record<string, string>): Promise<Json> {
    const { projects } = this.#ready();
    const runId = query["run"] ?? "";
    let branch: string | null = null;
    let runRepo = "";
    let projectName = query["project"] ?? "";
    if (runId !== "") {
      const run = this.#buildsOf(runId).info(runId);
      runRepo = String(run["repo"] ?? "");
      branch = branchOf(run);
      if (projectName === "" && isDir(runRepo)) {
        const want = realpath(runRepo);
        const match = projects.list().find((p) => isDir(p.path) && realpath(p.path) === want);
        if (match !== undefined) projectName = match.name;
      }
    }
    const { name, path } = this.#scootProject(projectName);
    if (runId !== "" && (!isDir(runRepo) || realpath(runRepo) !== realpath(path))) branch = null;
    const kept = branch === null ? true : await this.#isKept(path, branch);
    return { ...this.#publisher.view(name, path), kept, branch };
  }

  #publishPress(data: Json): Json {
    const { name, path } = this.#scootProject(String(data["project"] ?? ""));
    return { ...this.#publisher.press(name, path, data, this.#o.env) };
  }

  // When the project's only uncommitted changes are dependency files, committing them is the fix: a build cannot start
  // until the project is clean.
  async #runFixes(repo: string, run: Json): Promise<Fix[]> {
    const { projects } = this.#ready();
    const packages = isObject(run["setupNeeds"]) ? stringsOf(run["setupNeeds"]["packages"]) : [];
    try {
      const fixes = await projects.fixesFor(repo);
      if (fixes.some((f) => f.id === "commit-deps" || f.id === CHECKS_FIX)) return fixes;
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
    }
    const stack = projects.stackFor(repo);
    return stack === null ? [] : setupFixes(stack, repo, packages);
  }

  async #runFix(id: string, data: Json): Promise<Reply> {
    const run = this.#buildsOf(id).info(id);
    const repo = String(run["repo"] ?? "");
    if (!isDir(repo)) throw new ConfigError("this run has no project folder to fix");
    return this.#applyFix(await this.#runFixes(repo, run), repo, data);
  }

  async #diff(id: string): Promise<Json> {
    const run = this.#buildsOf(id).info(id);
    const files = await this.#changes(id).diff();
    const { edits, editChecks, branch } = run;
    return { files, branch, edits: Array.isArray(edits) ? edits.length : 0, checks: isObject(editChecks) ? editChecks["gates"] : null };
  }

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

  /** Resolve the home folder, config, and raw env for either a user build or a scripted demo build. */
  #buildContext(builds: Builds): { home: string; config: Config; env: Env } {
    if (builds === this.#demos) {
      return { home: this.#demoDir, config: loadConfig(join(this.#demoDir, "config.json"), this.#o.env), env: demoEnv(this.#o.env) };
    }
    return { home: this.#home, config: this.#ready().config, env: this.#o.env };
  }

  #changes(id: string, writing = false): Changes {
    const builds = this.#buildsOf(id);
    if (writing && builds.isRunning(id)) throw new ConfigError("the build is still going: wait for it, or stop it first");
    const { home, config, env } = this.#buildContext(builds);
    return new Changes(reattach({ config, store: builds.store(id), env, cacheDir: join(home, ".cache") }));
  }

  // {"project": name} serves a copy of the project's last commit, {"run": id} what a build made.
  async #preview(data: Json): Promise<Reply> {
    const { projects, config } = this.#ready();
    const env = gateEnv(this.#o.env, config.gateEnvAllow);
    if (data["run"] !== undefined) {
      const id = String(data["run"]);
      const run = this.#buildsOf(id).info(id);
      const cwd = String(run["worktree"] ?? "");
      if (!isDir(cwd)) throw new ConfigError("this build's copy was removed: preview the project instead");
      const argv = projects.stackFor(String(run["repo"]))?.preview ?? null;
      if (argv === null && !isPlainSite(cwd)) throw new ConfigError(NO_PREVIEW);
      return jsonReply(await this.#previews.start(`run:${id}`, { argv, cwd, env, label: `build ${id}` }));
    }
    const { name, path } = projects.find(String(data["project"] ?? ""));
    const stack = projects.stackFor(path);
    if (stack === null || (stack.preview === null && !isPlainSite(path))) throw new ConfigError(NO_PREVIEW);
    await this.#previews.stop(`project:${name}`);
    const cwd = await this.#previewCopy(name, path, stack, env);
    return jsonReply(await this.#previews.start(`project:${name}`, { argv: stack.preview, cwd, env, label: `${name} (its last commit)` }));
  }

  // The last commit of a project in a folder of its own, for an assistant to read: files git does not track are never
  // there, and those that look like secrets are taken out. Kept until the project has a new commit.
  async #readingCopy(name: string): Promise<string> {
    const { projects, config } = this.#ready();
    const { path } = projects.find(name);
    const git = new Git({ env: gateEnv(this.#o.env, config.gateEnvAllow), cacheDir: join(this.#home, ".cache") });
    const top = await topLevel(path, git);
    if (realpath(top) !== realpath(path)) throw new ConfigError(`${name}: not the top folder of a git repository`);
    const dir = join(this.#home, "workspaces", `reading-${name}`);
    const head = async (at: string): Promise<string> => (await git.run(["rev-parse", "HEAD"], at)).trim();
    if (isDir(dir)) {
      if (await head(dir).catch(() => "") === await head(top)) return dir;
      await git.run(["worktree", "remove", "--force", dir], top).catch(() => fs.rmSync(dir, { recursive: true, force: true }));
    }
    fs.mkdirSync(dirname(dir), { recursive: true });
    await git.run(["worktree", "add", "--detach", dir, "HEAD"], top);
    for (const file of (await git.run(["ls-files", "-z", "--cached"], dir)).split("\0")) if (file !== "" && isProtected(file, SECRETS)) fs.rmSync(join(dir, file), { force: true });
    return dir;
  }

  // A fresh detached copy of the project, with its dependency folders linked in as runs do: a dev server writes caches,
  // and the user's checkout must stay as it is (I11). Copies nobody previews any more are removed.
  async #previewCopy(name: string, path: string, stack: Stack, env: Env): Promise<string> {
    const git = new Git({ env, cacheDir: join(this.#home, ".cache") });
    const top = await topLevel(path, git);
    const parent = join(this.#home, "workspaces");
    fs.mkdirSync(parent, { recursive: true });
    const used = [name, ...(await this.#previews.list()).flatMap((p) => (p.key.startsWith("project:") ? [p.key.slice(8)] : []))];
    for (const old of fs.readdirSync(parent).filter((d) => d.startsWith("preview-") && !used.includes(d.slice(8)))) fs.rmSync(join(parent, old), { recursive: true, force: true });
    const dir = join(parent, `preview-${name}`);
    if (isDir(dir)) {
      try {
        await git.run(["worktree", "remove", "--force", dir], top);
      } catch (error) {
        if (!(error instanceof GitError)) throw error;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    await git.run(["worktree", "add", "--detach", dir, "HEAD"], top);
    await Promise.all(stack.dependencyDirs.map((d) => mirror(join(top, d), join(dir, d))));
    if (isScoot(stack)) await new ScootTools({ root: dir, runner: new Runner(dir, env), protectedPaths: stack.protectedPaths }).makeSecret();
    return dir;
  }

  // --- design playground ---

  async #designTarget(query: { project?: string; run?: string }): Promise<{ root: string; project: string; runId: string | null; stack: Stack | null; previewUrl: string | null }> {
    const { projects } = this.#ready();
    const running = await this.#previews.list();
    const runId = (query.run ?? "").trim();
    if (runId !== "") {
      const run = this.#buildsOf(runId).info(runId);
      const repo = String(run["repo"] ?? "");
      const tree = String(run["worktree"] ?? "");
      const root = tree !== "" && isDir(tree) ? tree : repo;
      if (!isDir(root)) throw new ConfigError("this build has no folder to inspect");
      const found = projects.list().find((p) => p.path === repo);
      const project = (query.project ?? "").trim() || found?.name || "build";
      const stack = isDir(repo) ? projects.stackFor(repo) : null;
      const preview = running.find((p) => p.ready && (p.key === `run:${runId}` || p.key === `project:${project}`));
      return { root, project, runId, stack, previewUrl: preview?.url ?? null };
    }
    const wanted = (query.project ?? "").trim();
    const proj = wanted === "" ? projects.list()[0] : projects.find(wanted);
    if (proj === undefined) throw new ConfigError("no project available for the Design Playground");
    const stack = projects.stackFor(proj.path);
    const preview = running.find((p) => p.ready && p.key === `project:${proj.name}`);
    return { root: proj.path, project: proj.name, runId: null, stack, previewUrl: preview?.url ?? null };
  }

  #inspectDesign(target: { root: string; project: string; runId: string | null; stack: Stack | null; previewUrl: string | null }, stylesheet: string | null) {
    return inspectDesignState({
      root: target.root,
      project: target.project,
      stackName: target.stack?.name ?? null,
      runId: target.runId,
      previewUrl: target.previewUrl,
      protectedPaths: target.stack?.protectedPaths ?? [],
      stylesheet,
    });
  }

  async #designState(query: Request["query"]): Promise<Json> {
    const target = await this.#designTarget({ project: query["project"], run: query["run"] });
    return this.#inspectDesign(target, query["stylesheet"] ?? null) as unknown as Json;
  }

  async #designTokens(data: Json): Promise<Reply> {
    const project = typeof data["project"] === "string" ? data["project"] : undefined;
    const run = typeof data["run"] === "string" ? data["run"] : undefined;
    const stylesheet = typeof data["stylesheet"] === "string" ? data["stylesheet"] : null;
    const apply = typeof data["apply"] === "string" ? data["apply"] : "live";
    if (!["live", "run", "preview"].includes(apply)) throw new ParseError("apply: expected live, run, or preview");

    const target = await this.#designTarget({ project, run });
    const state = this.#inspectDesign(target, stylesheet);
    const validated = validateDesignTokens(state.kind, data["tokens"], state.roles);

    if (apply === "live") {
      return jsonReply({ ok: true, applied: "live", kind: state.kind, ...validated });
    }
    if (data["confirm"] !== true) {
      return askFirst({
        action: apply === "run" ? "Apply design tokens to build branch" : "Apply design tokens to preview copy",
        command: validated.commands.length > 0 ? validated.commands.join(" && ") : validated.cssText.trim(),
        target: apply === "run" ? `build ${target.runId ?? ""}` : `preview copy of ${target.project}`,
      });
    }
    if (apply === "run") return this.#applyDesignToRun(target, state, validated);
    return this.#applyDesignToPreview(target, state, validated);
  }

  async #applyDesignToRun(
    target: { root: string; project: string; runId: string | null; stack: Stack | null },
    state: ReturnType<typeof inspectDesignState>,
    validated: ReturnType<typeof validateDesignTokens>,
  ): Promise<Reply> {
    if (target.runId === null) throw new ParseError("apply=run requires a build run id (your main checkout is never edited directly)");
    const changes = this.#changes(target.runId, true);
    if (state.kind === "scoot") {
      const builds = this.#buildsOf(target.runId);
      const { home, config, env: rawEnv } = this.#buildContext(builds);
      const env = gateEnv(rawEnv, config.gateEnvAllow);
      const setup = reattach({ config, store: builds.store(target.runId), env, cacheDir: join(home, ".cache") });
      if (isFile(join(setup.worktree.root, "node_modules/vb-scoot/package.json"))) {
        const scoot = new ScootTools({ root: setup.worktree.root, runner: setup.runner, protectedPaths: setup.stack.protectedPaths });
        await applyScootTokens(scoot, validated.tokens);
        if (await setup.worktree.isDirty()) {
          const commit = await setup.worktree.commit("design: update theme tokens\n\nUpdated from the Design Playground.");
          return jsonReply({ ok: true, applied: "run", kind: state.kind, ...validated, commit });
        }
      } else if (isFile(join(setup.worktree.root, "vbs.json"))) {
        const open = await changes.read("vbs.json");
        await changes.save("vbs.json", patchScootJsonText(open.text, validated.tokens), open.version);
      }
      return jsonReply({ ok: true, applied: "run", kind: state.kind, ...validated });
    }
    if (state.stylesheet === null) throw new ParseError("no stylesheet detected in this build to update");
    const open = await changes.read(state.stylesheet);
    await changes.save(state.stylesheet, patchCssRootTokens(open.text, validated.tokens), open.version);
    return jsonReply({ ok: true, applied: "run", kind: state.kind, ...validated });
  }

  // Only ever mutates the detached preview copy (never the user's main checkout, I11).
  async #applyDesignToPreview(
    target: { root: string; project: string; stack: Stack | null },
    state: ReturnType<typeof inspectDesignState>,
    validated: ReturnType<typeof validateDesignTokens>,
  ): Promise<Reply> {
    if (!target.project || !/^[\w.-]+$/.test(target.project) || target.project === "." || target.project === "..") {
      throw new ParseError("invalid project name for preview");
    }
    const workspacesRoot = join(this.#home, "workspaces");
    const previewDir = join(workspacesRoot, `preview-${target.project}`);
    if (!isDir(previewDir) || !realpath(previewDir).startsWith(`${realpath(workspacesRoot)}/`)) {
      throw new ConfigError("start a preview first before applying tokens to the preview copy");
    }
    if (state.kind === "scoot") {
      const full = resolveSafeDesignPath(previewDir, "vbs.json", target.stack?.protectedPaths ?? []);
      if (isFile(join(previewDir, "node_modules/vb-scoot/package.json"))) {
        const env = gateEnv(this.#o.env, this.#ready().config.gateEnvAllow);
        const scoot = new ScootTools({ root: previewDir, runner: new Runner(previewDir, env), protectedPaths: target.stack?.protectedPaths ?? [] });
        await applyScootTokens(scoot, validated.tokens);
      } else if (isFile(full)) {
        fs.writeFileSync(full, patchScootJsonText(fs.readFileSync(full, "utf8"), validated.tokens));
      }
    } else if (state.stylesheet !== null) {
      const full = resolveSafeDesignPath(previewDir, state.stylesheet, target.stack?.protectedPaths ?? []);
      if (isFile(full)) fs.writeFileSync(full, patchCssRootTokens(fs.readFileSync(full, "utf8"), validated.tokens));
    }
    return jsonReply({ ok: true, applied: "preview", kind: state.kind, ...validated });
  }

  #designDirectionsGet(query: Request["query"]): Json {
    const key = directionKey(query["project"], query["chat"]);
    return this.#directions.get(key) as unknown as Json;
  }

  #designDirectionsSave(data: Json): Json {
    const key = directionKey(typeof data["project"] === "string" ? data["project"] : undefined, typeof data["chat"] === "string" ? data["chat"] : undefined);
    if (data["reset"] === true) return this.#directions.reset(key) as unknown as Json;
    return this.#directions.save(key, data["directions"]) as unknown as Json;
  }

  // --- projects ---

  // Clone and create download code, and fixes run commands: they need "confirm": true, which the page sends after the
  // user accepted a dialog showing the exact command. Without it the answer is that command (409).
  async #projectAction(action: string | undefined, data: Json): Promise<Reply> {
    if (action === "pick") return jsonReply({ path: await pickFolder(this.#o.env) });
    const { projects } = this.#ready();
    const [name, path] = [String(data["name"] ?? ""), String(data["path"] ?? "")];
    const confirmed = data["confirm"] === true;
    const show = async (p: { name: string; path: string; linked: boolean }): Promise<Reply> => jsonReply({ ...(await this.#ready().projects.status(p.path, p.name)), linked: p.linked });
    switch (action) {
      case "open": {
        const project = projects.find(name);
        await openProjectFolder(project.path, this.#o.env);
        return jsonReply({ ok: true });
      }
      case "validate": return jsonReply(await projects.status(path));
      case "init-git": return confirmed ? jsonReply(await projects.initGit(path)) : askFirst(projects.initGitPlan(path));
      case "fix": {
        const project = projects.find(name);
        return this.#applyFix(await projects.fixesFor(project.path), project.path, data);
      }
      case "link": {
        const project = projects.link(path, data["addChecks"] === true);
        this.#load();
        return show(project);
      }
      case "unlink":
        projects.unlink(name);
        this.#load();
        return jsonReply({ ok: true });
      case "clone": {
        const url = String(data["url"] ?? "");
        if (!confirmed) return askFirst(projects.clonePlan(url, name));
        const project = await projects.clone(url, name);
        this.#load();
        return show(project);
      }
      default: {
        const template = String(data["template"] || "scoot");
        if (!confirmed) return askFirst(projects.createPlan(name, template));
        const project = await projects.create(name, template);
        this.#load();
        return show(project);
      }
    }
  }

  // The command runs in the project folder with the gates' scrubbed environment.
  async #applyFix(fixes: readonly Fix[], path: string, data: Json): Promise<Reply> {
    const fix = fixes.find((f) => f.id === data["fix"]);
    if (fix === undefined) throw new ParseError("that fix is not needed any more");
    const { projects, config } = this.#ready();
    const isChecks = fix.id === CHECKS_FIX;
    if (data["confirm"] !== true) {
      const plan = { action: fix.label, command: isChecks ? fix.steps.map((argv) => fixCommand({ ...fix, steps: [argv] })).join("\n") : fixCommand(fix), target: projects.display(path) };
      return askFirst(plan, isChecks ? "These commands will decide whether each change is kept. They run in a copy of the project on every build. This only adds them to your config; nothing runs now." : null);
    }
    if (isChecks) {
      const added = projects.addChecks(path);
      this.#load();
      return jsonReply({ ok: true, label: fix.label, output: added.join("\n") });
    }
    return jsonReply({ ...(await runFix(fix, path, gateEnv(this.#o.env, config.gateEnvAllow))), label: fix.label });
  }

  // --- models and settings ---

  #providers(): Promise<Provider[]> { return detectLocal({ http: this.#http, env: this.#o.env, ...this.#o.detect }); }

  #custom(data: Json): Promise<Provider> {
    const url = String(data["baseUrl"] ?? "").trim();
    if (!/^https?:\/\/[\w.:[\]-]+(?:\/[\w./-]*)?$/.test(url)) throw new ParseError("an http(s) URL such as http://127.0.0.1:8080/v1");
    const key = keyName(data["keyEnv"]);
    return detectCustom(this.#http, url, key === null ? null : this.#o.env[key]);
  }

  async #providerAction(data: Json): Promise<Json> {
    const [kind, action, model] = [String(data["kind"]), String(data["action"]), data["model"] ?? null];
    actionArgv(kind, action, model); // refuses anything not on the list, before looking for the tool
    const cli = (await this.#providers()).find((p) => p.kind === kind)?.cli;
    if (!cli) throw new ParseError(`${kind.slice(0, 20)} was not found on this machine`);
    const outcome = await runAction({ cli, kind, action, model, env: this.#o.env, cwd: this.#home });
    return { ...outcome, ...(kind === "lmstudio" && action === "ls" ? { models: lmStudioModels(outcome.output) } : {}) };
  }

  // Write the chosen model into the config, then find out what it can do. With "async": true the page asks for progress.
  async #useProvider(data: Json): Promise<Json> {
    const kind = ["lmstudio", "ollama"].find((k) => k === data["kind"]) ?? "custom";
    const model = String(data["model"] ?? "");
    if (!MODEL_ID.test(model)) throw new ParseError("choose a model");
    const second = data["as"] === "second";
    const baseUrl = kind === "custom" ? stripSlash(String(data["baseUrl"] ?? "")) : (await this.#providers()).find((p) => p.kind === kind)?.baseUrl ?? "";
    if (!/^https?:\/\//.test(baseUrl)) throw new ParseError("an http(s) URL");
    useModel(this.#file, { name: kind, baseUrl, model, keyEnv: keyName(data["keyEnv"]), second, primary: !second });
    this.#load();
    const { config, probe } = this.#ready();
    const name = second ? SECOND_PROFILE : kind;
    const profile = config.profiles.get(name);
    if (profile === undefined) throw new ConfigError(`profile ${name} was not saved`);
    const started: Json = { status: "probing", profile: name, model, second };
    this.#probing = started;
    const finish = (end: Json): Json => {
      if (this.#probing === started) this.#probing = end; // unless another model was chosen meanwhile
      return end;
    };
    const work = probe.call(profile, true).then((caps) => finish({ status: "done", profile: name, model: caps.modelId, summary: describeCapabilities(caps), second }));
    const fail = (error: unknown): Json => finish({ status: "error", profile: name, model, error: messageOf(error).slice(0, 200), second });
    if (data["async"] === true) {
      void work.catch(fail);
      return started;
    }
    return work.catch((error: unknown) => {
      fail(error);
      throw error;
    });
  }

  // --- assistants, limits, tool servers, skills, progress ---

  /** Profiles that are assistants, by profile name. */
  #connected(): { profile: string; id: string; label: string; model: string; recommendedMode: string | null; models: readonly { id: string; label: string }[]; plans: boolean; builds: boolean }[] {
    const roles = this.#loaded?.config.roles;
    return [...(this.#loaded?.config.profiles.values() ?? [])].flatMap((p) => {
      const id = toolOf(p.baseUrl);
      const a = id === null ? undefined : this.#assistants.all.get(id);
      return a === undefined ? [] : [{ profile: p.name, id: a.id, label: a.label, model: p.model, recommendedMode: a.recommendedMode, models: a.models, plans: roles?.planner === p.name && roles?.implementer !== p.name, builds: roles?.implementer === p.name }];
    });
  }

  #nameOf(choice: ModelChoice): string {
    const a = this.#connected().find((c) => c.profile === choice.profile);
    const model = a?.models.find((m) => m.id === choice.model)?.label ?? choice.model;
    return a === undefined ? model.split("/").at(-1) ?? model : choice.model === "default" ? a.label : `${a.label} ${model}`;
  }

  async #assistantList(): Promise<Json[]> {
    const [states, connected] = [await this.#assistants.states(), this.#connected()];
    const { config } = this.#loaded ?? {};
    return states.map((s) => {
      const mine = connected.find((c) => c.profile === s.id && c.id === s.id);
      return { ...s, connected: mine !== undefined, model: mine?.model ?? "default", helper: config?.helpers.includes(s.id) ?? false, plans: config?.roles.planner === s.id && config?.roles.implementer !== s.id, builds: config?.roles.implementer === s.id };
    });
  }

  async #installAssistant(data: Json): Promise<Json> {
    if (data["confirm"] !== true) throw new ParseError("confirm the install before running it");
    const { id } = this.#assistants.get(String(data["id"] ?? ""));
    return this.#assistants.install(id);
  }

  async #connect(action: string | undefined, data: Json): Promise<Json[]> {
    const { id } = this.#assistants.get(String(data["id"] ?? ""));
    if (action === "disconnect") disconnectAssistant(this.#file, id);
    else {
      if (!this.#assistants.installed(id)) throw new ParseError("install it first, then look again");
      const model = data["model"] === undefined ? undefined : String(data["model"]).trim() || "default";
      if (model !== undefined && !ASSISTANT_MODEL.test(model)) throw new ParseError("that is not a model name");
      connectAssistant(this.#file, id, { model, helper: typeof data["helper"] === "boolean" ? data["helper"] : undefined, everything: data["everything"] === true, recommendedMode: this.#assistants.get(id).recommendedMode });
    }
    this.#load();
    return this.#assistantList();
  }

  // One entry per tool, however many profiles use it. Asking costs nothing: no model is involved.
  async #limits(refresh: boolean): Promise<Json[]> {
    const tools = new Map(this.#connected().map((c) => [c.id, c.label]));
    return Promise.all([...tools].map(async ([id, label]) => {
      const limits: Limits | null = await this.#assistants.limits(id, refresh);
      return { id, label, windows: limits?.windows ?? [], at: limits?.at ?? null, never: this.#assistants.get(id).noLimits !== null, why: limits === null ? this.#assistants.get(id).noLimits ?? "It did not say. Is it signed in?" : null };
    }));
  }

  #connections(): Json {
    const { config, suggestions } = this.#ready();
    return { chat: config.chat, canSuggest: suggestions.model(null) !== null, helpers: config.helpers, profiles: [...config.profiles.values()].map((p) => ({ name: p.name, model: this.#nameOf({ profile: p.name, model: p.model }), assistant: toolOf(p.baseUrl) !== null })),
      skills: skillStates(this.#skills, config.skills), skillsFolder: join(this.#home, "skills"),
      servers: [...config.mcp.values()].map((s) => ({ ...s, keySet: s.keyEnv === null ? null : Boolean(this.#o.env[s.keyEnv]) })) };
  }

  #saveConnections(data: Json): Json {
    this.#ready();
    const part = (key: string): Json | undefined => (isObject(data[key]) ? data[key] : undefined);
    const [skill, server, createSkill] = [part("skill"), part("server"), part("createSkill")];
    const deleteSkill = typeof data["deleteSkill"] === "string" ? data["deleteSkill"] : undefined;
    let skillToggle = skill === undefined ? undefined : { name: String(skill["name"]), on: skill["on"] === true };
    if (createSkill !== undefined) {
      const saved = this.#skills.save(String(createSkill["name"] ?? ""), String(createSkill["description"] ?? ""), String(createSkill["body"] ?? ""));
      if (createSkill["on"] !== false) skillToggle = { name: saved.name, on: true };
    }
    if (deleteSkill !== undefined) {
      this.#skills.remove(deleteSkill);
      skillToggle = { name: deleteSkill, on: false };
    }
    updateExtras(this.#file, { chat: part("chat"), rewards: part("rewards"), helpers: Array.isArray(data["helpers"]) ? data["helpers"].map(String) : undefined,
      skill: skillToggle,
      server: server === undefined ? undefined : { name: String(server["name"]), value: isObject(server["value"]) ? server["value"] : null } });
    this.#load();
    return this.#connections();
  }

  async #importGithubSkill(data: Json): Promise<Json> {
    this.#ready();
    const res = await fetchGitHubSkills(String(data["url"] ?? ""), this.#http);
    return res.kind === "skill" ? { kind: "skill", skill: res.skill } : { kind: "list", repo: res.repo, items: res.items };
  }

  async #testServer(name: string): Promise<Json> {
    const server = this.#ready().config.mcp.get(name);
    if (server === undefined) throw new ParseError("no such server");
    if (server.url === null) throw new ParseError("a program is started by an assistant, so it cannot be tried here");
    const all = await new McpClient(server, this.#http, this.#o.env).allTools();
    const allowed = (server.tools === "read" ? all.filter((t) => t.readOnly) : all).slice(0, 40);
    return {
      total: all.length,
      tools: allowed.map(({ name: tool, description, readOnly }) => ({ name: tool, description, readOnly })),
    };
  }

  #progressNow(): Json {
    const rewards = this.#loaded?.config.rewards ?? { on: true, goal: 3, sound: false, rest: [] };
    let [chats, helpers, messages, longestChat, reused, savedMs] = [0, 0, 0, 0, 0, 0];
    const models = new Set<string>();
    for (const s of this.#chats.list()) {
      try {
        const chat = this.#chats.get(s.id);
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
    const pad = this.#notepad.text();
    const tasks = (pad.match(/^[ \t]*[-*][ \t]+\[[xX]\]/gm) ?? []).length;
    const nextTask = /^[ \t]*[-*] \[ \][ \t]+(\S.*)$/m.exec(pad)?.[1]?.trim() ?? null;
    return { ...rewards, nextTask, last: this.#lastBuild(), ...this.#progress.read(rewards.goal, new Date(), { chats, helpers, tasks, models: models.size, messages, longestChat, reused, savedMs, projects: this.#loaded?.projects.list().length ?? 0 }, rewards.rest) };
  }

  // The user's latest build, to go on with. Demos and builds that went wrong are not worth coming back to.
  #lastBuild(): Json | null {
    for (const c of this.#chats.list()) {
      if (c.run === undefined || this.#demos.has(c.run)) continue;
      const status = this.#statusOf(c, this.#builds);
      return ["done", "stopped", "waiting"].includes(status ?? "") ? { chat: c.id, title: c.title, status, at: c.updated } : null;
    }
    return null;
  }

  // The folder with the page a build made, while the build's copy is still there.
  #pageOf(id: string): string | null {
    try {
      return pageFolder(String(this.#builds.info(id)["worktree"] ?? ""));
    } catch (error) {
      if (error instanceof ConfigError) return null;
      throw error;
    }
  }

  // Nothing secret is in it: a profile's key variable is left out, even though it is only a name (I12).
  #settings(): Json {
    if (!isFile(this.#file)) return { configured: false };
    const cfg = this.#rawConfig();
    if (cfg === null) return { configured: false, error: "config.json is not valid JSON" };
    const profiles = isObject(cfg["profiles"]) ? cfg["profiles"] : {};
    const figma = typeof cfg["figmaTokenEnv"] === "string" ? cfg["figmaTokenEnv"] : "FIGMA_TOKEN";
    return { configured: true, mode: currentMode(cfg), review: cfg["review"] ?? "full", modes: modeList(), first: primaryProfile(cfg), second: secondProfile(cfg), secondRoles: SECOND_ROLES,
      runMode: cfg["mode"] ?? "pipeline", figma: { env: figma, set: Boolean(this.#o.env[figma]) },
      profiles: Object.entries(profiles).map(([profile, p]) => ({ profile, model: isObject(p) ? p["model"] : null, baseUrl: isObject(p) ? p["baseUrl"] : null })) };
  }

  #saveSettings(data: Json): Reply {
    const text = (key: string): string | undefined => (data[key] == null ? undefined : String(data[key]));
    updateSettings(this.#file, { mode: text("mode"), runMode: text("runMode"), second: "second" in data ? text("second") || null : undefined });
    this.#load();
    return jsonReply(this.#settings());
  }

  async #doctor(project = ""): Promise<Json> {
    const repo = project === "" || this.#loaded === null ? null : this.#loaded.projects.find(project).path;
    const checks = await checkSetup({ configPath: this.#file, env: this.#o.env, repo, http: this.#http });
    return { ready: isReady(checks), project: repo === null ? null : project, checks };
  }

  #rawConfig(): Json | null {
    try {
      return readConfigJson(this.#file);
    } catch {
      return null;
    }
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
    const conversation = new Conversation({ config, chats: this.#chats, probe, stream: new AnyStream(new Stream(env), this.#assistants), http: this.#http, env, skills: this.#skills, desk: new NotepadDesk(this.#home), designStore: this.#designStore, guard: (chat) => this.reminding.guard(chat), agent: { place: this.#folderPlace(), carrier: this.#carrier, env: gateEnv(env), guard: (chat, profile, model) => this.#agentGuard(chat, profile, model),
      trusts: (profile) => { const tool = toolOf(profile.baseUrl); return tool !== null && this.#assistants.get(tool).ownCommands; } }, trusts: (profile, model) => { const auto = this.#autoTrusts(profile, model); return (this.#onlyAnswers(profile) || auto) && this.#trust.has(profile, model, auto); }, accept: (request) => this.#notepad.accept(request), folder: (name) => this.#readingCopy(name), tools: async (name, room) => {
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

  #designSavedList(query: Record<string, string>): Json {
    const chatId = (query["chat"] ?? "").trim() || "scratch";
    const { current, others } = this.#designStore.listFor(chatId);
    const titleOf = (id: string): string => (id === "scratch" ? "Scratchpad" : this.#chats.summaryOf(id)?.title ?? "Another chat");
    return {
      current: current.map((d) => ({ ...d, chatTitle: titleOf(d.chatId) })),
      others: others.map((d) => ({ ...d, chatTitle: titleOf(d.chatId) })),
    };
  }

  #designSavedMutate(data: Json): Json {
    if (typeof data["deleteId"] === "string" && data["deleteId"].trim() !== "") {
      return { deleted: this.#designStore.remove(data["deleteId"]) };
    }
    return { design: this.#designStore.save(data) as unknown as Json };
  }

  #designSavedShare(data: Json): Json {
    const chatId = String(data["chatId"] ?? "").trim();
    const designId = String(data["designId"] ?? "").trim();
    const allow = data["allow"] === true;
    return { permitted: this.#designStore.setPermission(chatId, designId, allow) };
  }
}

function modeList(): Json[] { return [...MODES].map(([id, { label, text }]) => ({ id, label, text })); }

function askFirst(plan: ProjectPlan, note: string | null = null): Reply { return jsonReply({ confirm: { ...plan, ...(note === null ? {} : { note }) } }, 409); }

function listOf(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

function keyName(given: unknown): string | null {
  const name = String(given ?? "");
  if (name !== "" && !ENV_NAME.test(name)) throw new ParseError("give the name of an env var, not a key");
  return name === "" ? null : name;
}
