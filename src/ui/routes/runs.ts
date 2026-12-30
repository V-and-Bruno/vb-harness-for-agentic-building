// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { Changes } from "../../changes.ts";
import { type Config, loadConfig } from "../../config.ts";
import { DEMO_REQUEST, demoEnv, runDemo } from "../../demo.ts";
import { ConfigError, GitError } from "../../errors.ts";
import type { Env } from "../../exec.ts";
import { isDir, join } from "../../fsx.ts";
import { gateEnv } from "../../gates/env.ts";
import { reattach } from "../../intake.ts";
import { type Json, isObject } from "../../parse.ts";
import type { Pipeline } from "../../pipeline.ts";
import { type Fix, fixView, setupFixes } from "../../project-setup.ts";
import { CHECKS_FIX, isPlainSite } from "../../projects.ts";
import { Git } from "../../repo/git.ts";
import { stringsOf } from "../../report/sources.ts";
import { isScoot } from "../../scoot/stack.ts";
import type { Builds } from "../builds.ts";
import { type Reply, bodyOf, errorReply, jsonReply, streamReply, textReply } from "../http.ts";
import { onlineOf } from "../publish.ts";
import { pageFolder, stillReply } from "../still.ts";
import { type Core, type Routes, branchOf } from "./core.ts";

export interface RunRouteNeeds extends Pick<Core, "builds" | "buildsOf" | "chats" | "demos" | "env" | "home" | "loaded" | "ready"> {
  applyFix: (fixes: readonly Fix[], path: string, data: Json) => Promise<Reply>;
  demoDir: string;
  pipelineFor: (config: Config, home: string, env: Env) => Pipeline;
}

/** Builds: following one, answering, stopping, its changes and the demo. */
export class RunRoutes {
  readonly #p: RunRouteNeeds;

  constructor(needs: RunRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/runs\/([\w-]+)\/events$/, (r, [id = ""]) => streamReply((events) => this.#p.buildsOf(id).events(id, Number(/^\d{1,9}$/.exec(r.query["after"] ?? "")?.[0] ?? 0), events))],
    ["GET", /^\/api\/runs\/([\w-]+)\/report$/, (_, [id = ""]) => textReply(this.#p.buildsOf(id).report(id), "text/markdown; charset=utf-8")],
    ["POST", /^\/api\/runs\/([\w-]+)\/answer$/, (r, [id = ""]) => {
      this.#p.buildsOf(id).answer(id, bodyOf(r)["answers"]);
      return jsonReply({ ok: true });
    }],
    ["POST", /^\/api\/runs\/([\w-]+)\/stop$/, (_, [id = ""]) => jsonReply({ stopping: this.#p.buildsOf(id).stop(id) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/resume$/, (_, [id = ""]) => jsonReply({ run: this.#p.buildsOf(id).resume(id) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/repair$/, (_, [id = ""]) => jsonReply({ run: this.#p.buildsOf(id).repair(id) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/note$/, (r, [id = ""]) => jsonReply({ note: this.#p.buildsOf(id).note(id, bodyOf(r)["text"]) })],
    ["POST", /^\/api\/runs\/([\w-]+)\/fix$/, (r, [id = ""]) => this.#runFix(id, bodyOf(r))],
    ["GET", /^\/api\/runs\/([\w-]+)\/changes$/, async (_, [id = ""]) => jsonReply(await this.#diff(id))],
    ["GET", /^\/api\/runs\/([\w-]+)\/still$/, (_, [id = ""]) => {
      const dir = this.pageOf(id);
      return dir === null ? errorReply(404, "this build has no page to show") : stillReply(dir);
    }],
    ["GET", /^\/api\/runs\/([\w-]+)\/files$/, async (_, [id = ""]) => jsonReply(await this.changes(id).files())],
    ["GET", /^\/api\/runs\/([\w-]+)\/file$/, async (r, [id = ""]) => jsonReply(await this.changes(id).read(r.query["path"]))],
    ["POST", /^\/api\/runs\/([\w-]+)\/file$/, async (r, [id = ""]) => {
      const { path, text, version } = bodyOf(r);
      return jsonReply(await this.changes(id, true).save(path, text, version));
    }],
    ["POST", /^\/api\/runs\/([\w-]+)\/check$/, async (_, [id = ""]) => jsonReply(await this.changes(id, true).check())],
    ["POST", /^\/api\/demo$/, (r) => this.#demo(bodyOf(r))],
  ];

  // The bundled project and a scripted model, shown in a chat like any build. Needs no model and no config.
  #demo(data: Json): Reply {
    const { id } = this.#p.chats.get(data["chat"]);
    const run = this.#p.demos.begin((runId, stop) => runDemo({ dir: this.#p.demoDir, env: this.#p.env, pipelineFor: this.#p.pipelineFor, runId, stop }));
    this.#p.chats.append(id, { role: "user", content: DEMO_REQUEST, mode: "build" });
    this.#p.chats.append(id, { role: "build", runId: run, project: "demo (scripted model)" });
    return jsonReply({ run });
  }

  // The one-click fixes for a failed run's project, and whether what was built can be previewed or published.
  async runExtras(run: Json): Promise<Json> {
    const loaded = this.#p.loaded();
    if (loaded === null) return {};
    const [repo, tree] = [String(run["repo"] ?? ""), String(run["worktree"] ?? "")];
    const setup = run["status"] === "failed" && isDir(repo) ? { setupFixes: (await this.#runFixes(repo, run)).map(fixView) } : {};
    const stack = isDir(repo) ? loaded.projects.stackFor(repo) : null;
    const scoot = stack !== null && isScoot(stack);
    const branch = branchOf(run);
    const kept = branch !== null && run["status"] === "done" && isDir(repo) ? await this.isKept(repo, branch) : false;
    return {
      ...setup,
      page: pageFolder(tree) !== null,
      canPreview: tree !== "" && isDir(tree) && (isPlainSite(tree) || (stack?.preview ?? null) !== null),
      isScoot: scoot,
      kept,
      online: scoot && isDir(repo) ? onlineOf(repo) : null,
    };
  }

  async isKept(repo: string, branch: string): Promise<boolean> {
    const loaded = this.#p.loaded();
    if (loaded === null) return false;
    try {
      const git = new Git({ env: gateEnv(this.#p.env, loaded.config.gateEnvAllow), cacheDir: join(this.#p.home, ".cache") });
      const unmerged = await git.run(["log", "-n", "1", "--format=%H", `HEAD..${branch}`], repo);
      return unmerged.trim() === "";
    } catch {
      return false;
    }
  }

  // When the project's only uncommitted changes are dependency files, committing them is the fix: a build cannot start
  // until the project is clean.
  async #runFixes(repo: string, run: Json): Promise<Fix[]> {
    const { projects } = this.#p.ready();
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
    const run = this.#p.buildsOf(id).info(id);
    const repo = String(run["repo"] ?? "");
    if (!isDir(repo)) throw new ConfigError("this run has no project folder to fix");
    return this.#p.applyFix(await this.#runFixes(repo, run), repo, data);
  }

  async #diff(id: string): Promise<Json> {
    const run = this.#p.buildsOf(id).info(id);
    const files = await this.changes(id).diff();
    const { edits, editChecks, branch } = run;
    return { files, branch, edits: Array.isArray(edits) ? edits.length : 0, checks: isObject(editChecks) ? editChecks["gates"] : null };
  }

  /** Resolve the home folder, config, and raw env for either a user build or a scripted demo build. */
  buildContext(builds: Builds): { home: string; config: Config; env: Env } {
    if (builds === this.#p.demos) {
      return { home: this.#p.demoDir, config: loadConfig(join(this.#p.demoDir, "config.json"), this.#p.env), env: demoEnv(this.#p.env) };
    }
    return { home: this.#p.home, config: this.#p.ready().config, env: this.#p.env };
  }

  changes(id: string, writing = false): Changes {
    const builds = this.#p.buildsOf(id);
    if (writing && builds.isRunning(id)) throw new ConfigError("the build is still going: wait for it, or stop it first");
    const { home, config, env } = this.buildContext(builds);
    return new Changes(reattach({ config, store: builds.store(id), env, cacheDir: join(home, ".cache") }));
  }

  // The folder with the page a build made, while the build's copy is still there.
  pageOf(id: string): string | null {
    try {
      return pageFolder(String(this.#p.builds.info(id)["worktree"] ?? ""));
    } catch (error) {
      if (error instanceof ConfigError) return null;
      throw error;
    }
  }
}
