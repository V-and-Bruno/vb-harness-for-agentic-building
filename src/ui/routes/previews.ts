// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ConfigError, GitError } from "../../errors.ts";
import type { Env } from "../../exec.ts";
import { dirname, isDir, join, realpath } from "../../fsx.ts";
import { gateEnv } from "../../gates/env.ts";
import type { Stack } from "../../gates/gate.ts";
import { Runner } from "../../gates/runner.ts";
import type { Json } from "../../parse.ts";
import { isPlainSite } from "../../projects.ts";
import { Git } from "../../repo/git.ts";
import { mirror } from "../../repo/mirror.ts";
import { isProtected } from "../../repo/paths.ts";
import { topLevel } from "../../repo/worktree.ts";
import { isScoot } from "../../scoot/stack.ts";
import { ScootTools } from "../../scoot/tools.ts";
import { SECRETS } from "../chat-tools.ts";
import { type Reply, bodyOf, errorReply, jsonReply } from "../http.ts";
import type { Previews } from "../previews.ts";
import type { Publisher } from "../publish.ts";
import { type Core, type Routes, branchOf } from "./core.ts";

const NO_PREVIEW = "no preview command for this project: set \"preview\" in its stack in config.json";

export interface PreviewRouteNeeds extends Pick<Core, "buildsOf" | "env" | "home" | "ready"> {
  isKept: (repo: string, branch: string) => Promise<boolean>;
  previews: Previews;
  publisher: Publisher;
}

/** Previews of a project or a build, and publishing a VB Scoot site. */
export class PreviewRoutes {
  readonly #p: PreviewRouteNeeds;

  constructor(needs: PreviewRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/previews$/, async () => jsonReply(await this.#p.previews.list())],
    ["POST", /^\/api\/previews\/start$/, (r) => this.#preview(bodyOf(r))],
    ["POST", /^\/api\/previews\/stop$/, async (r) => jsonReply({ stopped: await this.#p.previews.stop(String(bodyOf(r)["key"])) })],
    ["GET", /^\/api\/publish$/, async (r) => (r.remote ? errorReply(403, "publishing is only available on this computer") : jsonReply(await this.#publishState(r.query)))],
    ["POST", /^\/api\/publish\/press$/, (r) => (r.remote ? errorReply(403, "publishing is only available on this computer") : jsonReply(this.#publishPress(bodyOf(r))))],
  ];

  #scootProject(name: string): { name: string; path: string } {
    const { projects } = this.#p.ready();
    const project = projects.find(name);
    const stack = projects.stackFor(project.path);
    if (stack === null || !isScoot(stack)) throw new ConfigError(`${project.name} is not a VB Scoot project`);
    return { name: project.name, path: project.path };
  }

  async #publishState(query: Record<string, string>): Promise<Json> {
    const { projects } = this.#p.ready();
    const runId = query["run"] ?? "";
    let branch: string | null = null;
    let runRepo = "";
    let projectName = query["project"] ?? "";
    if (runId !== "") {
      const run = this.#p.buildsOf(runId).info(runId);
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
    const kept = branch === null ? true : await this.#p.isKept(path, branch);
    return { ...this.#p.publisher.view(name, path), kept, branch };
  }

  #publishPress(data: Json): Json {
    const { name, path } = this.#scootProject(String(data["project"] ?? ""));
    return { ...this.#p.publisher.press(name, path, data, this.#p.env) };
  }

  // {"project": name} serves a copy of the project's last commit, {"run": id} what a build made.
  async #preview(data: Json): Promise<Reply> {
    const { projects, config } = this.#p.ready();
    const env = gateEnv(this.#p.env, config.gateEnvAllow);
    if (data["run"] !== undefined) {
      const id = String(data["run"]);
      const run = this.#p.buildsOf(id).info(id);
      const cwd = String(run["worktree"] ?? "");
      if (!isDir(cwd)) throw new ConfigError("this build's copy was removed: preview the project instead");
      const argv = projects.stackFor(String(run["repo"]))?.preview ?? null;
      if (argv === null && !isPlainSite(cwd)) throw new ConfigError(NO_PREVIEW);
      return jsonReply(await this.#p.previews.start(`run:${id}`, { argv, cwd, env, label: `build ${id}` }));
    }
    const { name, path } = projects.find(String(data["project"] ?? ""));
    const stack = projects.stackFor(path);
    if (stack === null || (stack.preview === null && !isPlainSite(path))) throw new ConfigError(NO_PREVIEW);
    await this.#p.previews.stop(`project:${name}`);
    const cwd = await this.#previewCopy(name, path, stack, env);
    return jsonReply(await this.#p.previews.start(`project:${name}`, { argv: stack.preview, cwd, env, label: `${name} (its last commit)` }));
  }

  // The last commit of a project in a folder of its own, for an assistant to read: files git does not track are never
  // there, and those that look like secrets are taken out. Kept until the project has a new commit.
  async readingCopy(name: string): Promise<string> {
    const { projects, config } = this.#p.ready();
    const { path } = projects.find(name);
    const git = new Git({ env: gateEnv(this.#p.env, config.gateEnvAllow), cacheDir: join(this.#p.home, ".cache") });
    const top = await topLevel(path, git);
    if (realpath(top) !== realpath(path)) throw new ConfigError(`${name}: not the top folder of a git repository`);
    const dir = join(this.#p.home, "workspaces", `reading-${name}`);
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
    const git = new Git({ env, cacheDir: join(this.#p.home, ".cache") });
    const top = await topLevel(path, git);
    const parent = join(this.#p.home, "workspaces");
    fs.mkdirSync(parent, { recursive: true });
    const used = [name, ...(await this.#p.previews.list()).flatMap((p) => (p.key.startsWith("project:") ? [p.key.slice(8)] : []))];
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
}
