// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe, test } from "node:test";
import { Mailbox } from "../../src/agent/mailbox.ts";
import { Session, type SessionOptions } from "../../src/agent/session.ts";
import { parseAgentSettings } from "../../src/agent/settings.ts";
import { Toolbox } from "../../src/agent/toolbox.ts";
import { join } from "../../src/fsx.ts";
import { parseStack } from "../../src/gates/gate.ts";
import { estimate, estimateMessages } from "../../src/model/tokens.ts";
import type { Json } from "../../src/parse.ts";
import { Events, readEvents } from "../../src/state/events.ts";
import { Notes } from "../../src/state/notes.ts";
import { RunStore } from "../../src/state/run-store.ts";
import { type ChatBody, FakeLlm, type Reply, ok, textOf } from "../support/fake-llm.ts";
import { testClient, withDir, writeFiles } from "../support/helpers.ts";
import { PRICE, finish, replace, task, toolReply, withFixture, stepOf } from "../support/run-fixture.ts";
import { pipelineFor, planReply, storeOf } from "../support/run-fixture.ts";

let n = 0;
const call = (name: string, args: unknown): Json => ({ id: `c${(n += 1)}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const calls = (...list: Json[]): Reply => ok("", { tool_calls: list });
const tool = (name: string, args: Json): Reply => calls(call(name, args));
const done = (): Reply => tool("finish", { summary: "Done." });

interface S { session: Session; llm: FakeLlm; bodies(): ChatBody[] }
async function withSession(o: { context?: number; native?: boolean; inbox?: (llm: () => FakeLlm) => NonNullable<SessionOptions["inbox"]> }, script: (i: number) => Reply, body: (s: S) => Promise<void>): Promise<void> {
  await withDir(async (tmp) => {
    const root = join(tmp, "wt");
    writeFiles(root, { "a.txt": "one\ntwo\n", "big.txt": Array.from({ length: 400 }, (_, i) => `line ${i + 1} of the big file\n`).join("") });
    const llm = await FakeLlm.start({ chat: (_, i) => script(i) });
    const client = testClient(llm.baseUrl, tmp, { caps: { contextTokens: o.context ?? 60_000, toolCalls: o.native === false ? "none" : "native" }, profile: { maxOutputTokens: 1000 } });
    const toolbox = new Toolbox({ root, stack: parseStack("s", { gates: {} }), settings: parseAgentSettings({ maxFilesPerTask: 50 }), writable: true });
    const inbox = o.inbox?.(() => llm);
    try {
      await body({ session: new Session({ client, role: "implementer", system: "You work.", toolbox, label: "t", ...(inbox ? { inbox } : {}) }), llm, bodies: () => llm.chats });
    } finally {
      llm.stop();
    }
  });
}
const joined = (b: ChatBody | undefined): string => (b?.messages ?? []).map(textOf).join("\n");

// --- repeating (a field run did it for an hour) ---

describe("repeating", { concurrency: true }, () => {
  test("a call repeated with the same result is pointed out, then stopped", () => withSession({}, () => tool("read_file", { path: "a.txt" }), async ({ session, bodies }) => {
    const r = await session.run("Do it.", 40);
    assert.deepEqual([r.stopped, r.finished, session.steps], ["stuck", null, 6]);
    const told = bodies().slice(1).map((b) => textOf(b.messages.filter((m) => m.role === "tool").at(-1)));
    assert.ok(!told[1]?.includes("exact call"));
    assert.match(told[2] ?? "", /<\/untrusted-data id="[0-9a-f]+">\n\nYou have made this exact call 3 times/, "the note is the harness's, outside the fence");
  }));

  test("a rewrite that changes nothing counts as repeating", () => withSession({}, () => tool("write_file", { path: "new.txt", content: "x\n" }), async ({ session }) => {
    assert.equal((await session.run("Do it.", 40)).stopped, "stuck");
    assert.equal(session.steps, 7, "the write that changed the file does not count");
  }));

  test("the same check after each change is not repeating", () => withSession({}, (i) => (i >= 20 ? done() : i % 2 === 0 ? tool("write_file", { path: "n.txt", content: `${i}\n` }) : tool("read_file", { path: "a.txt" })), async ({ session }) => {
    const r = await session.run("Do it.", 40);
    assert.deepEqual([r.finished, r.stopped], ["Done.", null]);
  }));

  test("writing back and forth is a cycle", () => withSession({}, (i) => tool("write_file", { path: "osc.txt", content: i % 2 === 0 ? "A\n" : "B\n" }), async ({ session, bodies }) => {
    assert.equal((await session.run("Do it.", 30)).stopped, "stuck");
    assert.ok(joined(bodies().at(-1)).includes("Stop oscillating"));
  }));

  test("a new stretch starts the count anew", () => withSession({}, (i) => (i === 5 || i > 10 ? done() : tool("read_file", { path: "a.txt" })), async ({ session }) => {
    assert.equal((await session.run("Do it.", 40)).finished, "Done.");
    const before = session.steps;
    await session.run("Go on.", 40);
    assert.ok(session.steps > before + 2);
  }));
});

// --- staying inside the context ---

const long = (steps: number, native = true) => (i: number): Reply => {
  const ask = (name: string, args: Json) => (native ? tool(name, args) : ok(JSON.stringify({ tool: name, args })));
  if (i >= steps) return ask("finish", { summary: "Done." });
  return i % 3 === 2 ? ask("read_file", { path: "big.txt", start_line: i, end_line: i + 60 }) : ask("write_file", { path: `f${i}.txt`, content: `text ${i} `.repeat(300) });
};

describe("the context", { concurrency: true }, () => {
  for (const native of [true, false]) {
    test(`a long conversation stays inside it ${native ? "with tool calls" : "by JSON"}`, () => withSession({ context: 14_000, native }, long(24, native), async ({ session, bodies }) => {
      assert.equal((await session.run("THE TASK: write the files.", 60)).finished, "Done.");
      for (const b of bodies()) {
        assert.ok(estimateMessages(b.messages) + (b["tools"] ? estimate(JSON.stringify(b["tools"])) : 0) + b.max_tokens <= 14_000);
        assert.ok(textOf(b.messages.find((m) => m.role === "user")).startsWith("THE TASK: write the files."), "the task always stays");
      }
      const last = bodies().at(-1)?.messages ?? [];
      assert.ok(joined(bodies().at(-1)).includes("Your earlier steps in this conversation"));
      assert.match(textOf(last[1]), /<untrusted-data id="[0-9a-f]+">\n(?:\(\d+ older steps\)\n)?- \w+: /, "what was dropped is fenced, one line each");
      assert.ok(!last.some((m, i) => m.role === "user" && last[i + 1]?.role === "user"), "two user messages never follow each other");
      if (native) {
        const kept = last.flatMap((m) => m.tool_calls ?? []).map((c) => (c as Json)["id"]);
        assert.deepEqual(last.filter((m) => m.role === "tool").map((m) => m.tool_call_id), kept, "every call kept has its result");
      }
    }));
  }

  test("what the user said is kept when the steps around it are dropped", () => {
    let said = false;
    const inbox = (llm: () => FakeLlm) => ({ peek: () => (said || llm().chats.length < 3 ? [] : [{ seq: 1, at: "", text: "Use the blue logo." }]), commit: (notes: readonly unknown[]) => { said ||= notes.length > 0; } });
    return withSession({ context: 14_000, inbox }, long(24), async ({ session, bodies }) => {
      await session.run("THE TASK: write the files.", 60);
      assert.ok(said && joined(bodies().at(-1)).includes("Use the blue logo."));
    });
  });

  test("a short conversation is left alone", () => withSession({ context: 200_000 }, long(6), async ({ session, bodies }) => {
    await session.run("THE TASK: write the files.", 60);
    assert.equal(bodies().at(-1)?.messages.filter((m) => m.role === "tool").length, 6);
    assert.ok(!joined(bodies().at(-1)).includes("Your earlier steps"));
  }));
});

test("broken tool calls get an error, and one without a name is dropped", () => withSession({}, (i) => (i === 0 ? calls(call("read_file", "{broken"), { id: "orph", type: "function", function: {} }) : done()), async ({ session, bodies }) => {
  assert.equal((await session.run("Do it.", 5)).finished, "Done.");
  const last = bodies().at(-1)?.messages ?? [];
  assert.ok(textOf(last.find((m) => m.role === "tool")).includes("error: invalid JSON in tool arguments"));
  assert.ok(!last.flatMap((m) => m.tool_calls ?? []).some((c) => (c as Json)["id"] === "orph"));
}));

test("finish counts at the step limit, but not after a failed write in the same reply", async () => {
  await withSession({}, () => calls(call("read_file", { path: "a.txt" }), call("finish", { summary: "Done at cap." })), async ({ session }) => {
    assert.deepEqual([(await session.run("Do it.", 1)).finished, session.steps], ["Done at cap.", 1]);
  });
  await withSession({}, (i) => (i === 0 ? calls(call("edit_file", { path: "a.txt", search: "missing", replace: "x" }), call("finish", { summary: "Premature." })) : done()), async ({ session, bodies }) => {
    assert.equal((await session.run("Do it.", 5)).finished, "Done.");
    assert.ok(joined(bodies().at(-1)).includes("finish ignored because an earlier write or gate call"));
  });
});

// --- the user's notes and answers ---

test("notes reach the agent once, and a question waits for an answer", () => withDir(async (tmp) => {
  const store = new RunStore(join(tmp, "runs"), "r1");
  store.writeRun({ status: "running", mode: "agent" });
  const notes = new Notes(store.dir);
  const box = (timeoutSec: number, sleep: () => Promise<void> = async () => {}) => new Mailbox({ store, events: new Events(store.eventsPath, "r1"), taskId: "T1", timeoutSec, sleep });
  notes.add("Use the existing Button component.");
  let answered = false;
  const b = box(5, async () => {
    if (!answered) notes.add("Info, the default.");
    answered = true;
  });
  const first = b.peek();
  assert.deepEqual([first.map((x) => x.text), store.readRun()["notesRead"]], [["Use the existing Button component."], undefined], "looking does not mark them read");
  b.commit(first);
  assert.deepEqual([b.peek(), store.readRun()["notesRead"]], [[], 1]);
  assert.equal(await b.ask("Which tone should the badge use by default?"), "The user answered: Info, the default.");
  assert.deepEqual([store.readRun()["agentQuestion"] ?? null, store.readRun()["notesRead"]], [null, 2], "the question is cleared once answered");
  assert.match(await box(2).ask("Anything?"), /^No answer came within 2 seconds\. Decide yourself/);
  const kinds = readEvents(store.eventsPath).map((e) => `${e.kind} ${e.subject}`);
  for (const k of ["question agent question", "accepted note from the user", "skipped agent question timed out"]) assert.ok(kinds.includes(k), k);
  assert.ok(readEvents(store.eventsPath).some((e) => e.detail?.startsWith("[answers agent question]")));
  assert.equal(box(0).asker, null, "askTimeoutSec 0 turns asking off");
  assert.throws(() => notes.add("   "), { name: "ParseError" });
}));

test("the agent asks, and gets the user's answer in the middle of its task", () => {
  const steps = [toolReply("ask_user", { question: "Double, or triple?" }), toolReply("edit_file", { path: PRICE, search: "  return n;", replace: "  return n * 2;" }), finish("Doubled, as answered.")];
  let i = 0;
  const chat = (b: ChatBody): Reply => (stepOf(b) === "plan" ? planReply([task("T1", "Change the price", [PRICE])]) : stepOf(b) === "agent" ? steps[Math.min(i++, 2)]! : replace("x", "x", "x"));
  return withFixture({ chat, top: { review: "off", mode: "agent", agent: { askTimeoutSec: 30, investigate: false } } }, async (f) => {
    const store = storeOf(f, "r2");
    const timer = setInterval(() => {
      if (!fs.existsSync(join(store.dir, "run.json")) || !store.readRun()["agentQuestion"]) return;
      clearInterval(timer);
      new Notes(store.dir).add("Double.");
    }, 100);
    const r = await pipelineFor(f).start({ repo: f.repo, request: "Change the price.", runId: "r2" }).finally(() => clearInterval(timer));
    assert.equal(r.status, "done");
    assert.ok(f.llm.chats.some((b) => b.messages.some((m) => m.role === "tool" && textOf(m).includes("The user answered: Double."))));
  });
});

test("repeated edit_file misses on one file warn after 3 and stop after 6 even with different search strings", () =>
  withSession({}, (i) => tool("edit_file", { path: "a.txt", search: `missing-${i}`, replace: "x" }), async ({ session, bodies }) => {
    const r = await session.run("Edit a.txt.", 20);
    assert.deepEqual([r.stopped, r.finished, session.steps], ["stuck", null, 6]);
    const thirdTool = bodies()[3]?.messages.filter((m) => m.role === "tool").at(-1);
    assert.match(textOf(thirdTool), /edit_file failed on that file 3 times in a row/);
  }));

test("overlapping reads of unchanged lines warn after 3 repeats and stop as stuck", () =>
  withSession({}, (i) => {
    const ranges: [number, number][] = [[1, 200], [186, 361], [1, 200], [200, 361], [180, 350], [50, 150], [10, 120], [1, 180]];
    const [start_line, end_line] = ranges[Math.min(i, ranges.length - 1)]!;
    return tool("read_file", { path: "big.txt", start_line, end_line });
  }, async ({ session, bodies }) => {
    const r = await session.run("Read big.txt.", 25);
    assert.equal(r.stopped, "stuck");
    assert.equal(r.finished, null);
    assert.equal(session.steps, 8, "2 reads covering 1-361, then 6 covered repeats");
    const fifthTool = bodies()[5]?.messages.filter((m) => m.role === "tool").at(-1);
    assert.match(textOf(fifthTool), /Lines 180-350 of big\.txt stand unchanged above, and you have read parts of this file 3 times/);
  }));

test("reading new uncovered lines or re-reading after a write is not treated as a read loop", () =>
  withSession({}, (i) => {
    if (i === 0) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    if (i === 1) return tool("read_file", { path: "big.txt", start_line: 101, end_line: 200 });
    if (i === 2) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    if (i === 3) return tool("read_file", { path: "big.txt", start_line: 201, end_line: 300 }); // new lines reset count
    if (i === 4) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    if (i === 5) return tool("edit_file", { path: "big.txt", search: "line 1 of the big file", replace: "LINE 1 of the big file" });
    if (i >= 6 && i <= 8) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    return done();
  }, async ({ session }) => {
    const r = await session.run("Inspect and update big.txt.", 20);
    assert.deepEqual([r.finished, r.stopped], ["Done.", null]);
  }));

test("reading again after compaction stays allowed", () =>
  withSession({ context: 14_000 }, (i) => {
    if (i === 0) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 120 });
    if (i >= 1 && i <= 24) return tool("write_file", { path: `f${i}.txt`, content: `fill ${i} `.repeat(300) });
    if (i >= 25 && i <= 27) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 120 });
    return done();
  }, async ({ session, bodies }) => {
    const r = await session.run("Write files and re-check big.txt.", 40);
    assert.deepEqual([r.finished, r.stopped], ["Done.", null]);
    assert.ok(joined(bodies().at(-1)).includes("Your earlier steps in this conversation"), "compaction ran");
  }));

test("a trimmed read_file result drops its covered range so re-reading stays allowed", () =>
  withSession({ context: 16_000 }, (i) => {
    if (i === 0) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 120 });
    if (i >= 1 && i <= 23) return tool("read_file", { path: "big.txt", start_line: 120 + i, end_line: 120 + i + 30 });
    if (i === 24) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    if (i === 25) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    if (i === 26) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 100 });
    return done();
  }, async ({ session, bodies }) => {
    const r = await session.run("Read files and re-read big.txt after trim.", 40);
    assert.deepEqual([r.finished, r.stopped], ["Done.", null]);
    const last = joined(bodies().at(-1));
    assert.ok(last.includes("(earlier result, trimmed:"), "older read was trimmed");
    assert.ok(!last.includes("stand unchanged above"), "trimmed range must not warn as covered");
  }));

test("going back to a file between reads of other files is normal work", () =>
  withSession({}, (i) => {
    if (i >= 16) return done();
    return i % 2 === 0 ? tool("read_file", { path: "big.txt", start_line: 1 + (i % 4), end_line: 50 }) : tool("read_file", { path: "big.txt", start_line: 100 + i * 10, end_line: 109 + i * 10 });
  }, async ({ session }) => {
    const r = await session.run("Compare the parts.", 25);
    assert.deepEqual([r.finished, r.stopped], ["Done.", null]);
  }));
