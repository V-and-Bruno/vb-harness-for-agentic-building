// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ConfigError } from "../errors.ts";
import * as exec from "../exec.ts";
import { absolute, isDir, isFile, join, sharingSafe, slash } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

// The three programs Documentation starts, with fixed arguments: npm once, Astro for each site, and the user's own browser for a PDF. No word of a
// model or of a page is ever part of a command.

/** The site's parts that are the same for every documentation. */
export const TEMPLATE = slash(fileURLToPath(new URL("../../documentation", import.meta.url)));
const NEEDS_NODE = [22, 23, 4];
export const INSTALL_WORDS = "about 235 MB, once, in VB Harness's own folder";

const versions = (): string => {
  const { dependencies } = JSON.parse(fs.readFileSync(join(TEMPLATE, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  return `${dependencies["@astrojs/starlight"]}-${dependencies["astro"]}`;
};

export class DocsTools {
  readonly #env: exec.Env;
  readonly #dir: string;
  #installing: Promise<void> | null = null;

  /** @param env for children, without keys (I5) */
  constructor(home: string, env: exec.Env) {
    this.#dir = join(home, "documentation");
    this.#env = { ...env, ASTRO_TELEMETRY_DISABLED: "1", NO_COLOR: "1" };
  }

  /** Where the fixed versions are, whether or not they are installed. */
  get kit(): string { return join(this.#dir, `kit-${versions()}`); }
  get isReady(): boolean { return isFile(join(this.kit, "ready")); }
  get isInstalling(): boolean { return this.#installing !== null; }
  siteOf(id: string): string { return join(this.kit, "sites", id); }

  /** Install the fixed versions, once. A copy counts only after it made a site: npm can call a broken one finished. */
  async install(): Promise<void> {
    if (this.isReady) return;
    this.#installing ??= this.#install().finally(() => { this.#installing = null; });
    return this.#installing;
  }

  async #install(): Promise<void> {
    const old = (await this.#run(["node", "--version"], this.#home(), 20)).stdout.replace(/^v/, "").split(".").map(Number);
    if (old.length < 3 || NEEDS_NODE.reduce((sign, n, i) => sign || Math.sign(old[i]! - n), 0) < 0) throw new ConfigError(`Documentation needs Node.js ${NEEDS_NODE.join(".")} or newer; this computer has ${old.join(".")}`);
    const fresh = join(this.#dir, `new-${randomBytes(4).toString("hex")}`);
    try {
      fs.mkdirSync(fresh, { recursive: true });
      for (const f of ["package.json", "package-lock.json"]) fs.copyFileSync(join(TEMPLATE, f), join(fresh, f));
      const got = await this.#run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], fresh, 900);
      if (!got.success) throw new ConfigError(`the download did not work: ${lastWords(got)}`);
      const trial = join(fresh, "sites", "trial");
      fs.cpSync(TEMPLATE, trial, { recursive: true, filter: (from) => !/^\/book(?:\/|$)|package(?:-lock)?\.json$|node_modules/.test(slash(from).slice(TEMPLATE.length)) });
      fs.mkdirSync(join(trial, "src", "content", "docs"), { recursive: true });
      fs.writeFileSync(join(trial, "package.json"), sitePackage());
      fs.writeFileSync(join(trial, "book.json"), JSON.stringify({ title: "Trial", promise: "", language: { label: "English", code: "en" }, pages: { index: 1 }, pictures: {}, sidebar: [] }));
      fs.writeFileSync(join(trial, "src", "look.css"), "");
      fs.writeFileSync(join(trial, "src", "content", "docs", "index.md"), "---\ntitle: Trial\n---\nIt works.\n");
      await this.#astro(fresh, trial);
      fs.rmSync(trial, { recursive: true, force: true });
      fs.writeFileSync(join(fresh, "ready"), "");
      fs.rmSync(this.kit, { recursive: true, force: true });
      sharingSafe(() => fs.renameSync(fresh, this.kit));
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  }

  /** Make the site in <site>/dist. @throws ConfigError with the tool's own words */
  async build(site: string, signal?: AbortSignal): Promise<void> {
    if (!this.isReady) throw new ConfigError("the parts for Documentation are not installed yet");
    await this.#astro(this.kit, site, signal);
  }

  async #astro(kit: string, site: string, signal?: AbortSignal): Promise<void> {
    fs.rmSync(join(site, "dist"), { recursive: true, force: true });
    const res = await this.#run(["node", join(kit, "node_modules", "astro", "bin", "astro.mjs"), "build"], site, 180, signal);
    if (!res.success || !isFile(join(site, "dist", "index.html"))) throw new ConfigError(`the site could not be made: ${lastWords(res)}`);
  }

  /** A browser of this computer that can write a PDF, or null. */
  get browser(): string | null {
    const from = (name: string, rest: string): string[] => { const dir = exec.envLookup(this.#env, name) ?? process.env[name]; return dir ? [join(absolute(dir), rest)] : []; };
    const places = process.platform === "win32" ? ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe", "BraveSoftware/Brave-Browser/Application/brave.exe"].flatMap((p) => ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"].flatMap((n) => from(n, p)))
      : process.platform === "darwin" ? ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
      : ["google-chrome", "google-chrome-stable", "microsoft-edge", "chromium", "chromium-browser", "brave-browser"].flatMap((n) => exec.resolveExecutable(n, { path: exec.envLookup(this.#env, "PATH") }) ?? []);
    return places.find(isFile) ?? null;
  }

  /** @param url a page on 127.0.0.1. @param file where the PDF goes. @throws ConfigError */
  async pdf(url: string, file: string): Promise<void> {
    const { browser } = this;
    if (browser === null) throw new ConfigError("no Edge, Chrome or Chromium was found on this computer");
    if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w./-]*$/.test(url)) throw new ConfigError("a PDF is only made from a page of this computer");
    // A profile of its own: the user's browser may be open, and its extensions and sign-ins have no business here.
    const profile = join(this.#dir, `browser-${randomBytes(4).toString("hex")}`);
    try {
      const res = await this.#run([browser, "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions", "--disable-sync", `--user-data-dir=${profile}`, "--no-pdf-header-footer", "--generate-pdf-document-outline", `--print-to-pdf=${file}`, url], this.#dir, 120);
      if (!isFile(file)) throw new ConfigError(`the browser made no PDF: ${lastWords(res)}`);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  #home(): string {
    fs.mkdirSync(this.#dir, { recursive: true });
    return this.#dir;
  }

  #run(argv: readonly string[], cwd: string, timeoutSec: number, signal?: AbortSignal): Promise<exec.ExecResult> {
    if (!isDir(cwd)) throw new ConfigError("the folder for Documentation is gone");
    return exec.run(argv, { cwd, env: this.#env, timeoutSec, maxOutput: 200_000, ...(signal === undefined ? {} : { signal }) });
  }
}

/** Astro bundles what the site itself names. */
export const sitePackage = (): string => {
  const raw: unknown = JSON.parse(fs.readFileSync(join(TEMPLATE, "package.json"), "utf8"));
  return JSON.stringify({ private: true, type: "module", dependencies: (isObject(raw) ? raw as Json : {})["dependencies"] });
};
const lastWords = (r: exec.ExecResult): string => (r.timedOut ? "it took too long" : `${r.stdout}\n${r.stderr}`.trim().split("\n").filter((l) => !/^\s*at /.test(l)).slice(-6).join("\n").slice(-600) || "it gave no reason");
