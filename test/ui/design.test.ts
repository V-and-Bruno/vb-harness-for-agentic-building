// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { join } from "../../src/fsx.ts";
import {
  DesignDirections,
  discoverStylesheets,
  extractCssTokens,
  inspectDesignState,
  patchCssRootTokens,
  validateDesignTokens,
} from "../../src/ui/design.ts";
import { Lan } from "../../src/ui/lan.ts";
import { Server } from "../../src/ui/server.ts";
import { App } from "../../src/ui/app.ts";
import { Pipeline } from "../../src/pipeline.ts";
import { childEnv, makeRepo, withDir, writeFiles } from "../support/helpers.ts";
import { SCOOT_SITE } from "../support/fake-scoot.ts";
import { runClient } from "../support/run-fixture.ts";
import { TOKEN, rawConfig, withUi } from "../support/ui.ts";

const JSON_TYPE = { "content-type": "application/json" };

test("reads VB Scoot design tokens, pages, sections, and choices from vbs.json", () => withDir(async (tmp) => {
  const { repo } = await makeRepo(tmp, {
    "vbs.json": JSON.stringify({
      mode: "static",
      site: { name: "Corner Bakery" },
      design: {
        palette: "warm",
        accent: "#c2410c",
        look: "editorial",
        header: "centered",
        footer: "columns",
        background: "subtle",
        motion: "calm",
      },
      pages: [
        {
          slug: "home",
          title: "Home",
          hero: "editorial",
          sections: [
            { id: "hero", kind: "hero", title: "Fresh Sourdough", variant: "editorial", summary: "Baked every morning" },
            { id: "menu", kind: "features", title: "Daily Loaves", variant: "cards", summary: "Seasonal grain breads" },
          ],
        },
        { slug: "visit", title: "Visit Us", sections: [{ kind: "cta", title: "Find the Shop" }] },
      ],
    }),
  });

  await withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "bakery", path: repo }] }) }, async ({ get }) => {
    const res = await get("/api/design/state?project=bakery");
    assert.equal(res.status, 200);
    const state = res.json;
    assert.equal(state.kind, "scoot");
    assert.equal(state.siteName, "Corner Bakery");
    assert.equal(state.tokens.palette, "warm");
    assert.equal(state.tokens.accent, "#c2410c");
    assert.equal(state.tokens.look, "editorial");
    assert.equal(state.tokens.header, "centered");
    assert.equal(state.tokens.footer, "columns");
    assert.equal(state.tokens.background, "subtle");
    assert.equal(state.tokens.motion, "calm");
    assert.equal(state.tokens["hero:home"], "editorial");
    assert.deepEqual(state.routes, ["/", "/visit"]);
    assert.equal(state.pages.length, 2);
    assert.equal(state.pages[0].sections[0].designKey, "hero:home");
    assert.ok(state.choices.palette.includes("warm"));
    assert.equal(state.cssVars["--pg-accent"], "#c2410c");
  });
}));

test("v3: extracts CSS :root custom properties, semantic roles, and routes from Astro, Next.js, and Vite projects", () => withDir(async (tmp) => {
  // Astro project
  const astroRepo = join(tmp, "astro-site");
  writeFiles(astroRepo, {
    "package.json": '{"name":"astro-site","dependencies":{"astro":"^5.0.0"}}',
    "src/styles/global.css": `
      /* Brand tokens */
      :root {
        --bg: #fff;
        --surface: #f5f7fb;
        --text: #111827;
        --accent: #0ea5e9;
        --border-radius: 12px;
        --font-sans: "Inter", system-ui, sans-serif;
        --space-md: 1.5rem;
      }
      @media (prefers-color-scheme: dark) {
        :root { --bg: #0b0f19; }
      }
    `,
    "src/pages/index.astro": "<html></html>",
    "src/pages/pricing.astro": "<html></html>",
    "src/components/HeroBanner.astro": "<section></section>",
  });

  // Next.js project
  const nextRepo = join(tmp, "next-app");
  writeFiles(nextRepo, {
    "package.json": '{"name":"next-app","dependencies":{"next":"^15.0.0"}}',
    "src/app/globals.css": ":root { --background: #fafafa; --foreground: #171717; --primary: #7c3aed; --radius: 8px; }",
    "src/app/page.tsx": "export default function Home() { return null; }",
    "src/app/about/page.tsx": "export default function About() { return null; }",
  });

  const astroState = inspectDesignState({ root: astroRepo, project: "astro-site", stackName: "astro" });
  assert.equal(astroState.kind, "css");
  assert.equal(astroState.stylesheet, "src/styles/global.css");
  assert.equal(astroState.tokens["--bg"], "#ffffff", "3-digit hex is normalized to 6-digit hex");
  assert.equal(astroState.tokens["--accent"], "#0ea5e9");
  assert.equal(astroState.roles["bg"], "--bg");
  assert.equal(astroState.roles["accent"], "--accent");
  assert.equal(astroState.roles["radius"], "--border-radius");
  assert.equal(astroState.roles["font"], "--font-sans");
  assert.deepEqual(astroState.routes, ["/", "/pricing"]);
  assert.ok(astroState.cssTokens.some((t) => t.name === "--space-md" && t.category === "spacing"));
  assert.ok(astroState.pages[0]!.sections.some((s) => s.title === "HeroBanner"));

  const nextState = inspectDesignState({ root: nextRepo, project: "next-app", stackName: "nextjs" });
  assert.equal(nextState.kind, "css");
  assert.equal(nextState.stylesheet, "src/app/globals.css");
  assert.equal(nextState.roles["bg"], "--background");
  assert.equal(nextState.roles["text"], "--foreground");
  assert.equal(nextState.roles["accent"], "--primary");
  assert.deepEqual(nextState.routes, ["/", "/about"]);

  // In-place CSS patching
  const patched = patchCssRootTokens(":root {\n  --accent: #0ea5e9;\n}\n", { "--accent": "#10b981", "--radius": "14px" });
  assert.match(patched, /--accent:\s*#10b981;/);
  assert.match(patched, /--radius:\s*14px;/);
  assert.deepEqual(discoverStylesheets(astroRepo), ["src/styles/global.css"]);
  const created = patchCssRootTokens("body { margin: 0; }\n", { "--accent": "#10b981" });
  assert.match(created, /:root \{\n  --accent: #10b981;\n\}/);
  const literalDollar = patchCssRootTokens(":root { --accent: #000000; }", { "--accent": "var(--brand-$1)" });
  assert.match(literalDollar, /--accent: var\(--brand-\$1\);/);

  // Vite project with src/index.css and plain HTML pages
  const viteRepo = join(tmp, "vite-app");
  writeFiles(viteRepo, {
    "package.json": '{"name":"vite-app","devDependencies":{"vite":"^6.0.0"}}',
    "src/index.css": ":root { --color-bg: #0f172a; --color-text: #f8fafc; --color-brand: #38bdf8; --radius-md: 6px; }",
    "index.html": "<html></html>",
    "about.html": "<html></html>",
  });
  const viteState = inspectDesignState({ root: viteRepo, project: "vite-app", stackName: "vite" });
  assert.equal(viteState.kind, "css");
  assert.equal(viteState.stylesheet, "src/index.css");
  assert.equal(viteState.roles["accent"], "--color-brand");
  assert.equal(viteState.roles["text"], "--color-text");
  assert.deepEqual(viteState.routes, ["/", "/about.html"]);
  assert.equal(viteState.pages.length, 2);

  // Plain CSS project with custom token names falls back to inferred roles
  const plainRepo = join(tmp, "plain-web");
  writeFiles(plainRepo, {
    "style.css": ":root { --brand-primary: #e11d48; --corner: 12px; }\n",
  });
  const plainState = inspectDesignState({ root: plainRepo, project: "plain-web", stackName: null });
  assert.equal(plainState.stylesheet, "style.css");
  assert.equal(plainState.roles["accent"], "--brand-primary");
  assert.equal(plainState.roles["radius"], "--corner");
  assert.equal(plainState.cssVars["--pg-accent"], "#e11d48");
  assert.equal(plainState.cssVars["--pg-radius"], "12px");

  // Direct extractor edge cases
  const parsed = extractCssTokens(":root { --color-brand: #abc; --bad: url(https://evil.example/x); }");
  assert.equal(parsed.tokens["--color-brand"], "#aabbcc");
  assert.equal(parsed.tokens["--bad"], undefined, "unsafe url() CSS values are ignored");
  assert.equal(validateDesignTokens("css", { "--font-sans": '"Inter", system-ui, sans-serif' }).tokens["--font-sans"], '"Inter", system-ui, sans-serif');
}));

test("v3: stylesheet selection, CSS preview application, and run-branch refusal without a build stay contained", () => withDir(async (tmp) => {
  const { repo } = await makeRepo(tmp, {
    "src/styles/tokens.css": ":root { --bg: #ffffff; --accent: #2563eb; }\n",
    "style.css": ":root { --bg: #111111; --accent: #f97316; }\n",
    "README.md": "# demo\n",
  });

  await withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "web", path: repo }] }) }, async ({ get, post, home }) => {
    const defaults = await get("/api/design/state?project=web");
    assert.equal(defaults.status, 200);
    assert.equal(defaults.json.stylesheet, "src/styles/tokens.css");
    assert.deepEqual(defaults.json.stylesheets, ["src/styles/tokens.css", "style.css"]);

    const chosen = await get("/api/design/state?project=web&stylesheet=style.css");
    assert.equal(chosen.status, 200);
    assert.equal(chosen.json.stylesheet, "style.css");
    assert.equal(chosen.json.tokens["--accent"], "#f97316");

    assert.equal((await get("/api/design/state?project=web&stylesheet=README.md")).status, 400);
    assert.equal((await get("/api/design/state?project=web&stylesheet=missing.css")).status, 400);

    // Live mode never writes to the main checkout (I11)
    const live = await post("/api/design/tokens", { project: "web", stylesheet: "style.css", tokens: { "--accent": "#10b981" } });
    assert.equal(live.status, 200);
    assert.equal(live.json.applied, "live");
    assert.equal(live.json.cssVars["--pg-accent"], "#10b981");
    assert.match(fs.readFileSync(join(repo, "style.css"), "utf8"), /--accent: #f97316/);

    // apply=run requires confirm and a build run id
    const needConfirm = await post("/api/design/tokens", { project: "web", stylesheet: "style.css", tokens: { "--accent": "#10b981" }, apply: "run" });
    assert.equal(needConfirm.status, 409);
    const noRun = await post("/api/design/tokens", { project: "web", stylesheet: "style.css", tokens: { "--accent": "#10b981" }, apply: "run", confirm: true });
    assert.equal(noRun.status, 400);

    // apply=preview only updates the detached preview copy
    const previewDir = join(home, "workspaces", "preview-web");
    fs.mkdirSync(previewDir, { recursive: true });
    fs.writeFileSync(join(previewDir, "style.css"), ":root { --accent: #f97316; }\n");
    const preview = await post("/api/design/tokens", { project: "web", stylesheet: "style.css", tokens: { "--accent": "#10b981", "--radius": "14px" }, apply: "preview", confirm: true });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.applied, "preview");
    const previewCss = fs.readFileSync(join(previewDir, "style.css"), "utf8");
    assert.match(previewCss, /--accent: #10b981;/);
    assert.match(previewCss, /--radius: 14px;/);
    assert.match(fs.readFileSync(join(repo, "style.css"), "utf8"), /--accent: #f97316/, "main checkout untouched (I11)");
  });
}));

test("POST /api/design/tokens returns live CSS overrides without mutating disk and rejects invalid inputs", () => withDir(async (tmp) => {
  const original = JSON.stringify({ mode: "static", design: { palette: "light", accent: "#2563eb" } });
  const { repo } = await makeRepo(tmp, { "vbs.json": original });

  await withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "site", path: repo }] }) }, async ({ post, bare }) => {
    // Missing CSRF token refused (I15)
    assert.equal((await bare("/api/design/tokens", { project: "site", tokens: { palette: "dark" } })).status, 403);

    // Live preview mode succeeds and never touches disk (I11)
    const live = await post("/api/design/tokens", {
      project: "site",
      tokens: { palette: "ink", accent: "#10b981", look: "bold" },
    });
    assert.equal(live.status, 200);
    assert.equal(live.json.applied, "live");
    assert.equal(live.json.cssVars["--pg-accent"], "#10b981");
    assert.deepEqual(live.json.commands, ["vbs set palette ink", "vbs set accent #10b981", "vbs set look bold"]);
    assert.equal(fs.readFileSync(join(repo, "vbs.json"), "utf8"), original, "main checkout is untouched (I11)");

    // apply=run without confirm returns 409 confirmation plan
    const needConfirm = await post("/api/design/tokens", {
      project: "site",
      tokens: { palette: "dark" },
      apply: "run",
    });
    assert.equal(needConfirm.status, 409);
    assert.ok(needConfirm.json.confirm);

    // Invalid Scoot keys/values are refused
    for (const bad of [{ url: "https" }, { accent: "red; rm -rf" }, { palette: "--help" }, { motion: "../bad" }]) {
      const r = await post("/api/design/tokens", { project: "site", tokens: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });

  // Invalid CSS token names & injection attempts
  assert.throws(() => validateDesignTokens("css", { accent: "#fff" }), /CSS custom property/);
  assert.throws(() => validateDesignTokens("css", { "--accent": "#fff; } body { display: none" }), /unsafe CSS value/);
  assert.throws(() => validateDesignTokens("css", { "--bg": "url(https://evil.example/x.png)" }), /unsafe CSS value/);
}));

test("v2: design directions store validates, persists up to 3 directions, and resets cleanly", () => withDir(async (tmp) => {
  const { repo } = await makeRepo(tmp, { "style.css": ":root { --bg: #ffffff; --accent: #2563eb; }" });

  await withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "shop", path: repo }] }) }, async ({ get, post }) => {
    const initial = await get("/api/design/directions?project=shop");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.custom, false);
    assert.equal(initial.json.directions.length, 3);

    const saved = await post("/api/design/directions", {
      project: "shop",
      directions: [
        { label: "Nordic Paper", notes: "Calm neutral tones", palette: "warm", accent: "#0f766e", look: "editorial", font: "editorial", radius: "4px", spacing: "airy" },
        { label: "Carbon Pulse", notes: "Dark engineering studio", palette: "ink", accent: "#f97316", look: "sharp", font: "mono", radius: "2px", spacing: "compact" },
      ],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.custom, true);
    assert.equal(saved.json.directions.length, 2);
    assert.equal(saved.json.directions[0].cssVars["--pg-accent"], "#0f766e");

    const reloaded = await get("/api/design/directions?project=shop");
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.json.custom, true);
    assert.equal(reloaded.json.directions[1].label, "Carbon Pulse");

    // Refuses > 3 directions or invalid accent hex
    const tooMany = await post("/api/design/directions", {
      project: "shop",
      directions: [
        { label: "A", accent: "#111111" },
        { label: "B", accent: "#222222" },
        { label: "C", accent: "#333333" },
        { label: "D", accent: "#444444" },
      ],
    });
    assert.equal(tooMany.status, 400);

    const badHex = await post("/api/design/directions", {
      project: "shop",
      directions: [{ label: "Bad", accent: "not-a-color" }],
    });
    assert.equal(badHex.status, 400);
    assert.equal((await post("/api/design/directions", { project: "shop", directions: [] })).status, 400);
    assert.equal((await get("/api/design/directions")).status, 400, "project or chat key is required");
    assert.equal((await post("/api/design/directions", { chat: "../escape", directions: [{ label: "X", accent: "#2563eb" }] })).status, 400);

    // Reset restores curated defaults
    const reset = await post("/api/design/directions", { project: "shop", reset: true });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.custom, false);
    assert.equal(reset.json.directions.length, 3);
  });

  // Unit check of DesignDirections persistence class directly
  const store = new DesignDirections(join(tmp, "direct-home"));
  assert.equal(store.get("project:demo").custom, false);
  assert.equal(store.get("project:demo").directions.length, 3);
  store.save("project:demo", [{ label: "Solo", accent: "#2563eb", radius: "12px", spacing: "airy" }]);
  assert.equal(store.get("project:demo").directions[0]!.label, "Solo");
  assert.equal(store.get("project:demo").directions[0]!.cssVars["--pg-radius"], "12px");
  assert.throws(() => store.save("project:demo", [{ label: "A" }, { label: "B" }, { label: "C" }, { label: "D" }]), /between 1 and 3/);
  assert.throws(() => store.save("project:demo", [{ label: "Bad", cssVars: { "--x": "red; } body {" } }]), /invalid CSS custom property/);
  store.reset("project:demo");
  assert.equal(store.get("project:demo").custom, false);
}));

test("I12: refuses secret paths and path traversal on stylesheet inspection", () => withDir(async (tmp) => {
  const { repo } = await makeRepo(tmp, {
    "style.css": ":root { --accent: #2563eb; }\n",
    ".env": "SECRET_KEY=top-secret-value\n",
    ".dev.vars": "BETTER_AUTH_SECRET=super-secret-dev-var\n",
    "certs/server.key": "PRIVATE KEY DATA\n",
    "certs/server.pem": "CERT DATA\n",
  });
  writeFiles(tmp, { "outside.css": ":root { --accent: #ff0000; }\n" });

  await withUi(tmp, { config: rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "secure-web", path: repo }] }) }, async ({ get }) => {
    for (const secretPath of [".env", ".dev.vars", "certs/server.key", "certs/server.pem", "../outside.css", ".git/config"]) {
      const r = await get(`/api/design/state?project=secure-web&stylesheet=${encodeURIComponent(secretPath)}`);
      assert.equal(r.status, 400, secretPath);
      assert.ok(!r.body.includes("top-secret-value"), secretPath);
      assert.ok(!r.body.includes("super-secret-dev-var"), secretPath);
      assert.ok(!r.body.includes("PRIVATE KEY"), secretPath);
    }
  });
}));

test("I15: all /api/design/* routes are refused on LAN, even for paired devices", () => withDir(async (tmp) => {
  const { repo } = await makeRepo(tmp, SCOOT_SITE);

  const home = join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  const configPath = join(home, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(rawConfig("http://127.0.0.1:9/v1", {}, { projects: [{ name: "lan-site", path: repo }] })));

  const app = new App({
    configPath,
    token: TOKEN,
    env: childEnv(),
    pipelineFor: (config, dir, runEnv) => new Pipeline({ config, home: dir, env: runEnv, clientFor: (store) => runClient(config, store) }),
    detect: { clis: {}, urls: { lmstudio: "http://127.0.0.1:9/v1", ollama: "http://127.0.0.1:9" } },
  });
  const ip = "192.168.1.44";
  const lan = new Lan(ip, 1);
  const server = await Server.start({ app, token: TOKEN, lan, listenLan: false }, 0);
  try {
    const lanHost = `${ip}:${server.port}`;
    const localHost = `127.0.0.1:${server.port}`;
    const localGet = (path: string) => server.respond({ method: "GET", path, query: {}, headers: { host: localHost }, body: "" });
    const { code } = JSON.parse(String((await localGet("/api/lan")).body)) as { code: string };
    const pairRes = await server.respond({
      method: "POST",
      path: "/api/lan/pair",
      query: {},
      headers: { host: lanHost, origin: `http://${lanHost}`, ...JSON_TYPE },
      body: JSON.stringify({ code }),
    }, "lan");
    assert.equal(pairRes.status, 200);
    const cookie = pairRes.headers["Set-Cookie"]?.split(";")[0] ?? "";
    const pairedHeaders = { host: lanHost, origin: `http://${lanHost}`, cookie, "x-harness-token": TOKEN, ...JSON_TYPE };

    // Server-level LAN blocks
    assert.equal((await server.respond({ method: "GET", path: "/api/design/state", query: { project: "lan-site" }, headers: pairedHeaders, body: "" }, "lan")).status, 403);
    assert.equal((await server.respond({ method: "GET", path: "/api/design/directions", query: { project: "lan-site" }, headers: pairedHeaders, body: "" }, "lan")).status, 403);
    assert.equal((await server.respond({ method: "POST", path: "/api/design/tokens", query: {}, headers: pairedHeaders, body: JSON.stringify({ project: "lan-site", tokens: { palette: "dark" } }) }, "lan")).status, 403);
    assert.equal((await server.respond({ method: "POST", path: "/api/design/directions", query: {}, headers: pairedHeaders, body: JSON.stringify({ project: "lan-site", directions: [{ label: "X", accent: "#2563eb" }] }) }, "lan")).status, 403);

    // App-level defense in depth when remote=true
    assert.equal((await app.call({ method: "GET", path: "/api/design/state", query: { project: "lan-site" }, headers: {}, body: "", remote: true })).status, 403);
    assert.equal((await app.call({ method: "POST", path: "/api/design/tokens", query: {}, headers: {}, body: "{}", remote: true })).status, 403);
    assert.equal((await app.call({ method: "GET", path: "/api/design/directions", query: { project: "lan-site" }, headers: {}, body: "", remote: true })).status, 403);
    assert.equal((await app.call({ method: "POST", path: "/api/design/directions", query: {}, headers: {}, body: "{}", remote: true })).status, 403);
  } finally {
    await Promise.all([server.stop(), app.close()]);
  }
}));
