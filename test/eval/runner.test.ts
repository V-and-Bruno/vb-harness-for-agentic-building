// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { evalCommand } from "../../src/cli/demo-commands.ts";
import { NO_ONE_TO_ASK, loadTasks } from "../../src/eval/runner.ts";
import { ROLES } from "../../src/model/profiles.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { Pipeline } from "../../src/pipeline.ts";
import { failed } from "../../src/cli/io.ts";
import { fakeIo } from "../support/cli.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { NODE, ROOT, git, parallelTest as test, writeFiles } from "../support/helpers.ts";
import { type Fixture, PRICE, type Script, planReply, replace, runClient, scripted, task, withFixture } from "../support/run-fixture.ts";

const T1 = task("T1", "Double the price", [PRICE]);
const GOOD: Script = { plan: planReply([T1]), "T1 implement": replace(PRICE, "  return n;", "  return n * 2;") };
const BAD: Script = { plan: planReply([T1]), "T1 implement": replace(PRICE, "  return n;", "  return n * 3; // BROKEN 9"), "T1 fix": replace(PRICE, "BROKEN 9", "BROKEN 9") };
/** Runs the hidden tests: each line "expect_includes FILE TEXT" is one check. */
const HIDDEN = `import * as fs from "node:fs";
let bad = 0;
for (const f of process.argv.slice(2).filter((a) => a.includes("hidden"))) for (const line of fs.readFileSync(f, "utf8").split("\\n").filter(Boolean)) {
  const [, file, ...text] = line.split(" ");
  if (!fs.readFileSync(file, "utf8").includes(text.join(" "))) bad += 1;
}
process.exitCode = bad > 0 ? 1 : 0;
`;

interface Bench extends Fixture { tasks: string; write(id: string, ref: string): void; run(...args: string[]): Promise<[number, string, string]> }
const withBench = (script: Script, body: (b: Bench) => Promise<void>) => () => withFixture({ files: { "tools/hidden.mjs": HIDDEN }, script }, async (f) => {
  const env: Env = { ...f.env, EVAL_REPO: f.repo };
  const tasks = join(f.tmp, "tasks");
  const write: Bench["write"] = (id, ref) => writeFiles(join(tasks, id), { "request.md": "Double the price.\n", "repo.ref": `# the prepared repository\n${ref}\n`, [`hidden/tests/hidden/${id}.test.txt`]: `expect_includes ${PRICE} n * 2\n` });
  write("01-double", "$EVAL_REPO\nHEAD");
  write("02-pinned", `\${EVAL_REPO}\n${(await git(f.repo, env, "rev-parse", "HEAD")).slice(0, 10)}`);
  fs.writeFileSync(join(f.tmp, "config.json"), JSON.stringify(configFor(f.llm.baseUrl)));
  await body({ ...f, tasks, write, run: async (...args) => {
    const { io, out, err } = fakeIo(env);
    const given = (config: Fixture["config"], home: string) => new Pipeline({ config, home, env, clientFor: (store) => runClient(config, store) });
    const all = ["--config", join(f.tmp, "config.json"), "--out", join(f.tmp, "eval-out"), "--tasks", join(tasks, "*"), ...args];
    const code = await evalCommand(all, io, given).catch((e: unknown) => failed("eval", e, io));
    return [code, out.text, err.text];
  } });
});
function configFor(baseUrl: string): Json {
  return { review: "full", profiles: { default: { baseUrl, maxOutputTokens: 1000, timeoutSec: 30 } }, gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    stacks: { astro: { detect: ["astro.config.mjs"], alwaysGates: ["typecheck"], protectedPaths: ["tools/**"], gates: {
      typecheck: { argv: [NODE, "tools/typecheck.mjs"], parser: "astro_check", costRank: 3 }, tests: { argv: [NODE, "tools/hidden.mjs", "{tests}"], scope: "tests", when: "task", costRank: 5 } } } } };
}

test("a table per mapping of models to roles", withBench(GOOD, async (b) => {
  const weak = await FakeLlm.start({ chat: scripted(BAD) });
  try {
    const map = join(b.tmp, "map.json");
    fs.writeFileSync(map, JSON.stringify({ good: {}, weak: { profiles: { weak: { baseUrl: weak.baseUrl, maxOutputTokens: 1000, timeoutSec: 30 } }, roles: Object.fromEntries(ROLES.map((r) => [r, "weak"])) } }));
    const [code, out, err] = await b.run("--profile-map", map);
    assert.equal(code, 0, err);
    const [, good = "", bad = ""] = out.split("## Mapping: ");
    assert.match(good, /^\| 01-double \| yes \| yes \| 0 \| 0\/0 \| 0 \| \d+ \| \d+s \| {2}\|$/m);
    assert.match(good, /^\| 02-pinned \| yes \| yes \|/m);
    assert.match(good, /^\| \*\*all\*\* \| 2\/2 \| 2\/2 \| 0 \| - \| 0 \|/m);
    assert.match(good, /^\| implementer \| \d+ \| \d+s \|$/m);
    assert.match(bad, /^\| 01-double \| no \| no \| .* \| hidden tests failed \|$/m);
    assert.match(bad, /^\| \*\*all\*\* \| 0\/2 \| 0\/2 \|/m);
    assert.equal(await git(b.repo, b.env, "status", "--porcelain"), "", "the prepared repository stays clean");
    assert.deepEqual(fs.readdirSync(join(b.tmp, "eval-out/weak/workspaces")), [], "worktrees are removed");
    assert.equal(fs.readdirSync(join(b.tmp, "eval-out/weak/runs")).length, 2);
  } finally {
    weak.stop();
  }
}));

test("--json gives scores; a pinned commit that moved is said", withBench(GOOD, async (b) => {
  b.write("02-pinned", "$EVAL_REPO\n0000000000");
  const [code, out] = await b.run("--json");
  assert.equal(code, 1, "a task that could not run makes the exit code 1");
  const scores = JSON.parse(out).config;
  assert.deepEqual(scores.map((s: any) => [s.task, s.solved]), [["01-double", true], ["02-pinned", false]]);
  assert.match(scores[1].note, /repo\.ref pins 0000000000/);
}));

test("a blocking question gets the standard reply and the run goes on", withBench({ ...GOOD, plan: [planReply([T1], [{ text: "Which currency?", blocking: true }]), planReply([T1])] }, async (b) => {
  const [code, out, err] = await b.run("--tasks", join(b.tasks, "01-*"));
  assert.equal(code, 0, err);
  assert.match(out, /^\| 01-double \| yes \| .* \| questions answered for it: 1 \|$/m);
  const [run = ""] = fs.readdirSync(join(b.tmp, "eval-out/config/runs"));
  assert.deepEqual(JSON.parse(fs.readFileSync(join(b.tmp, "eval-out/config/runs", run, "run.json"), "utf8")).answers, [["Which currency?", NO_ONE_TO_ASK]]);
}));

test("remote references and unset variables are refused", withBench(GOOD, async (b) => {
  for (const [ref, message] of [["https://example.com/repo.git", /is a remote; clone it yourself/], ["$NOT_SET_ANYWHERE", /set NOT_SET_ANYWHERE to the prepared repository/]] as const) {
    b.write("01-double", `${ref}\nHEAD`);
    const [code, , err] = await b.run();
    assert.equal(code, 2);
    assert.match(err, message);
  }
}));

test("the shipped tasks and the example mapping load", () => {
  const root = join(ROOT, "eval");
  const tasks = loadTasks(join(root, "tasks/*"), root, { HARNESS_EVAL_ASTRO: "/path/to/astro-mini" });
  assert.equal(tasks.length, 10);
  assert.ok(tasks.every((t) => t.hidden.length === 1 && t.hidden[0]?.startsWith("tests/hidden/") && t.commit === "HEAD" && t.request.length > 80));
  assert.ok("one-model" in JSON.parse(fs.readFileSync(join(root, "profile-map.example.json"), "utf8")));
});
