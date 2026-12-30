// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { buildFindingsFromEvidence, isAnnouncementOnly } from "../../src/agent/investigator.ts";
import { News } from "../../src/agent/news.ts";
import { join } from "../../src/fsx.ts";
import { estimate } from "../../src/model/tokens.ts";
import { ok } from "../support/fake-llm.ts";
import { parallelTest as test } from "../support/helpers.ts";
import { PRICE, finish, lastOf, pipelineFor, planReply, stepOf, storeOf, task, toolReply, withFixture } from "../support/run-fixture.ts";

const T1 = task("T1", "Double the price", [PRICE]);
const READ_PRICE = toolReply("read_file", { path: PRICE, from: 1, to: 10 });
const SEARCH_PRICE = toolReply("search", { text: "price" });

test("isAnnouncementOnly distinguishes empty/intention-only text from concrete findings", () => {
  assert.equal(isAnnouncementOnly(""), true);
  assert.equal(isAnnouncementOnly("   \n  "), true);
  assert.equal(isAnnouncementOnly("I'll start by exploring the repository structure to understand the codebase."), true);
  assert.equal(isAnnouncementOnly("Let me check the files."), true);
  assert.equal(isAnnouncementOnly("I'll continue investigating."), true);
  assert.equal(isAnnouncementOnly("Found price() in src/lib/price.ts returning n unchanged."), false);
  assert.equal(isAnnouncementOnly("The bug is on line 4 of `allTools()`."), false);
});

test("no finish: asks once without tools, keeps model summary plus built evidence, fenced", () => withFixture({
  top: { mode: "agent", agent: { maxInvestigateSteps: 2 } },
  script: {
    plan: planReply([T1]),
    investigate: [READ_PRICE, SEARCH_PRICE, ok("price() lives in src/lib/price.ts and returns n unchanged.")],
  },
}, async (f) => {
  const result = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double.", planOnly: true });
  assert.equal(result.status, "planned");
  const invCalls = f.llm.chats.filter((b) => stepOf(b) === "investigate");
  assert.equal(invCalls.length, 3, "2 tool turns plus 1 tool-free summary turn");
  assert.ok(!("tools" in invCalls[2]!), "summary turn must be tool-free");
  const prompt = lastOf(f.llm.chats.find((b) => stepOf(b) === "plan")!);
  assert.match(prompt, /<untrusted-data id="[0-9a-f]+">[\s\S]*Summary:[\s\S]*src\/lib\/price\.ts[\s\S]*Files read:[\s\S]*Searches:[\s\S]*Key lines read:[\s\S]*<\/untrusted-data id="[0-9a-f]+">/);
  const saved = fs.readFileSync(join(storeOf(f, result.runId).dir, "investigation.md"), "utf8");
  assert.ok(saved.includes("Files read:") && saved.includes(PRICE) && saved.includes("return n;"));
}));

test("empty text on summary turn still hands built tool-call findings to planner", () => withFixture({
  top: { mode: "agent", agent: { maxInvestigateSteps: 2 } },
  script: {
    plan: planReply([T1]),
    investigate: [READ_PRICE, SEARCH_PRICE, ok("")],
  },
}, async (f) => {
  const result = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double.", planOnly: true });
  assert.equal(result.status, "planned");
  const saved = fs.readFileSync(join(storeOf(f, result.runId).dir, "investigation.md"), "utf8");
  assert.ok(!saved.includes("Summary:"));
  assert.ok(saved.includes("Files read:") && saved.includes(PRICE));
  assert.ok(saved.includes("Searches:") && saved.includes('"price"'));
  assert.ok(saved.includes("Key lines read:"));
}));

test("announcement-only summary is dropped and replaced by built findings", () => withFixture({
  top: { mode: "agent", agent: { maxInvestigateSteps: 1 } },
  script: {
    plan: planReply([T1]),
    investigate: [READ_PRICE, ok("I'll start by exploring the repository structure to understand the codebase.")],
  },
}, async (f) => {
  const result = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double.", planOnly: true });
  assert.equal(result.status, "planned");
  const saved = fs.readFileSync(join(storeOf(f, result.runId).dir, "investigation.md"), "utf8");
  assert.ok(!saved.includes("I'll start by exploring"));
  assert.ok(saved.includes("Files read:") && saved.includes(PRICE) && saved.includes("lines 1-"));
}));

test("buildFindingsFromEvidence skips imports, prefers request/search matches with context", () => {
  const calls = [
    { tool: "search", args: { text: "MAX_TOOLS" }, output: "1 matches:\nsrc/mcp.ts:55: }).slice(0, MAX_TOOLS);" },
    {
      tool: "read_file",
      args: { path: "src/mcp.ts" },
      output: [
        "src/mcp.ts lines 1-12 of 60:",
        "   1| import { a } from './a.ts';",
        "   2| import { b } from './b.ts';",
        "   3| import { c } from './c.ts';",
        "   4| import { d } from './d.ts';",
        "   5| const unrelated = 1;",
        "   6| const helper = 2;",
        "   7| const readOnly = true;",
        "   8| const list = items.filter((t) => t.readOnly);",
        "   9| return list.slice(0, MAX_TOOLS);",
        "  10| }",
      ].join("\n"),
    },
  ];
  const built = buildFindingsFromEvidence(calls, null, 1200, "Read-only tools after position 40 disappear.");
  assert.ok(!built.includes("import { a }"), "import lines must be skipped");
  assert.ok(built.includes("MAX_TOOLS"), "search term match must be included");
  assert.ok(built.includes("readOnly"), "request term match and neighbor context must be included");
});

test("buildFindingsFromEvidence keeps best lines across multiple reads of the same file", () => {
  const calls = [
    {
      tool: "read_file",
      args: { path: "src/ui/conversation.ts" },
      output: [
        "src/ui/conversation.ts lines 335-341 of 600:",
        " 335| const done = true;",
        " 336| events.event('done', { finish, buildable });",
        " 337| return;",
      ].join("\n"),
    },
    {
      tool: "read_file",
      args: { path: "src/ui/conversation.ts" },
      output: [
        "src/ui/conversation.ts lines 1-3 of 600:",
        "   1| import { x } from './x.ts';",
        "   2| import { y } from './y.ts';",
        "   3| export const VERSION_TAG = 'ok';",
      ].join("\n"),
    },
  ];
  const built = buildFindingsFromEvidence(calls, null, 1200, "Stopped replies must omit buildable on done.");
  assert.ok(built.includes("events.event('done', { finish, buildable });"), "must retain matching line from earlier read");
  assert.ok(built.includes("lines 1-3, 335-341 of 600"), "must merge line ranges from all reads");
});

test("buildFindingsFromEvidence orders files by matching lines first, then most recently read", () => {
  const calls = [
    {
      tool: "read_file",
      args: { path: "src/unrelated-first.ts" },
      output: "src/unrelated-first.ts lines 1-2 of 10:\n   1| export const alpha = 1;\n   2| export const beta = 2;",
    },
    {
      tool: "read_file",
      args: { path: "src/target-match.ts" },
      output: "src/target-match.ts lines 1-3 of 10:\n   1| export function patchCssRootTokens() {\n   2|   const customProp = '--bg';\n   3|   return customProp;\n   4| }",
    },
    {
      tool: "read_file",
      args: { path: "src/unrelated-last.ts" },
      output: "src/unrelated-last.ts lines 1-2 of 10:\n   1| export const gamma = 3;\n   2| export const delta = 4;",
    },
  ];
  const built = buildFindingsFromEvidence(calls, null, 1200, "Fix patchCssRootTokens matching.");
  const iMatch = built.indexOf("- src/target-match.ts");
  const iLast = built.indexOf("- src/unrelated-last.ts");
  const iFirst = built.indexOf("- src/unrelated-first.ts");
  assert.ok(iMatch >= 0 && iLast > iMatch && iFirst > iLast, `expected match < last < first, got ${iMatch}, ${iLast}, ${iFirst}`);
});

test("buildFindingsFromEvidence cuts long evidence to budget while preserving file paths and line ranges", () => {
  const calls = Array.from({ length: 20 }, (_, i) => ({
    tool: "read_file",
    args: { path: `src/mod${i}.ts` },
    output: `src/mod${i}.ts lines 1-40 of 40:\n` + Array.from({ length: 40 }, (__, ln) => `${String(ln + 1).padStart(4)}| export const value${i}_${ln} = "${"x".repeat(80)}";`).join("\n"),
  }));
  const budget = 350;
  const built = buildFindingsFromEvidence(calls, "Investigated module layout in src/mod0.ts.", budget, "Update mod0 value.");
  assert.ok(estimate(built) <= budget + 10, `expected <= ${budget} tokens, got ${estimate(built)}`);
  assert.ok(built.includes("Files read:"));
  assert.ok(built.includes("src/mod0.ts (lines 1-40 of 40)"));
});

test("resumed run reuses saved investigation.md without calling investigate again", () => withFixture({
  top: { mode: "agent", agent: { maxInvestigateSteps: 1 } },
  script: {
    plan: [
      ok(JSON.stringify({ tasks: [], questions: [{ text: "Which currency?", blocking: true }] })),
      planReply([T1]),
    ],
    investigate: [READ_PRICE, ok("")],
    agent: [toolReply("edit_file", { path: PRICE, search: "  return n;", replace: "  return n * 2;" }), finish()],
  },
}, async (f) => {
  const first = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double." });
  assert.equal(first.status, "waiting");
  const callsAfterFirst = f.llm.chats.filter((b) => stepOf(b) === "investigate").length;
  assert.ok(callsAfterFirst >= 1);
  const second = await pipelineFor(f).answer(first.runId, ["EUR"], { acceptChanges: false });
  assert.equal(second.status, "done");
  assert.equal(f.llm.chats.filter((b) => stepOf(b) === "investigate").length, callsAfterFirst, "resumed run must not re-investigate");
  const secondPlan = lastOf(f.llm.chats.filter((b) => stepOf(b) === "plan").at(-1)!);
  assert.ok(secondPlan.includes(PRICE));
}));

test("an investigation ends when three calls in a row show nothing new, and hands on what it found", () => withFixture({
  top: { mode: "agent", agent: { maxInvestigateSteps: 30 } },
  script: { plan: planReply([T1]), investigate: [READ_PRICE, READ_PRICE, READ_PRICE, READ_PRICE, ok("price() lives in src/lib/price.ts and returns n unchanged.")] },
}, async (f) => {
  const result = await pipelineFor(f).start({ repo: f.repo, request: "Make prices double.", planOnly: true });
  assert.equal(result.status, "planned");
  assert.equal(f.llm.chats.filter((b) => stepOf(b) === "investigate").length, 5, "one reading, three more of the same, the summary");
  const store = storeOf(f, result.runId);
  assert.match(fs.readFileSync(join(store.dir, "investigation.md"), "utf8"), /Summary:[\s\S]*Key lines read:[\s\S]*return n;/);
  assert.match(fs.readFileSync(store.eventsPath, "utf8"), /4 tool calls, nothing new came up any more/);
}));

const file = (from: number, ...lines: string[]): string => `src/a.ts lines ${from}-${from + lines.length - 1} of 90:\n${lines.map((l, i) => `${String(from + i).padStart(5)}|${l}`).join("\n")}\n(80 more lines; read on from line 9)`;

test("News counts a line once, however it was found", () => {
  const news = new News();
  const quiet = (tool: string, args: Record<string, unknown>, output: string): boolean => (news.add(tool, args, output), news.isOver);
  for (let i = 0; i < 5; i += 1) assert.equal(quiet("search", { text: "x" }, 'no match for "x"'), false, "no code was read yet");
  assert.equal(quiet("read_file", { path: "src/a.ts" }, file(1, "const a = 1;", "", "const b = 2;")), false);
  quiet("read_file", { path: "src/a.ts", from: 3 }, file(3, "const b = 2;"));
  quiet("search", { text: "a = 1" }, "1 matches:\nsrc/a.ts:1: const a = 1;");
  assert.equal(quiet("read_file", { path: "src/a.ts", from: 3 }, file(3, "const b = 2;", "const c = 3;")), false, "one new line is news");
  quiet("run_gate", { name: "test" }, "test: passed in 120 ms");
  quiet("run_gate", { name: "test" }, "test: passed in 98 ms");
  quiet("read_file", { path: "src/b.ts" }, "error: src/b.ts does not exist");
  assert.equal(quiet("search", { text: "a = 1" }, "1 matches:\nsrc/a.ts:1: const a = 1;"), true, "a check again, an error, a known line");
  assert.equal(quiet("list_dir", { path: "src" }, "src:\na.ts\nb.ts"), false, "it can go on from there");
  assert.equal(quiet("list_dir", { path: "test" }, "test:\na.ts"), false, "the same name in another folder is new");
});
