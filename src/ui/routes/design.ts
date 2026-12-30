// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import type { Changes } from "../../changes.ts";
import type { Config } from "../../config.ts";
import { ConfigError, ParseError } from "../../errors.ts";
import type { Env } from "../../exec.ts";
import { isDir, isFile, join, realpath } from "../../fsx.ts";
import { gateEnv } from "../../gates/env.ts";
import type { Stack } from "../../gates/gate.ts";
import { Runner } from "../../gates/runner.ts";
import { reattach } from "../../intake.ts";
import type { Json } from "../../parse.ts";
import { ScootTools } from "../../scoot/tools.ts";
import type { Builds } from "../builds.ts";
import { parseDesignPdfInput, saveDesignPdf } from "../design-pdf.ts";
import type { DesignStore } from "../design-store.ts";
import { type DesignDirections, directionKey, inspectDesignState, patchCssRootTokens, patchScootJsonText, resolveSafeDesignPath, validateDesignTokens } from "../design.ts";
import { type Reply, type Request, bodyOf, errorReply, jsonReply } from "../http.ts";
import type { Previews } from "../previews.ts";
import { type Core, type Routes, askFirst } from "./core.ts";

export interface DesignRouteNeeds extends Pick<Core, "buildsOf" | "chats" | "env" | "home" | "ready"> {
  buildContext: (builds: Builds) => { home: string; config: Config; env: Env };
  changes: (id: string, writing?: boolean) => Changes;
  designStore: DesignStore;
  directions: DesignDirections;
  previews: Previews;
}

/** Apply validated VB Scoot design tokens through ScootTools, throwing ParseError on rejection. */
async function applyScootTokens(scoot: ScootTools, tokens: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(tokens)) {
    const out = await scoot.call("scoot_design", { name, value });
    if (!out.ok) throw new ParseError(out.text);
  }
}

/** The design playground: what a project looks like now, and trying other colours and fonts on a build or a preview, never on the project itself (I11). */
export class DesignRoutes {
  readonly #p: DesignRouteNeeds;

  constructor(needs: DesignRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/design\/state$/, async (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(await this.#designState(r.query)))],
    ["POST", /^\/api\/design\/tokens$/, async (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : this.#designTokens(bodyOf(r)))],
    ["GET", /^\/api\/design\/directions$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designDirectionsGet(r.query)))],
    ["POST", /^\/api\/design\/directions$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designDirectionsSave(bodyOf(r))))],
    ["POST", /^\/api\/design\/pdf$/, (r) => (r.remote ? errorReply(403, "design export is only available on this computer") : jsonReply(saveDesignPdf(parseDesignPdfInput(bodyOf(r)), this.#p.env)))],
    ["GET", /^\/api\/design\/saved$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedList(r.query)))],
    ["POST", /^\/api\/design\/saved$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedMutate(bodyOf(r))))],
    ["POST", /^\/api\/design\/saved\/share$/, (r) => (r.remote ? errorReply(403, "design playground is only available on this computer") : jsonReply(this.#designSavedShare(bodyOf(r))))],
  ];

  async #designTarget(query: { project?: string; run?: string }): Promise<{ root: string; project: string; runId: string | null; stack: Stack | null; previewUrl: string | null }> {
    const { projects } = this.#p.ready();
    const running = await this.#p.previews.list();
    const runId = (query.run ?? "").trim();
    if (runId !== "") {
      const run = this.#p.buildsOf(runId).info(runId);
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
    const changes = this.#p.changes(target.runId, true);
    if (state.kind === "scoot") {
      const builds = this.#p.buildsOf(target.runId);
      const { home, config, env: rawEnv } = this.#p.buildContext(builds);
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
    const workspacesRoot = join(this.#p.home, "workspaces");
    const previewDir = join(workspacesRoot, `preview-${target.project}`);
    if (!isDir(previewDir) || !realpath(previewDir).startsWith(`${realpath(workspacesRoot)}/`)) {
      throw new ConfigError("start a preview first before applying tokens to the preview copy");
    }
    if (state.kind === "scoot") {
      const full = resolveSafeDesignPath(previewDir, "vbs.json", target.stack?.protectedPaths ?? []);
      if (isFile(join(previewDir, "node_modules/vb-scoot/package.json"))) {
        const env = gateEnv(this.#p.env, this.#p.ready().config.gateEnvAllow);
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
    return this.#p.directions.get(key) as unknown as Json;
  }

  #designDirectionsSave(data: Json): Json {
    const key = directionKey(typeof data["project"] === "string" ? data["project"] : undefined, typeof data["chat"] === "string" ? data["chat"] : undefined);
    if (data["reset"] === true) return this.#p.directions.reset(key) as unknown as Json;
    return this.#p.directions.save(key, data["directions"]) as unknown as Json;
  }

  #designSavedList(query: Record<string, string>): Json {
    const chatId = (query["chat"] ?? "").trim() || "scratch";
    const { current, others } = this.#p.designStore.listFor(chatId);
    const titleOf = (id: string): string => (id === "scratch" ? "Scratchpad" : this.#p.chats.summaryOf(id)?.title ?? "Another chat");
    return {
      current: current.map((d) => ({ ...d, chatTitle: titleOf(d.chatId) })),
      others: others.map((d) => ({ ...d, chatTitle: titleOf(d.chatId) })),
    };
  }

  #designSavedMutate(data: Json): Json {
    if (typeof data["deleteId"] === "string" && data["deleteId"].trim() !== "") {
      return { deleted: this.#p.designStore.remove(data["deleteId"]) };
    }
    return { design: this.#p.designStore.save(data) as unknown as Json };
  }

  #designSavedShare(data: Json): Json {
    const chatId = String(data["chatId"] ?? "").trim();
    const designId = String(data["designId"] ?? "").trim();
    const allow = data["allow"] === true;
    return { permitted: this.#p.designStore.setPermission(chatId, designId, allow) };
  }
}
