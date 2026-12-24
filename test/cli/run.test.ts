// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { isDir, join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { readEvents } from "../../src/state/events.ts";
import { promptsDigest } from "../../src/state/identity.ts";
import { VERSION } from "../../src/version.ts";
import { cli } from "../support/cli.ts";
import { type ChatBody, ok } from "../support/fake-llm.ts";
import { NODE, parallelTest as test } from "../support/helpers.ts";
import { type Fixture, NO_FINDINGS, PRICE, type Script, lastOf, planReply, replace, scripted, stepOf, systemOf, task, withFixture } from "../support/run-fixture.ts";

const T1 = task("T1", "Double the price", [PRICE]);
const SCRIPT: Script = { plan: [planReply([T1], [{ text: "Which currency?", blocking: true }]), planReply([T1])], "T1 implement": replace(PRICE, "  return n;", "  return n * 2;") };
const STEP = /^You (?:plan|make|fix|are|compare|summarize|check)/;
/** Answers the capability probe with plain text, and a run by its script. */
const probed = (script: Script) => {
  const answer = scripted(script);
  return (b: ChatBody) => (STEP.test(systemOf(b)) && (!systemOf(b).startsWith("You are") || /review/.test(stepOf(b))) ? answer(b) : ok("OK"));
};

interface Home extends Fixture {
  home: string;
  file(name: string, content: unknown): string;
  harness(args: string[], answers?: string[]): Promise<[number, string, string]>;
  runJson(id: string): { read(): any; change(edit: (run: any) => void): void; events(): ReturnType<typeof readEvents> };
}
/** A repository, a config file next to the runs, and a model server that also answers the probe. */
const withHome = (script: Script, body: (h: Home) => Promise<void>) => () => withFixture({ chat: probed(script) }, async (f) => {
  const home = join(f.tmp, "home");
  fs.mkdirSync(home);
  const file: Home["file"] = (name, content) => {
    fs.writeFileSync(join(home, name), typeof content === "string" ? content : JSON.stringify(content));
    return join(home, name);
  };
  const config: Json = { profiles: { default: { baseUrl: f.llm.baseUrl } }, gateEnvAllow: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    stacks: { astro: { detect: ["astro.config.mjs"], gates: { typecheck: { argv: [NODE, "tools/typecheck.mjs"], parser: "astro_check" } }, alwaysGates: ["typecheck"] } } };
  const path = file("config.json", config);
  file("plan.json", { tasks: [T1] });
  file("request.md", "Double the price. The factor is exactly 2.");
  await body({ ...f, home, file, harness: (args, answers) => cli([...args, ...(args.includes("--config") ? [] : ["--config", path])], { env: f.env, ...(answers ? { answers } : {}) }),
    runJson: (id) => {
      const at = join(home, "runs", id, "run.json");
      const read = () => JSON.parse(fs.readFileSync(at, "utf8"));
      return { read, events: () => readEvents(join(home, "runs", id, "events.jsonl")), change: (edit) => {
        const run = read();
        edit(run);
        fs.writeFileSync(at, JSON.stringify(run));
      } };
    } });
});
const FROM_PLAN = (h: Home, ...more: string[]): string[] => ["run", "--repo", h.repo, "--from-plan", join(h.home, "plan.json"), ...more];
const FROM_REQUEST = (h: Home): string[] => ["run", "--repo", h.repo, "--request", join(h.home, "request.md"), "--json"];

test("a plan is built on the run's branch", withHome(SCRIPT, async (h) => {
  const [code, out, err] = await h.harness(FROM_PLAN(h, "--json"));
  assert.equal(code, 0, err);
  const result = JSON.parse(out);
  assert.equal(result.tasks[0].status, "done");
  assert.equal(result.branch, `harness/${result.run}`);
  const dir = join(h.home, "runs", result.run);
  assert.ok(fs.existsSync(join(dir, "events.jsonl")) && fs.existsSync(join(dir, "plan.json")));
  assert.ok(fs.readdirSync(join(dir, "records")).length > 0);
  assert.ok(fs.readdirSync(join(h.home, ".cache/probe")).length > 0, "the probe ran and was cached");
  assert.match(err, /action=model\.T1\.implement outcome=ok/, "progress goes to stderr");
}));

test("wrong input exits with 2", withHome(SCRIPT, async (h) => {
  const cases: [string[], RegExp][] = [
    [["run", "--from-plan", join(h.home, "plan.json")], /--repo/], [["run", "--repo", h.repo], /give --request, --from-plan, or both/],
    [FROM_PLAN(h, "--config", join(h.home, "missing.json")), /not found|missing/], [FROM_PLAN(h, "--review", "some"), /invalid argument: --review some/],
  ];
  for (const [args, message] of cases) {
    const [code, , err] = await h.harness(args);
    assert.equal(code, 2, args.join(" "));
    assert.match(err, message);
  }
  fs.writeFileSync(join(h.repo, "dirty.txt"), "x");
  const [code, , err] = await h.harness(FROM_PLAN(h));
  assert.equal(code, 2);
  assert.match(err, /uncommitted changes/);
}));

// A field run had to choose: --from-plan lost the request, which the implementer and reviewers use for exact values.
test("a plan and its request can be given together", withHome(SCRIPT, async (h) => {
  const [code, out, err] = await h.harness([...FROM_PLAN(h, "--json"), "--request", join(h.home, "request.md")]);
  assert.equal(code, 0, err);
  assert.equal(JSON.parse(out).status, "done");
  assert.ok(!h.llm.chats.some((b) => stepOf(b) === "plan"), "the planner is not asked");
  assert.ok(h.llm.chats.some((b) => stepOf(b) === "T1 implement" && lastOf(b).includes("The factor is exactly 2.")));
}));

test("a dry run checks everything but calls no model", withHome(SCRIPT, async (h) => {
  const [code, out, err] = await h.harness(FROM_PLAN(h, "--dry-run", "--json"));
  assert.equal(code, 0, err);
  const found = JSON.parse(out);
  assert.deepEqual([found.status, found.exitCode, found.dryRun.stack, found.dryRun.next], ["dry_run", 0, "astro", "run the plan's 1 task(s)"]);
  assert.deepEqual(found.dryRun.gates.map((g: any) => [g.gate, g.status]), [["typecheck", "passed"]]);
  assert.deepEqual(h.llm.requests, [], "no request at all, not even the probe");
  assert.equal(isDir(h.runJson(found.run).read().worktree), false, "the worktree is removed");
  const [, plain] = await h.harness(FROM_PLAN(h, "--dry-run"));
  assert.match(plain, /: dry_run\n {2}stack: astro, base [0-9a-f]{12} \(no model was called\)\n {2}gate typecheck {2}passed\n {2}next, a real run would run the plan's 1 task\(s\)\n/);
  const [resumed, , why] = await h.harness(["resume", found.run]);
  assert.equal(resumed, 2);
  assert.match(why, /was a dry run and has no worktree/);

  h.file("plan.json", { tasks: [task("T1", "Edit a missing file", ["src/nope.ts"])] });
  const [bad, issues] = await h.harness(FROM_PLAN(h, "--dry-run", "--json"));
  assert.deepEqual([bad, JSON.parse(issues).issues[0].reason], [1, "plan.missing_path"]);
  h.file("config.json", { ...JSON.parse(fs.readFileSync(join(h.home, "config.json"), "utf8")), dryRun: true });
  const [always, planned] = await h.harness(FROM_REQUEST(h));
  assert.deepEqual([always, JSON.parse(planned).dryRun.next], [0, "plan the request with the model"], '"dryRun": true in the config does the same');
  assert.deepEqual(h.llm.requests, []);
}));

test("--review off makes no review requests", withHome({ ...SCRIPT, review: NO_FINDINGS }, async (h) => {
  const [code, , err] = await h.harness(FROM_PLAN(h, "--review", "off", "--json"));
  assert.equal(code, 0, err);
  assert.ok(!h.llm.chats.some((b) => stepOf(b) === "review"));
}));

// A field run: planning failed and --json printed nothing at all.
test("a planning failure prints a JSON result with the reason", withHome({ plan: ok("not json") }, async (h) => {
  const [code, out] = await h.harness(FROM_REQUEST(h));
  assert.equal(code, 1);
  assert.equal(JSON.parse(out).status, "failed");
  assert.match(JSON.parse(out).error, /^planning failed: /);
}));

test("a question is answered from a file or by typing, then the build goes on", withHome(SCRIPT, async (h) => {
  const [code, out] = await h.harness(FROM_REQUEST(h));
  const { run, questions } = JSON.parse(out);
  assert.deepEqual([code, questions], [3, ["Which currency?"]]);
  const [ended, , end] = await h.harness(["answer", run], []);
  assert.equal(ended, 2);
  assert.match(end, /end of input/);
  const [answered, report, err] = await h.harness(["answer", run], ["USD"]);
  assert.equal(answered, 0, err);
  assert.match(err, /Which currency\?/);
  assert.match(report, /T1\s+done\s+commit [0-9a-f]{7}/);
  const [again, same] = await h.harness(["resume", run, "--json"]);
  assert.deepEqual([again, JSON.parse(same).tasks[0].status], [0, "done"], "resuming a finished run changes nothing");
}));

// A field run crashed after its prompts were edited mid-run. Each run records what produced it.
test("answer and resume stop when what produced the run changed, unless it is accepted", withHome(SCRIPT, async (h) => {
  const { run } = JSON.parse((await h.harness(FROM_REQUEST(h)))[1]);
  const json = h.runJson(run);
  const { identity } = json.read();
  assert.deepEqual([identity.harnessVersion, identity.prompts], [VERSION, promptsDigest()]);
  json.change((r) => { r.identity.prompts = "0".repeat(16); });
  const answers = h.file("answers.json", ["USD"]);
  const [code, , err] = await h.harness(["answer", run, "--answers", answers]);
  assert.equal(code, 2);
  assert.match(err, /the prompt files \(0{16} then, [0-9a-f]{16} now\) changed since this run started/);
  assert.match(err, /--accept-changes/);
  assert.equal(json.read().status, "waiting", "nothing changed");
  const [accepted, , why] = await h.harness(["answer", run, "--answers", answers, "--accept-changes"]);
  assert.equal(accepted, 0, why);
  const identities = (): string[] => json.events().filter((e) => e.subject === "identity").map((e) => String(e.detail));
  assert.ok(identities().some((d) => /^the prompt files \(.+\) changed; continuing \(--accept-changes\)$/.test(d)));
  assert.equal(json.read().identity.prompts, promptsDigest(), "the identity is updated");

  json.change((r) => { r.identity.harnessVersion = "0.0.1"; });
  const [old, , version] = await h.harness(["resume", run]);
  assert.equal(old, 2);
  assert.match(version, /the harness version \(0\.0\.1 then, .+ now\) changed/);
  json.change((r) => { r.identity.harnessVersion = VERSION; });
  const config = JSON.parse(fs.readFileSync(join(h.home, "config.json"), "utf8"));
  config.profiles.default.timeoutSec = 1200;
  h.file("config.json", config);
  assert.equal((await h.harness(["resume", run, "--review", "off"]))[0], 0, "a changed config only warns");
  assert.ok(identities().some((d) => d.startsWith("the config changed")));
}));

test("status, report, steer and doctor read what a run left", withHome(SCRIPT, async (h) => {
  const { run } = JSON.parse((await h.harness(FROM_PLAN(h, "--json")))[1]);
  const [ok1, status] = await h.harness(["status"]);
  assert.equal(ok1, 0);
  assert.ok(status.includes(run) && /T1 .*committed/.test(status), status);
  assert.equal(JSON.parse((await h.harness(["status", run, "--json"]))[1]).run, run);
  const [ok2, report] = await h.harness(["report", run]);
  assert.equal(ok2, 0);
  assert.ok(report.includes("report.md") && fs.existsSync(join(h.home, "runs", run, "report.md")));
  const [late, , why] = await h.harness(["steer", run, "Use", "euros"]);
  assert.equal(late, 2);
  assert.match(why, /only a running agent-mode run|not running|is done/);
  const [ready, checks] = await h.harness(["doctor", "--repo", h.repo, "--json"]);
  assert.equal(ready, 0, checks);
  assert.ok(JSON.parse(checks).checks.length > 3);
}));
