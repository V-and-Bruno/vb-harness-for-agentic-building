// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { Ladder } from "../../src/agent/ladder.ts";
import { Session } from "../../src/agent/session.ts";
import { Toolbox } from "../../src/agent/toolbox.ts";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { type RunEvent, readEvents } from "../../src/state/events.ts";
import { reasonText } from "../../src/state/reasons.ts";
import { type ChatBody, type Reply, error, ok, textOf } from "../support/fake-llm.ts";
import { NODE, parallelTest as test } from "../support/helpers.ts";
import { FILES, PRICE, type Ran, TAX, finish, lastOf, pipelineFor, planReply, runClient, stepOf, storeOf, systemOf, task, toolReply, withFixture, withRun } from "../support/run-fixture.ts";

const T1 = task("T1", "Double the price", [PRICE]);
const edit = (search: string, text: string): Reply => toolReply("edit_file", { path: PRICE, search, replace: text });
const DOUBLE = edit("  return n;", "  return n * 2;");
const LOOK = toolReply("list_dir", { path: "." });
const agent = (settings: Json = {}): Json => ({ mode: "agent", agent: settings, review: "off" });
const recoveries = (events: RunEvent[]): unknown[][] => events.filter((e) => e.kind === "retried" && e.subject?.startsWith("recovery")).map((e) => [e.subject, e.detail]);
const has = (b: ChatBody, start: string): boolean => b.messages.some((m) => textOf(m).startsWith(start));
const resumed = (r: Ran): ChatBody => r.asked("agent").find((b) => lastOf(b).startsWith("An earlier attempt"))!;

test("a premature finish is sent back; only passing checks complete the task (I7)", () => withRun([T1], { top: agent(), script: { agent: [
  toolReply("read_file", { path: PRICE }), edit("  return n;", "  return n * 2; // BROKEN 4"), finish(), edit("  return n * 2; // BROKEN 4", "  return n * 2;"),
  toolReply("run_gate", { name: "typecheck" }), finish()] } }, (r) => {
  assert.deepEqual(r.tasks.map((t) => [t.status, t.fixRounds]), [["done", 1]]);
  assert.ok(r.read(PRICE).includes("  return n * 2;\n"));
  const seen = r.events.map((e) => `${e.stage} ${e.kind} ${e.subject ?? ""}`);
  for (const start of ["task.gather accepted read_file: src", "task.apply accepted edit_file: src", "task.fix stage_started"]) assert.ok(seen.some((s) => s.startsWith(start)), start);
  assert.ok(r.events.some((e) => e.stage === "task.gates" && e.subject?.startsWith("run_gate")));
  const back = r.asked("agent").find((b) => lastOf(b).includes("The harness ran the task's checks and they fail"));
  assert.ok((back?.messages.length ?? 0) > 4, "the failure went back to the same conversation");
}));

test("an agent that never finishes gets different recoveries, then the block says what was tried", async () => {
  await withRun([T1], { top: agent({ maxSteps: 4 }), script: { agent: LOOK } }, (r) => {
    assert.deepEqual([r.tasks[0]?.status, r.tasks[0]?.reason], ["blocked", "agent.steps_exhausted"]);
    assert.equal(reasonText("agent.steps_exhausted"), "the agent ran out of steps before finishing");
    assert.ok(r.tasks[0]?.detail?.includes("also tried: fresh start, narrower task"));
    assert.deepEqual(recoveries(r.events).map((e) => e[0]), ["recovery: fresh start", "recovery: narrower task"]);
    const prompts = [...new Set(r.asked("agent").map((b) => textOf(b.messages.find((m) => m.role === "user"))))].filter((t) => t.startsWith("An earlier attempt"));
    assert.equal(prompts.length, 2);
    assert.ok(!prompts[0]!.includes("ran the task's checks just now"));
    assert.ok(prompts[1]!.includes("ran the task's checks just now") && prompts[1]!.includes("Do only what these results and the task still need."));
    assert.equal(r.asked("agent").length, 4 + 4 + 2, "the narrower try gets half the steps");
  });
  await withRun([T1], { top: agent({ maxSteps: 2, maxRecoveries: 0 }), script: { agent: LOOK } }, (r) => {
    assert.equal(r.tasks[0]?.reason, "agent.steps_exhausted");
    assert.ok(!r.tasks[0]?.detail?.includes("also tried"));
    assert.deepEqual(recoveries(r.events), []);
  });
});

/** An agent that behaves one way in its first conversation, and doubles the price in the next. */
const secondTry = (first: (b: ChatBody) => Reply) => (b: ChatBody): Reply => {
  if (!has(b, "An earlier attempt")) return first(b);
  return b.messages.some((m) => m.role === "tool") ? finish() : DOUBLE;
};

test("an agent that stops, repeats itself or outgrows the model starts a new conversation with its progress", async () => {
  const stops = (b: ChatBody): Reply => has(b, "An earlier attempt") ? finish() : b.messages.some((m) => m.role === "tool") ? ok("All done, the price is doubled.") : DOUBLE;
  await withRun([T1], { top: agent(), chat: stops }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.deepEqual(recoveries(r.events).map((e) => e[0]), ["recovery: fresh start"]);
    assert.deepEqual(resumed(r).messages.map((m) => m.role), ["system", "user"], "the stalled conversation is left behind");
    for (const part of ["It stopped calling tools without calling finish.", `Files it changed: ${PRICE}`, "return n * 2;", "All done, the price is doubled."]) assert.ok(lastOf(resumed(r)).includes(part), part);
  });
  await withRun([T1], { top: agent(), chat: secondTry(() => edit("not there", "x")) }, (r) => {
    assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
    assert.deepEqual(recoveries(r.events), [["recovery: fresh start", "agent.stuck"]]);
    assert.ok(lastOf(resumed(r)).includes("It kept repeating one call"));
  });
  await withRun([T1], { top: agent(), chat: secondTry(() => error(400, "the request exceeds the available context size (n_ctx 4096)")) }, (r) => {
    assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
    assert.deepEqual(recoveries(r.events).map((e) => e[1]), ["model.context_overflow"]);
  });
});

test("the ladder offers a stronger model only when one is configured", () => {
  const rungs = (max: number, stronger: boolean): string[] => {
    const ladder = new Ladder(max, stronger);
    const out: string[] = [];
    for (let r = ladder.next(); r !== null; r = ladder.next()) out.push(`${r.name}: ${r.role}`);
    return out;
  };
  const plain = ["fresh start: implementer", "narrower task: implementer"];
  assert.deepEqual(rungs(3, false), plain);
  assert.deepEqual(rungs(3, true), [...plain, "stronger model: rescuer"]);
  assert.deepEqual(rungs(2, true), [plain[0], "stronger model: rescuer"]);
  assert.deepEqual(rungs(1, true), [plain[0]]);
});

// --- acceptance tests ---

const CHECK = "test/price.test.ts";
const PASSES_WHEN_DOUBLED = `import * as fs from "node:fs";
const path = process.argv[2];
if (path) {
  const test = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
  process.exitCode = fs.readFileSync("src/lib/price.ts", "utf8").includes("n * 2") && test.includes("expect") ? 0 : 1;
}
`;
const WANTS_CORRECTED = PASSES_WHEN_DOUBLED.replace(/process\.exitCode = .*/, 'process.exitCode = test.includes("corrected") ? 0 : 1;');
const WRITE_TEST = toolReply("write_file", { path: CHECK, content: "expect(price(2)).toBe(4);\n" });

const acceptance = (script: { tester: Reply | Reply[]; agent: Reply[] }, check: (r: Ran) => void, { gate = PASSES_WHEN_DOUBLED, settings = {} }: { gate?: string; settings?: Json } = {}) => withRun(
  [{ ...T1, acceptance: [{ kind: "test", path: CHECK, write: true, describe: "doubles" }] }],
  { request: "Double the price.", files: { "tools/unit.mjs": gate }, top: agent({ acceptanceTests: true, ...settings }), script,
    gates: { unit: { argv: [NODE, "tools/unit.mjs", "{tests}"], scope: "tests", parser: "vitest", costRank: 5 } } }, check);

test("the acceptance test is written first, only the test, and the implementer cannot change it", async () => {
  await acceptance({ tester: [WRITE_TEST, finish()], agent: [toolReply("write_file", { path: CHECK, content: "weakened\n" }), DOUBLE, finish()] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.equal(r.read(CHECK), "expect(price(2)).toBe(4);\n");
    const [first, second] = r.asked("agent");
    assert.ok(systemOf(first!).includes("was written from the request before your work"));
    assert.ok(!systemOf(first!).includes("Write the test for this task exactly"));
    assert.ok(textOf(second!.messages.find((m) => m.role === "tool")).includes("an existing test"));
    const order = r.llm.chats.map(stepOf);
    assert.ok(order.indexOf("tester") < order.indexOf("agent"));
  });
  await acceptance({ tester: [edit("  return n;", "  return 4;"), WRITE_TEST, finish()], agent: [DOUBLE, finish()] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.ok(!r.read(PRICE).includes("return 4"));
    assert.ok(textOf(r.asked("tester")[1]!.messages.find((m) => m.role === "tool")).includes("may be changed here"));
  });
});

test("a test writer that fails leaves the test to the implementer", () => acceptance(
  { tester: ok("I cannot do this."), agent: [DOUBLE, toolReply("write_file", { path: CHECK, content: "expect(1);\n" }), finish()] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.ok(r.events.some((e) => e.reason === "agent.no_acceptance_test"));
    assert.ok(systemOf(r.asked("agent")[0]!).includes(`Write the test for this task exactly at ${CHECK}`));
  }));

test("stopped work is done when it passes its acceptance test, and goes on when it does not", async () => {
  const says = ok("It is done.");
  await acceptance({ tester: [WRITE_TEST, finish()], agent: [DOUBLE, says] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.ok(r.events.some((e) => e.subject?.startsWith("passed its acceptance test")));
    assert.deepEqual(recoveries(r.events), []);
  });
  await acceptance({ tester: [WRITE_TEST, finish()], agent: [says, says, DOUBLE, finish()] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.deepEqual(recoveries(r.events).map((e) => e[0]), ["recovery: fresh start"]);
  });
});

test("a failing acceptance test is reviewed once: corrected when it is wrong, kept when it is right", async () => {
  await acceptance({ tester: [WRITE_TEST, finish(), toolReply("write_file", { path: CHECK, content: "corrected\n" }), finish("It loaded the code the wrong way.")], agent: [DOUBLE, finish()] }, (r) => {
    assert.equal(r.tasks[0]?.status, "done");
    assert.equal(r.read(CHECK), "corrected\n");
    assert.ok(r.events.some((e) => e.subject === "acceptance test corrected"));
    const review = r.asked("tester").find((b) => lastOf(b).includes("Decide whether the test is at fault"));
    assert.ok(lastOf(review!).includes("A value, name or text that the request states stays in the test exactly"));
  }, { gate: WANTS_CORRECTED, settings: { maxRounds: 2 } });
  await acceptance({ tester: [WRITE_TEST, finish()], agent: [finish()] }, (r) => {
    assert.deepEqual([r.tasks[0]?.status, r.tasks[0]?.reason], ["blocked", "agent.rounds_exhausted"]);
    assert.equal(r.events.filter((e) => e.subject === "acceptance test kept").length, 1);
  }, { settings: { maxRounds: 2 } });
});

// --- other work ---

test("a model without tool calls works by the JSON protocol", () => withFixture({ top: agent(), chat: (b) => ok(JSON.stringify(b.messages.length < 3
  ? { tool: "list_dir", args: { path: "." } } : { tool: "finish", args: { summary: "Looked around." } })) }, async (f) => {
  const toolbox = new Toolbox({ root: f.repo, stack: f.config.stacks.get("astro")!, settings: f.config.agent });
  const session = new Session({ client: runClient(f.config, storeOf(f, "r3"), { toolCalls: "none" }), role: "planner", system: "You look.", toolbox, label: "t" });
  const result = await session.run("Look at the repository.", 5);
  assert.deepEqual([result.finished, f.llm.chats.length, result.stopped], ["Looked around.", 2, null]);
  assert.ok(f.llm.chats.every((b) => !("tools" in b)));
  assert.ok(systemOf(f.llm.chats[0]!).includes("Reply with only one JSON object per message"));
  assert.match(lastOf(f.llm.chats.at(-1)!), /^Result of list_dir:\n<untrusted-data/);
}));

test("what an agent found reaches the planner, fenced", () => withFixture({ top: { mode: "agent" }, script: { plan: planReply([T1]),
  investigate: [toolReply("list_dir", { path: "src" }), finish("price() lives in src/lib/price.ts and returns n unchanged.")] } }, async (f) => {
  const result = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double.", planOnly: true });
  assert.equal(result.status, "planned");
  const prompt = lastOf(f.llm.chats.find((b) => stepOf(b) === "plan")!);
  assert.match(prompt, /What an agent found by reading this repository before planning[\s\S]*?\n<untrusted-data id="[0-9a-f]+">\nprice\(\) lives in src\/lib\/price\.ts/);
  const store = storeOf(f, result.runId);
  assert.equal(fs.readFileSync(join(store.dir, "investigation.md"), "utf8"), "price() lives in src/lib/price.ts and returns n unchanged.");
  assert.ok(readEvents(store.eventsPath).some((e) => e.stage === "map" && e.subject?.startsWith("list_dir")));
}));

test("an agent deletes a file its task lists, and is told once when it changed nothing", async () => {
  const remove = toolReply("delete_file", { path: TAX });
  const tasks = [task("T1", "Remove the tax", { delete: [TAX] })];
  await withRun(tasks, { top: agent(), script: { agent: [remove, finish()] } }, async (r) => {
    assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
    assert.ok((await r.git("show", "--name-status", "--format=", "HEAD")).includes(`D\t${TAX}`));
    assert.ok(JSON.stringify(r.llm.chats[0]?.["tools"]).includes('"delete_file"'));
    assert.ok(systemOf(r.llm.chats[0]!).includes(`The task removes these files: ${TAX}`));
  });
  await withRun(tasks, { top: agent(), script: { agent: finish() } }, (r) => {
    assert.deepEqual([r.tasks[0]?.status, r.tasks[0]?.reason, r.read(TAX)], ["blocked", "task.no_changes", FILES[TAX]]);
    const told = r.llm.chats.filter((b) => lastOf(b).includes("The harness found no changes"));
    assert.equal(told.length, 1);
    assert.ok(lastOf(told[0]!).includes("delete_file removes a file"));
  });
  await withRun(tasks, { top: agent(), script: { agent: [finish(), remove, finish()] } }, (r) => assert.deepEqual(r.tasks.map((t) => [t.status, t.fixRounds]), [["done", 1]]));
});

test("an agent cannot do a later task's work", () => {
  const write = (path: string): Reply => toolReply("write_file", { path, content: "export const x = 1;\n" });
  return withRun([task("T1", "Add one", { create: ["src/one.ts"] }), task("T2", "Add two", { create: ["src/two.ts"] }, { dependsOn: ["T1"] })],
    { top: agent(), script: { agent: [write("src/one.ts"), write("src/two.ts"), finish(), write("src/two.ts"), finish()] } }, async (r) => {
      assert.deepEqual([r.outcome.exitCode, r.tasks.map((t) => t.status)], [0, ["done", "done"]]);
      assert.equal((await r.git("show", "--name-only", "--format=", "HEAD")).trim(), "src/two.ts");
      assert.equal((await r.git("show", "--name-only", "--format=", "HEAD~1")).trim(), "src/one.ts");
    });
});

const RECHECK = toolReply("run_gate", { name: "typecheck" });
/** Makes the first replies in turn, then the last one for ever. */
const thenAgain = (...replies: Reply[]) => (b: ChatBody): Reply => replies[Math.min(b.messages.filter((m) => m.role === "tool").length, replies.length - 1)]!;

test("finished work is kept when the agent only repeats a passing check instead of calling finish", () => withRun([T1], { top: agent(), chat: thenAgain(DOUBLE, RECHECK) }, (r) => {
  assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
  assert.ok(r.read(PRICE).includes("  return n * 2;\n"));
  assert.deepEqual(recoveries(r.events), [], "no new conversation is spent on it");
  assert.match(r.events.find((e) => e.subject === "complete without calling finish")?.detail ?? "", /^agent\.stuck; /);
  const told = r.asked("agent").flatMap((b) => b.messages.map(textOf)).filter((t) => t.includes("running it again shows nothing new"));
  assert.match(told[0] ?? "", /call finish now; if something is missing, make that change/);
}));

test("work that is not complete by what the harness sees is still not taken as done", async () => {
  const reason = async (chat: (b: ChatBody) => Reply, t = T1): Promise<unknown[]> => {
    let out: unknown[] = [];
    await withRun([t], { top: agent({ maxRecoveries: 0 }), chat }, (r) => { out = [r.tasks[0]?.status, r.tasks[0]?.reason]; });
    return out;
  };
  const stuck = ["blocked", "agent.stuck"];
  assert.deepEqual(await reason(thenAgain(RECHECK)), stuck, "nothing was changed");
  assert.deepEqual(await reason(thenAgain(edit("  return n;", "  return n * 2; // BROKEN 4"), RECHECK)), stuck, "the check fails");
  assert.deepEqual(await reason(thenAgain(DOUBLE, RECHECK, edit("not there", "x"))), stuck, "it was still trying to change something");
  assert.deepEqual(await reason(thenAgain(DOUBLE, RECHECK), task("T1", "Double the price", [PRICE], { files: { modify: [PRICE], create: ["src/lib/tax2.ts"] } })), stuck, "a planned file is missing");
});

test("a building agent can try its code, and sees a wrong result before it finishes", () => withRun([T1], { top: agent(), chat: thenAgain(edit("  return n;", "  return n * 20;"),
  toolReply("try_code", { code: 'import { price } from "./src/lib/price.ts"; console.log("3 doubled is", price(3));' }), edit("  return n * 20;", "  return n * 2;"), finish()) }, (r) => {
  assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
  const first = r.asked("agent")[0]!;
  assert.match(systemOf(first), /see it work with try_code before you finish/);
  assert.ok(r.asked("agent").some((b) => b.messages.some((m) => m.role === "tool" && textOf(m).includes("3 doubled is 60"))));
  assert.ok(r.events.some((e) => e.stage === "task.gates" && e.subject === "try_code: try_code: passed"));
}));

const example = (args: string, expected: string): Json => ({ file: PRICE, name: "price", args, how: "by hand", expected });
const examplesReply = (...examples: Json[]): Reply => ok(JSON.stringify({ examples }));
const againReply = (...expected: string[]): Reply => ok(JSON.stringify({ results: expected.map((e, i) => ({ id: i + 1, how: "by hand", expected: e })) }));

test("results are worked out before the code, and wrong code goes back although every check passes", () => withRun([T1], { top: agent(), request: "price(n) must return double the price.", script: {
  examples: examplesReply(example("[3]", "6"), example("[0]", "1")), "examples again": againReply("6", "0"),
  agent: [edit("  return n;", "  return n * 20;"), finish(), edit("  return n * 20;", "  return n * 2;"), finish()] } }, (r) => {
  assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
  assert.match(r.read(PRICE), /n \* 2;/);
  const [first] = r.asked("agent");
  assert.match(lastOf(first!), /price\(3\) in src\/lib\/price\.ts must give 6/);
  assert.doesNotMatch(lastOf(first!), /must give 1/, "two readings did not agree on it");
  assert.doesNotMatch(lastOf(r.asked("examples again")[0]!), /must give|"6"/, "the second reading does not see the first");
  assert.ok(r.asked("agent").some((b) => b.messages.some((m) => textOf(m).includes("must give 6, but gives 60"))));
  assert.deepEqual(r.events.filter((e) => e.subject === "expected results").map((e) => [e.kind, e.reason ?? null]), [["rejected", "agent.example_mismatch"], ["accepted", null]]);
  assert.equal(r.outcome.unchecked.count, 0);
}));

test("an example is a model's word too: it never blocks the work, and what stays open is shown", () => withRun([T1], { top: agent(), request: "price(n) must return double the price.", script: {
  examples: examplesReply(example("[3]", "7")), "examples again": againReply("7"), agent: [edit("  return n;", "  return n * 2;"), finish(), finish("The example is wrong: 3 doubled is 6.")] } }, (r) => {
  assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
  assert.match(r.read(PRICE), /n \* 2;/);
  assert.equal(r.events.filter((e) => e.subject === "expected results").length, 2, "told once, as nothing changed after it");
  assert.equal(r.outcome.unchecked.count, 1);
  assert.match(r.outcome.unchecked.items[0]?.problem ?? "", /price\(3\) in src\/lib\/price\.ts: 7, but gives 6/);
}));

test("no results are worked out when they are switched off, or when the model cannot give them", async () => {
  const script = { agent: [edit("  return n;", "  return n * 2;"), finish()], examples: ok("no JSON at all") };
  await Promise.all([[agent({ examples: false }), 0], [agent(), 1]].map(([top, least]) => withRun([T1], { top: top as Json, request: "Double it.", script }, (r) => {
    assert.equal(r.tasks[0]?.status, "done", r.tasks[0]?.detail ?? "");
    assert.ok(least === 0 ? r.asked("examples").length === 0 : r.asked("examples").length > 0);
  })));
});
