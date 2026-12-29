// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { initCommand } from "../../src/cli/init.ts";
import { parseConfig } from "../../src/config.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import type { Provider } from "../../src/providers/detect.ts";
import { EXAMPLE_CONFIG } from "../../src/providers/setup.ts";
import { cli, fakeIo } from "../support/cli.ts";
import { type FakeLlm, withLlm } from "../support/fake-llm.ts";
import { withDir, writeFiles } from "../support/helpers.ts";

interface Init { path: string; url: string; llm: FakeLlm; config(): any; init(answers: string[], o?: { env?: Env; found?: Provider[] }): Promise<[number, string]> }
const withInit = (models: string[], body: (i: Init) => Promise<void>) => () => withDir((tmp) => withLlm({ models: models.map((id) => ({ id })) }, async (llm) => {
  const path = join(tmp, "config.json");
  await body({ path, llm, url: llm.baseUrl, config: () => JSON.parse(fs.readFileSync(path, "utf8")), init: async (answers, { env = {}, found = [] } = {}) => {
    const { io, out, err } = fakeIo(env, answers);
    return [await initCommand(["--config", path], io, { detect: async () => found }), out.text + err.text];
  } });
}));
const provider = (over: Partial<Provider>): Provider => ({ kind: "local", label: "Local server", baseUrl: "", up: true, models: [], cli: null, error: null, ...over });
const example = (): any => JSON.parse(fs.readFileSync(EXAMPLE_CONFIG, "utf8"));

test("it lists the server's models and writes a valid config", withInit(["first-model", "second-model"], async ({ path, url, init, config }) => {
  const docs = join(path, "../docs");
  writeFiles(docs, { "src/content/docs/en/guide.md": "# Guide\n" });
  const [code, out] = await init([url, "", "2", "16384", "", "", docs, "y"]);
  assert.equal(code, 0, out);
  assert.ok(out.includes("  2) second-model"));
  assert.ok(out.includes("  3) auto (whichever model the server has loaded at run time)"));
  const { baseUrl, model, contextTokens, apiKeyEnv } = config().profiles.default;
  assert.deepEqual([baseUrl, model, contextTokens, apiKeyEnv ?? null], [url, "second-model", 16384, null]);
  assert.equal(config().stacks.astro.docs.local, docs);
  parseConfig(config());
}));

test("bad answers are asked again, and a key is never typed or written", withInit(["m"], async ({ path, url, llm, init, config }) => {
  const [code, out] = await init(["ftp://x", url, "sk-not-a-name", "MY_KEY", "2", "lots", "probe", "", "", "/no/such/docs", "", "maybe", "y"], { env: { MY_KEY: "secret-value" } });
  assert.equal(code, 0, out);
  for (const part of ["an http(s) URL", "an env var name such as MY_SERVER_KEY, not the key itself", "a number, or probe", "no src/content/docs/en there", "answer y or n"]) assert.ok(out.includes(part), part);
  const { model, contextTokens, apiKeyEnv } = config().profiles.default;
  assert.deepEqual([model, contextTokens, apiKeyEnv], ["auto", "probe", "MY_KEY"]);
  assert.equal(llm.requests[0]?.headers["authorization"], "Bearer secret-value", "the key is sent to list models");
  assert.ok(!(fs.readFileSync(path, "utf8") + out).includes("secret-value"), "I12");
}));

test("an unreachable server asks for the model id, and no leaves nothing written", withInit([], async ({ path, init }) => {
  const [code, out] = await init(["http://127.0.0.1:9/v1", "", "my-model", "probe", "", "", "", "n"]);
  assert.equal(code, 1);
  assert.ok(out.includes("Could not reach the server"));
  assert.equal(fs.existsSync(path), false);
}));

test("a server found on this machine is the default, one with a loaded model first", withInit(["m1"], async ({ url, init, config }) => {
  const found = [provider({ kind: "lmstudio", label: "LM Studio", baseUrl: "http://127.0.0.1:9/v1", error: "no model is loaded" }), provider({ kind: "ollama", label: "Ollama", baseUrl: url, models: ["m1"] }),
    provider({ up: false, cli: ["srv"], error: "down", baseUrl: "http://127.0.0.1:8080/v1" })];
  const [code, out] = await init(["", "", "1", "probe", "", "", "", "y"], { found });
  assert.equal(code, 0, out);
  assert.match(out, new RegExp(`Found Ollama at ${url} \\(1 model`));
  assert.ok(out.includes(`Server URL [${url}]`));
  assert.ok(out.includes("Local server was found, but its server is not running"));
  assert.deepEqual([config().profiles.default.baseUrl, config().profiles.default.model], [url, "m1"]);
}));

test("existing values are the defaults; end of input cancels; a broken file is an error", withInit([], async ({ path, init, config }) => {
  const cfg = example();
  cfg.profiles.default.baseUrl = "http://127.0.0.1:9/v1";
  fs.writeFileSync(path, JSON.stringify(cfg));
  const [, out] = await init(["y", "", "", "kept-model", "", "", "", "", "y"]);
  assert.ok(out.includes("Server URL [http://127.0.0.1:9/v1]"));
  assert.equal(config().profiles.default.model, "kept-model");
  const [code, , err] = await cli(["init", "--config", path]);
  assert.equal(code, 2);
  assert.match(err, /cancelled/);
  fs.writeFileSync(path, "{corrupt");
  await assert.rejects(init([]), /JSON/);
}));

test("a new config is Balanced with one model; a mode can be chosen and is recognised later", withInit(["m"], async ({ url, init, config }) => {
  const settings = () => [config().review, config().requireGreenBaseline, config().maxFixRounds];
  const [code, out] = await init([url, "", "1", "probe", "", "", "", "y"]);
  assert.equal(code, 0, out);
  assert.ok(out.includes("  1) Extreme (Experimental): ") && out.includes("  3) Balanced: ") && out.includes("Mode [3]") && out.includes("Balanced (review light)"));
  assert.deepEqual([settings(), [...new Set(Object.values(config().roles))], Object.keys(config().profiles)], [["light", false, 3], ["default"], ["default"]]);
  await init(["y", "", "", "", "", "4", "", "", "y"]);
  assert.deepEqual(settings(), ["off", false, 2]);
  const [, again] = await init(["y", "", "", "", "", "", "", "", "y"]);
  assert.ok(again.includes("Mode [4]") && !again.includes("Keep the current settings"));
  await init(["y", "", "", "", "", "2", "", "", "y"]);
  assert.deepEqual(settings(), ["full", true, 3]);
}));

test("settings that match no mode can be kept", withInit(["m"], async ({ path, init, config }) => {
  fs.writeFileSync(path, JSON.stringify({ ...example(), review: "light", maxFixRounds: 5 }));
  const [code, out] = await init(["y", "http://127.0.0.1:9/v1", "", "m", "", "", "", "", "y"]);
  assert.equal(code, 0, out);
  assert.ok(out.includes("  5) Keep the current settings (review light)") && out.includes("Mode [5]"));
  assert.deepEqual([config().review, config().maxFixRounds], ["light", 5]);
}));

test("a second model takes the planner and reviewers, and can be dropped again", withInit(["small-model", "large-model"], async ({ url, init, config }) => {
  const [code, out] = await init([url, "", "1", "16384", "", "2", "", "", "2", "32768", "", "y"]);
  assert.equal(code, 0, out);
  assert.deepEqual(config().roles, { planner: "planning", implementer: "default", fixer: "default", reviewer: "planning", verifier: "planning", summarizer: "default", rescuer: "default", tester: "planning" });
  const { planning } = config().profiles;
  assert.deepEqual([planning.baseUrl, planning.model, planning.contextTokens, config().profiles.default.model], [url, "large-model", 32768, "small-model"]);
  assert.ok(out.includes(`second model large-model at ${url} (planner, reviewer, verifier, tester)`));
  parseConfig(config());
  assert.ok((await init(["y", "", "", "", "", "", "", "", "", "", "", "", "y"]))[1].includes("Models [2]"));
  await init(["y", "", "", "", "", "", "1", "", "y"]);
  assert.deepEqual([[...new Set(Object.values(config().roles))], "planning" in config().profiles], [["default"], false]);
}));

test("the same model twice is one model; a first profile of another name stays the first", withInit(["m"], async ({ path, url, init, config }) => {
  const [code, out] = await init([url, "", "1", "probe", "", "2", "", "", "1", "probe", "", "y"]);
  assert.equal(code, 0, out);
  assert.ok(out.includes("That is the first model again"));
  assert.deepEqual([...new Set(Object.values(config().roles))], ["default"]);
  const cfg = example();
  cfg.profiles = { local: { ...cfg.profiles.default, baseUrl: url, model: "m" } };
  for (const role of Object.keys(cfg.roles)) cfg.roles[role] = "local";
  fs.writeFileSync(path, JSON.stringify(cfg));
  const [, second] = await init(["y", "", "", "", "", "", "", "", "y"]);
  assert.ok(second.includes("Models [1]"));
  assert.deepEqual([[...new Set(Object.values(config().roles))], Object.keys(config().profiles)], [["local"], ["local"]]);
}));
