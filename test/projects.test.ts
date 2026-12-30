// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { loadConfig } from "../src/config.ts";
import { type Check, checkSetup } from "../src/doctor.ts";
import * as exec from "../src/exec.ts";
import type { Env } from "../src/exec.ts";
import { delimiter } from "node:path";
import { join, realpath } from "../src/fsx.ts";
import { suggestStack } from "../src/gates/suggest.ts";
import type { HttpLike } from "../src/model/http.ts";
import type { Json } from "../src/parse.ts";
import { Projects } from "../src/projects.ts";
import { SAMPLE_WORDS, starterFiles } from "../src/starter.ts";
import { FakeLlm } from "./support/fake-llm.ts";
import { NODE, git, makeRepo, parallelTest as test, withDir, writeFiles } from "./support/helpers.ts";
import { FILES } from "./support/run-fixture.ts";

const STACK: Json = { detect: ["astro.config.mjs"], protectedPaths: [".env*"], gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"] } } };

interface P { tmp: string; home: string; repo: string; env: Env; configPath: string; projects: Projects; saved(): Json; committed(dir: string): Promise<void> }
const withProjects = (body: (p: P) => Promise<void> | void) => withDir(async (tmp) => {
  const home = join(tmp, "harness");
  const configPath = join(home, "config.json");
  writeFiles(home, { "config.json": JSON.stringify({ profiles: { default: { baseUrl: "http://127.0.0.1:9/v1" } }, stacks: { astro: STACK } }) });
  const { repo, env: g } = await makeRepo(tmp, { ...FILES, "package-lock.json": JSON.stringify({ packages: { "node_modules/astro": { version: "7.4.0" } } }),
    "package.json": JSON.stringify({ dependencies: { astro: "^7.4.0" } }) });
  const env: Env = { ...g, HOME: tmp, USERPROFILE: tmp };
  await body({ tmp, home, repo, env, configPath, projects: new Projects({ home, configPath, config: loadConfig(configPath, env), env }),
    saved: () => JSON.parse(fs.readFileSync(configPath, "utf8")) as Json,
    committed: async (dir) => {
      await git(dir, env, "init", "-q", "-b", "main");
      await git(dir, env, "add", "-A");
      await git(dir, env, "-c", "user.name=Harness Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init");
    } });
});

test("a clean repository is described without its absolute path", () => withProjects(async ({ projects, repo, tmp }) => {
  const s = await projects.status(repo);
  assert.deepEqual([s.name, s.display, s.git, s.branch, s.clean, s.stack, s.version, s.error], ["repo", "~/repo", true, "main", true, "astro", "7.4.0", null]);
  assert.ok(!s.display.includes(tmp));
  const long = projects.display(`/srv/${"x".repeat(80)}/project`);
  assert.ok(long.length <= 48 && long.includes("…"));
}));

test("pasted paths are checked, with precise errors", () => withProjects(async ({ projects, repo, tmp }) => {
  fs.mkdirSync(join(tmp, "plain"));
  for (const [path, error] of [["", "paste the folder's full path"], ["relative/path", "use a full path"], [join(tmp, "missing"), "no folder at that path"], [join(tmp, "plain"), "not a git repository"],
    [join(repo, "src"), "this folder is inside the repository ~/repo; use its top folder"]] as const) assert.ok((await projects.status(path)).error?.includes(error), path);
  writeFiles(repo, { "notes.txt": "draft" });
  const dirty = await projects.status(repo);
  assert.deepEqual([dirty.clean, dirty.error], [false, "uncommitted changes: commit or stash them before a build"]);
}));

test("linking keeps a name in config, once, and refuses the harness itself", () => withProjects(async ({ projects, repo, tmp, home, saved }) => {
  const p = projects.link(repo);
  assert.deepEqual([p.name, p.linked, saved()["projects"]], ["repo", true, [{ name: "repo", path: realpath(repo) }]]);
  assert.deepEqual(projects.link(repo), p);
  const { repo: other } = await makeRepo(join(tmp, "b"));
  assert.equal(projects.link(other).name, "repo-2");
  fs.mkdirSync(join(home, "workspaces/r1"), { recursive: true });
  assert.throws(() => projects.link(join(home, "workspaces/r1")), /part of the harness itself/);
  assert.throws(() => projects.link("relative"), { name: "ParseError" });
  projects.unlink("repo");
  fs.mkdirSync(join(home, "projects/site"), { recursive: true });
  assert.deepEqual(projects.list().map((x) => [x.name, x.linked]), [["repo-2", true], ["site", false]]);
  assert.equal((await projects.status(join(home, "projects/site"))).display, "projects/site");
}));

test("downloads name the exact command, and take https addresses only", () => withProjects(({ projects }) => {
  assert.deepEqual({ ...projects.clonePlan("https://example.com/owner/site.git") },
    { action: "clone", command: "git clone --depth 1 -- https://example.com/owner/site.git projects/site", target: "projects/site" });
  for (const url of ["git@github.com:owner/site.git", "http://example.com/x.git", "file:///etc/x", "https://example.com/x.git --upload-pack=x", "-https://example.com/x", "ssh://example.com/x"]) {
    assert.throws(() => projects.clonePlan(url), { name: "ParseError" }, url);
  }
  assert.throws(() => projects.clonePlan("https://example.com/x.git", "../escape"), { name: "ParseError" });
  const astro = projects.createPlan("my-site", "astro");
  assert.ok(projects.createPlan("x").command.startsWith("npm create vb-scoot@latest x "), "the recommended one, when nobody chose");
  assert.equal(astro.target, "projects/my-site");
  for (const part of ["npm create astro@latest my-site -- --template minimal --install --no-git --yes", "npm install --save-dev --ignore-scripts @astrojs/check typescript"]) assert.ok(astro.command.includes(part), part);
  for (const [template, words] of [["nextjs", "create-next-app"], ["vite", "create vite"], ["blank", "no downloads"],
    ["scoot", "npm create vb-scoot@latest my-scoot -- --mode static   (in projects/), which also downloads VB Scoot"], ["scoot-web", "npm create vb-scoot@latest my-scoot-web -- --mode web "]] as const) assert.ok(projects.createPlan(`my-${template}`, template).command.includes(words), template);
  const targets = [["my.site", "scoot", "my-site"], ["Bäckerei Müller & Söhne 2026!", "scoot", "Backerei-Muller-Sohne-2026"], ["Joe's café", "blank", "Joes-cafe"], ["Big Shop", "nextjs", "big-shop"], ["v1.2", "blank", "v1.2"], ["a".repeat(90), "scoot", "a".repeat(60)]] as const;
  for (const [said, template, folder] of targets) assert.equal(projects.createPlan(said, template).target, `projects/${folder}`);
  for (const no of ["", "  ", "!!", "../x", "a/b", "C:\\x", ".git", "con", "مخبز"]) assert.throws(() => projects.createPlan(no), { name: "ParseError" }, no);
  assert.throws(() => projects.createPlan("my-x", "unknown"), { name: "ParseError" });
}));

test("a blank project is ready to build in, and a plain folder can become one", () => withProjects(async ({ projects, tmp }) => {
  const made = await projects.create("quick-site", "blank");
  assert.equal((await projects.status(made.path, made.name)).preview, true, "it can be looked at right away");
  assert.ok(made.name === "quick-site" && fs.existsSync(join(made.path, "index.html")));
  assert.equal((await projects.status(made.path)).error, null);
  const plain = join(tmp, "fresh-folder");
  writeFiles(plain, { "package.json": JSON.stringify({ scripts: { test: "node -e 0", dev: "vite" } }) });
  const plan = projects.initGitPlan(plain);
  assert.ok(plan.command.includes("git init") && plan.command.includes(".gitignore"));
  const ready = await projects.initGit(plain);
  assert.deepEqual([ready.git, ready.clean], [true, true]);
  const ignored = fs.readFileSync(join(plain, ".gitignore"), "utf8");
  for (const p of [".env", ".env.*", "!.env.example", "*.pem", "*.key", ".DS_Store"]) assert.ok(ignored.includes(p), p);
  const s = await projects.status(projects.link(plain, true).path);
  assert.deepEqual([s.error, s.preview], [null, true], "the dev script turns the preview on");
}));

test("a new website starts with a finished design that a small model can fill in", () => {
  const { "index.html": page = "", "style.css": style = "" } = starterFiles("quick-site");
  assert.ok(Buffer.byteLength(page) < 4096, "small enough to be sent back whole (rewriteMaxBytes)");
  assert.ok(page.includes("<title>Quick Site</title>") && !page.includes("NAME"));
  const classes = new Set([...page.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(" ")));
  for (const c of classes) assert.ok(style.includes(`.${c}`), `the design knows .${c}`);
  const looks = /Looks: ([^.]+)\./.exec(page)![1]!.split(", ");
  assert.ok(looks.length >= 5);
  for (const look of looks.filter((l) => l !== "warm")) assert.ok(style.includes(`[data-look="${look}"]`), look);
  assert.match(style, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(page + style, /https?:|url\(/, "it needs nothing from the internet");
  assert.doesNotMatch(page + style, /SPDX|Copyright/, "the page belongs to its maker");
});

test("a new website's check fails while sample words are left on a page that was started", () => withDir(async (dir) => {
  const files = starterFiles("site");
  writeFiles(dir, files);
  const check = async (page: string): Promise<string | null> => {
    fs.writeFileSync(join(dir, "index.html"), page);
    const r = await exec.run([NODE, "check-page.mjs"], { cwd: dir, env: { ...process.env } as exec.Env, timeoutSec: 20 });
    return r.success ? null : r.stdout;
  };
  const page = files["index.html"]!;
  for (const words of SAMPLE_WORDS) assert.ok(page.includes(words), words);
  assert.equal(await check(page), null, "nobody has touched it yet");
  assert.match((await check(page.replace("A short, bold", "Fresh, warm")))!, /^index\.html:\d+: sample words are still there: "A few words/);
  const done = SAMPLE_WORDS.reduce((text, words) => text.replaceAll(words, "Real"), page);
  assert.equal(await check(done), null);
  assert.equal(await check(done.replace("Real", "10 am to 10 pm, $100")), null, "real times and prices are not sample words");
  assert.deepEqual(suggestStack(dir)?.stack.protectedPaths.includes("check-page.mjs"), true, "a build cannot change its own check");
}));

// A user pointed the harness at a project no stack matches and got "no configured stack matches".
test("a project without a stack is offered its own checks; nothing is added until asked", () => withProjects(async ({ projects, tmp, repo, env, configPath, saved, committed }) => {
  const dir = join(tmp, "ruby-tool");
  writeFiles(dir, { "bin/check": "#!/usr/bin/env ruby\nexit 0\n" });
  await committed(dir);
  projects.link(dir);
  const before = fs.readFileSync(configPath, "utf8");
  const s = await projects.status(dir);
  assert.match(s.error ?? "", /no checks are set up/);
  assert.deepEqual(s.fixes.map((f) => [f.id, f.label, f.command]), [["checks", "Set up checks (Ruby)", "ruby bin/check"]]);
  assert.equal(fs.readFileSync(configPath, "utf8"), before);
  assert.deepEqual(projects.addChecks(dir), ["check: ruby bin/check"]);
  const after = await projects.status(dir);
  assert.deepEqual([after.error, after.stack], [null, "ruby-tool"]);
  assert.equal(((saved()["stacks"] as Json)["ruby-tool"] as Json)["project"], realpath(dir));
  assert.equal((await projects.status(repo)).stack, "astro", "other projects keep their checks");
  assert.equal(await git(dir, env, "status", "--porcelain"), "", "the project itself is not changed");
  assert.throws(() => projects.addChecks(dir), /already has checks/);
  const pages = join(tmp, "pages");
  writeFiles(pages, { "index.html": "<h1>Hi</h1>" });
  await committed(pages);
  const none = await projects.status(pages);
  assert.match(none.error ?? "", /no checks found here: add a test/);
  assert.deepEqual(none.fixes, []);
}));

// --- the setup check ---

interface D { repo: string; check(o?: { repo?: string; env?: Env }): Promise<Check[]>; config(profile?: Json): void; llm: FakeLlm }
const withDoctor = (body: (d: D) => Promise<void>) => withDir(async (tmp) => {
  const llm = await FakeLlm.start({ models: [{ id: "small" }, { id: "large" }] });
  const { repo, env: g } = await makeRepo(tmp, { ...FILES, ".gitignore": "node_modules/\n" });
  // A stand-in npx, so these checks do not depend on what is installed.
  writeFiles(tmp, { "bin/npx": "", "bin/npx.cmd": "" });
  fs.chmodSync(join(tmp, "bin/npx"), 0o755);
  const env: Env = { ...g, PATH: [join(tmp, "bin"), g["PATH"]].join(delimiter) };
  const touched = (tool: string, ...args: string[]): Json => ({ argv: ["npx", "--offline", "--no", "--", tool, ...args, "{files}"], scope: "touched" });
  const config = (profile: Json = {}) => writeFiles(tmp, { "config.json": JSON.stringify({ profiles: { default: { baseUrl: llm.baseUrl, ...profile } }, gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    stacks: { astro: { detect: ["astro.config.mjs"], dependencyDirs: ["node_modules"], gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"] }, lint: touched("eslint"), format: { ...touched("prettier", "--check"), blocking: false } } } } }) });
  config();
  try {
    await body({ repo, llm, config, check: (o = {}) => checkSetup({ configPath: join(tmp, "config.json"), env: { ...env, ...o.env }, repo: o.repo ?? null }) });
  } finally {
    llm.stop();
  }
});
const area = (checks: Check[], name: Check["area"]): Check[] => checks.filter((c) => c.area === name);

test("a ready setup lists every check and calls no model", () => withDoctor(async ({ repo, check, llm }) => {
  writeFiles(repo, { "node_modules/.bin/eslint": "", "node_modules/.bin/prettier": "" });
  const checks = await check({ repo });
  assert.deepEqual(checks.map((c) => [c.area, c.ok]), ["node", "git", "config", "model", "repository", "gate", "gate", "gate"].map((a) => [a, true]), JSON.stringify(checks));
  assert.match(area(checks, "model")[0]?.detail ?? "", /auto, 2 model\(s\) listed.*selects small/);
  assert.match(area(checks, "repository")[0]?.detail ?? "", /git, clean, stack astro/);
  assert.deepEqual(area(checks, "gate").map((c) => c.detail.replace(/node\S* found/, "node found")), ["typecheck: node found", "lint: eslint found", "format: prettier found"]);
  assert.ok(llm.requests.every((r) => r.path.endsWith("/models")), "only the model list is asked for");
}));

test("every problem is listed with what to do", () => withDoctor(async ({ repo, check, config }) => {
  writeFiles(repo, { "notes.txt": "uncommitted" });
  config({ model: "missing-model" });
  const checks = await check({ repo });
  const [model] = area(checks, "model");
  assert.match(model?.detail ?? "", /missing-model is not among the server's models \(small, large\)/);
  assert.equal(model?.fix, "load missing-model on the server, or choose one it lists");
  const problems = area(checks, "repository").map((c) => c.detail);
  assert.ok(problems.length === 2 && /uncommitted changes/.test(problems[0]!) && /node_modules is missing/.test(problems[1]!), problems.join());
  assert.ok(!area(checks, "gate").some((c) => c.detail.includes("eslint is not installed")), "the missing folder is said once");
}));

test("a missing tool, key and config; a key never reaches the output (I12)", () => withDoctor(async ({ repo, check, config, llm }) => {
  writeFiles(repo, { "node_modules/.bin/eslint": "" });
  config({ apiKeyEnv: "DOCTOR_TEST_KEY" });
  const checks = await check({ repo, env: { DOCTOR_TEST_KEY: "" } });
  assert.match(area(checks, "model")[0]?.detail ?? "", /^default \(planner, .*\): DOCTOR_TEST_KEY is not set$/);
  const format = area(checks, "gate").find((c) => c.detail.startsWith("format"));
  assert.deepEqual([format?.ok, format?.detail], [true, "format: prettier is not installed in the project"], "a check that does not block is reported, not counted as a problem");
  assert.ok(!JSON.stringify(await check({ env: { DOCTOR_TEST_KEY: "secret-value" } })).includes("secret-value"));
  assert.equal(llm.requests.at(-1)?.headers.authorization, "Bearer secret-value");
  const none = await checkSetup({ configPath: join(repo, "no-config.json"), env: {} });
  assert.deepEqual(none.map((c) => c.area), ["node", "git", "config"], "nothing that needs a config runs without one");
  assert.equal(none.at(-1)?.fix, "run `harness init`, or fix the file");
}));

test("a server address without /v1 is pointed out, and fallbacks are checked too", () => withDoctor(async ({ repo }) => {
  writeFiles(repo, { "c.json": JSON.stringify({ profiles: { default: { baseUrl: "http://127.0.0.1:9", fallback: "backup" }, backup: { baseUrl: "http://127.0.0.1:10/v1" } } }) });
  const http: HttpLike = { post: () => Promise.reject(new Error("no")), get: async (url) => (url === "http://127.0.0.1:9/models" ? { status: 404, body: "not found", json: null, retryAfter: null } : { status: 200, body: "{}", json: { data: [] }, retryAfter: null }) };
  const models = area(await checkSetup({ configPath: join(repo, "c.json"), env: {}, http }), "model");
  assert.equal(models.length, 2);
  assert.ok(models[0]?.fix?.includes("http://127.0.0.1:9/v1") && models[1]?.detail.includes("fallback for default"));
}));
