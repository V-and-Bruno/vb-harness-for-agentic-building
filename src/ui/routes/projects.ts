// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../../errors.ts";
import { gateEnv } from "../../gates/env.ts";
import type { Json } from "../../parse.ts";
import { type Fix, fixCommand, runFix } from "../../project-setup.ts";
import { CHECKS_FIX, openProjectFolder, pickFolder } from "../../projects.ts";
import { isScoot } from "../../scoot/stack.ts";
import { type Reply, bodyOf, errorReply, jsonReply } from "../http.ts";
import { onlineOf } from "../publish.ts";
import { type Routes, type Core, askFirst } from "./core.ts";

export type ProjectRouteNeeds = Pick<Core, "env" | "load" | "ready">;

/** Projects: finding, linking, making and opening them, and their one-click fixes. */
export class ProjectRoutes {
  readonly #p: ProjectRouteNeeds;

  constructor(needs: ProjectRouteNeeds) { this.#p = needs; }

  readonly routes: Routes = [
    ["GET", /^\/api\/projects$/, async () => {
      const { projects } = this.#p.ready();
      return jsonReply(await Promise.all(projects.list().map(async (p) => {
        const status = await projects.status(p.path, p.name);
        const stack = projects.stackFor(p.path);
        const scoot = stack !== null && isScoot(stack);
        return { ...status, linked: p.linked, publish: scoot, online: scoot ? onlineOf(p.path) : null };
      })));
    }],
    ["POST", /^\/api\/projects\/(validate|link|unlink|clone|create|fix|pick|init-git|open)$/, (r, [action]) => (r.remote && action === "open" ? errorReply(403, "opening folders is only available on this computer") : this.#projectAction(action, bodyOf(r)))],
  ];

  // Clone and create download code, and fixes run commands: they need "confirm": true, which the page sends after the
  // user accepted a dialog showing the exact command. Without it the answer is that command (409).
  async #projectAction(action: string | undefined, data: Json): Promise<Reply> {
    if (action === "pick") return jsonReply({ path: await pickFolder(this.#p.env) });
    const { projects } = this.#p.ready();
    const [name, path] = [String(data["name"] ?? ""), String(data["path"] ?? "")];
    const confirmed = data["confirm"] === true;
    const show = async (p: { name: string; path: string; linked: boolean }): Promise<Reply> => jsonReply({ ...(await this.#p.ready().projects.status(p.path, p.name)), linked: p.linked });
    switch (action) {
      case "open": {
        const project = projects.find(name);
        await openProjectFolder(project.path, this.#p.env);
        return jsonReply({ ok: true });
      }
      case "validate": return jsonReply(await projects.status(path));
      case "init-git": return confirmed ? jsonReply(await projects.initGit(path)) : askFirst(projects.initGitPlan(path));
      case "fix": {
        const project = projects.find(name);
        return this.applyFix(await projects.fixesFor(project.path), project.path, data);
      }
      case "link": {
        const project = projects.link(path, data["addChecks"] === true);
        this.#p.load();
        return show(project);
      }
      case "unlink":
        projects.unlink(name);
        this.#p.load();
        return jsonReply({ ok: true });
      case "clone": {
        const url = String(data["url"] ?? "");
        if (!confirmed) return askFirst(projects.clonePlan(url, name));
        const project = await projects.clone(url, name);
        this.#p.load();
        return show(project);
      }
      default: {
        const template = String(data["template"] || "scoot");
        if (!confirmed) return askFirst(projects.createPlan(name, template));
        const project = await projects.create(name, template);
        this.#p.load();
        return show(project);
      }
    }
  }

  // The command runs in the project folder with the gates' scrubbed environment.
  async applyFix(fixes: readonly Fix[], path: string, data: Json): Promise<Reply> {
    const fix = fixes.find((f) => f.id === data["fix"]);
    if (fix === undefined) throw new ParseError("that fix is not needed any more");
    const { projects, config } = this.#p.ready();
    const isChecks = fix.id === CHECKS_FIX;
    if (data["confirm"] !== true) {
      const plan = { action: fix.label, command: isChecks ? fix.steps.map((argv) => fixCommand({ ...fix, steps: [argv] })).join("\n") : fixCommand(fix), target: projects.display(path) };
      return askFirst(plan, isChecks ? "These commands will decide whether each change is kept. They run in a copy of the project on every build. This only adds them to your config; nothing runs now." : null);
    }
    if (isChecks) {
      const added = projects.addChecks(path);
      this.#p.load();
      return jsonReply({ ok: true, label: fix.label, output: added.join("\n") });
    }
    return jsonReply({ ...(await runFix(fix, path, gateEnv(this.#p.env, config.gateEnvAllow))), label: fix.label });
  }
}
