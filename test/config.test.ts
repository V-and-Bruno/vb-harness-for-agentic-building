// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { type Config, loadConfig, parseConfig, profileFor } from "../src/config.ts";
import { ParseError } from "../src/errors.ts";
import { absolute, join } from "../src/fsx.ts";
import * as modes from "../src/modes.ts";
import { ROLES } from "../src/model/profiles.ts";
import type { Json } from "../src/parse.ts";
import { ROOT, withDir } from "./support/helpers.ts";

const BASE = { baseUrl: "http://127.0.0.1:8080/v1" };
const parse = (extra: Json, profile: Json = {}, env = {}): Config => parseConfig({ profiles: { default: { ...BASE, ...profile } }, ...extra }, env);
const error = (extra: Json, profile: Json = {}): string => {
  try {
    parse(extra, profile);
  } catch (e) {
    assert.ok(e instanceof ParseError, String(e));
    return e.message;
  }
  return assert.fail("no error");
};
const example = (): Json => JSON.parse(fs.readFileSync(join(ROOT, "config.example.json"), "utf8")) as Json;

test("defaults from the spec", () => {
  const c = parse({});
  const p = profileFor(c, "planner");
  assert.deepEqual([p.model, p.contextTokens, p.maxOutputTokens, p.timeoutSec, p.apiKeyEnv], ["auto", "probe", 4000, 900, null]);
  assert.deepEqual([p.thinking.control, p.thinking.effort], ["probe", "low"]);
  assert.deepEqual(Object.values(c.limits), [3, 3, 2, 20, 6, 2, 4096, 204_800, 60, 3]);
  assert.deepEqual([c.review, c.dryRun, c.mode], ["full", false, "pipeline"]);
  assert.ok(ROLES.every((r) => c.roles[r] === "default"));
});

test("config.example.json parses, uses only placeholders and ships the astro stack", () => {
  const c = parseConfig(example());
  assert.equal(profileFor(c, "planner").baseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(profileFor(c, "planner").apiKeyEnv, null);
  const astro = c.stacks.get("astro");
  assert.ok(astro);
  assert.deepEqual([...astro.gates.keys()].sort(), ["build", "e2e", "format", "lint", "typecheck", "unit"]);
  assert.deepEqual(astro.alwaysGates, ["lint", "typecheck"]);
  assert.deepEqual(["build", "e2e"].map((g) => astro.gates.get(g)?.phase), ["integration", "integration"]);
  assert.ok(astro.protectedPaths.includes(".husky/**") && astro.protectedPaths.includes(".git/**"));
});

test("role defaults follow the named roles", () => {
  const c = parseConfig({ profiles: { small: BASE, big: BASE }, roles: { planner: "big", implementer: "small", reviewer: "big" } });
  assert.deepEqual((["fixer", "verifier", "summarizer"] as const).map((r) => c.roles[r]), ["small", "big", "small"]);
  assert.equal(profileFor(c, "fixer").name, "small");
});

test("errors are precise", () => {
  assert.equal(error({ profiles: { default: {} } }), "profiles.default.baseUrl: expected http(s) URL, got nothing");
  assert.equal(error({}, { thinking: { control: "on" } }), "profiles.default.thinking.control: expected one of probe, " +
    'chat_template_kwargs, reasoning_effort, budget, none, got "on"');
  assert.match(error({ roles: { planner: "big" } }), /^roles.planner: no profile named "big"/);
  assert.match(error({ maxFixRounds: 0 }), /^maxFixRounds: expected integer >= 1/);
  assert.match(error({ maxfixrounds: 2 }), /^maxfixrounds: unknown key/);
  assert.equal(error({ profiles: {} }), "profiles: at least one profile is required");
  assert.match(error({}, { baseUrl: "http://127.0.0.1:8080/v1 bad" }), /baseUrl/);
  assert.match(error({}, { baseUrl: "http://127.0.0.1:99999/v1" }), /baseUrl/);
  assert.match(error({}, { thinking: { effort: "ultra" } }), /thinking.effort/);
});

test("apiKeyEnv and figmaTokenEnv take a variable name, and the error never echoes a key (I12)", () => {
  const key = error({}, { apiKeyEnv: "abc-123 secret" });
  assert.match(key, /not the key itself/);
  assert.ok(!key.includes("abc-123"));
  assert.equal(profileFor(parse({}, { apiKeyEnv: "MY_KEY" }), "planner").apiKeyEnv, "MY_KEY");
  const token = error({ figmaTokenEnv: "figd-secret-value" });
  assert.match(token, /not the token itself/);
  assert.ok(!token.includes("figd-secret-value"));
});

test("a fallback names another profile, without a cycle", () => {
  assert.match(error({}, { fallback: "default" }), /cannot name itself/);
  assert.match(error({}, { fallback: "gone" }), /no profile named "gone"/);
  assert.match(error({ profiles: { a: { ...BASE, fallback: "b" }, b: { ...BASE, fallback: "a" } } }), /fallback cycle/);
});

test("swap commands are argv arrays", () => {
  assert.deepEqual(profileFor(parse({}, { swap: { start: ["server", "start"] } }), "planner").swap.start, ["server", "start"]);
  assert.match(error({}, { swap: { start: "server start" } }), /swap.start: expected array of strings/);
});

test("environment variables override the URL and model, empty ones are ignored", () => {
  const env = { HARNESS_LOCAL_GPU_BASE_URL: "http://127.0.0.1:9000/v1", HARNESS_LOCAL_GPU_MODEL: "picked" };
  const c = parseConfig({ profiles: { "local-gpu": BASE }, roles: { planner: "local-gpu", implementer: "local-gpu", reviewer: "local-gpu" } }, env);
  assert.deepEqual([profileFor(c, "planner").baseUrl, profileFor(c, "planner").model], ["http://127.0.0.1:9000/v1", "picked"]);
  const kept = profileFor(parse({}, { model: "kept" }, { HARNESS_DEFAULT_BASE_URL: "", HARNESS_DEFAULT_MODEL: "" }), "planner");
  assert.deepEqual([kept.baseUrl, kept.model], [BASE.baseUrl, "kept"]);
});

test("load reports missing and invalid files", () => withDir((dir) => {
  const path = join(dir, "config.json");
  assert.throws(() => loadConfig(path, {}), /config.json not found/);
  fs.writeFileSync(path, "{ nope");
  assert.throws(() => loadConfig(path, {}), /not valid JSON/);
  fs.writeFileSync(path, `\uFEFF${JSON.stringify({ profiles: { default: BASE } })}`);
  assert.equal(profileFor(loadConfig(path, {}), "planner").name, "default");
}));

test("stacks are parsed into gates", () => {
  const c = parse({ stacks: { astro: { gates: { typecheck: { argv: ["npx", "astro", "check"], parser: "astro_check" } }, alwaysGates: ["typecheck"] } } });
  assert.deepEqual(c.stacks.get("astro")?.gates.get("typecheck")?.argv, ["npx", "astro", "check"]);
  assert.match(error({ stacks: { astro: { gates: { lint: { argv: ["x"], parser: "pylint" } } } } }), /^stacks.astro.gates.lint.parser: expected one of/);
});

test("linked projects have unique names and absolute paths", () => {
  const path = absolute("repo");
  assert.deepEqual([...parse({ projects: [{ name: "p1", path }] }).projects], [["p1", path]]);
  assert.match(error({ projects: [{ name: "p1", path }, { name: "p1", path }] }), /duplicate project name/);
  assert.match(error({ projects: [{ name: "p1", path: "relative/path" }] }), /absolute path/);
});

test("modes: the current mode, and a second model for planning and review", () => {
  assert.equal(modes.currentMode({ review: "light" }), "balanced");
  assert.equal(modes.currentMode({ review: "off", maxFixRounds: 2 }), "quick");
  assert.equal(modes.currentMode({}), null);
  const cfg: Json = { profiles: { main: BASE, big: BASE }, roles: { implementer: "main" } };
  modes.assignSecond(cfg, "big");
  assert.equal(modes.secondProfile(cfg), "big");
  assert.equal((cfg["roles"] as Json)["tester"], "big");
  modes.assignSecond(cfg, null);
  assert.equal(modes.secondProfile(cfg), null);
  assert.throws(() => modes.assignSecond(cfg, "gone"), ParseError);
});
