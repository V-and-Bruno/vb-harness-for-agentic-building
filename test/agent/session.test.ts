// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe, test } from "node:test";
import { canonicalJson } from "../../src/agent/evidence.ts";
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

describe("compaction evidence and canonical repeats", { concurrency: true }, () => {
  test("canonicalJson sorts object keys recursively and drops undefined", () => {
    assert.equal(canonicalJson({ b: 2, a: { z: 1, y: 2 }, u: undefined }), canonicalJson({ a: { y: 2, z: 1 }, b: 2 }));
    assert.equal(canonicalJson([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
  });

  test("compaction keeps path, merged line range, and scored key lines (skipping imports)", () =>
    withDir(async (tmp) => {
      const root = join(tmp, "wt");
      const targetLines = [
        "import { alpha } from './alpha.ts';",
        "import { beta } from './beta.ts';",
        "import { gamma } from './gamma.ts';",
        "export function computeInvoiceTotal(items: number[]): number {",
        "  return items.reduce((sum, x) => sum + x, 0);",
        "}",
        ...Array.from({ length: 40 }, (_, i) => `const spacer_${i} = ${i};`),
        "export function formatInvoiceLabel(total: number): string {",
        "  return `Total: ${total}`;",
        "}",
      ];
      writeFiles(root, { "invoice.ts": `${targetLines.join("\n")}\n` });
      const script = (i: number): Reply => {
        if (i === 0) return tool("read_file", { path: "invoice.ts", start_line: 1, end_line: 15 });
        if (i === 1) return tool("read_file", { path: "invoice.ts", start_line: 12, end_line: 50 });
        if (i >= 24) return done();
        return tool("write_file", { path: `fill${i}.txt`, content: `filler ${i} `.repeat(300) });
      };
      const llm = await FakeLlm.start({ chat: (_, i) => script(i) });
      const client = testClient(llm.baseUrl, tmp, { caps: { contextTokens: 14_000, toolCalls: "native" }, profile: { maxOutputTokens: 1000 } });
      const toolbox = new Toolbox({ root, stack: parseStack("s", { gates: {} }), settings: parseAgentSettings({ maxFilesPerTask: 50 }), writable: true });
      try {
        const session = new Session({ client, role: "implementer", system: "You work.", toolbox, label: "t" });
        const r = await session.run("Update computeInvoiceTotal to handle discounts.", 60);
        assert.equal(r.finished, "Done.");
        const last = joined(llm.chats.at(-1));
        assert.ok(last.includes("Key evidence kept from dropped steps"), "must include compact evidence section");
        assert.ok(last.includes("- invoice.ts (lines 1-50 of 49)") || last.includes("- invoice.ts (lines 1-49 of 49)"), "must merge line ranges across reads");
        assert.ok(last.includes("computeInvoiceTotal"), "must retain request-matching line");
        assert.ok(!last.includes("Key lines read:\ninvoice.ts:\n   1| import"), "must skip import lines in key excerpts");
        for (const b of llm.chats) {
          assert.ok(estimateMessages(b.messages) + (b["tools"] ? estimate(JSON.stringify(b["tools"])) : 0) + b.max_tokens <= 14_000);
        }
      } finally {
        llm.stop();
      }
    }));

  test("writing to a file invalidates its prior evidence until re-read", () =>
    withDir(async (tmp) => {
      const root = join(tmp, "wt");
      writeFiles(root, {
        "target.ts": "export const value = 'oldSentinelValue';\n",
        "other.ts": "export const keep = 'keepOtherValue';\n",
      });
      const script = (i: number): Reply => {
        if (i === 0) return tool("read_file", { path: "target.ts", start_line: 1, end_line: 5 });
        if (i === 1) return tool("read_file", { path: "other.ts", start_line: 1, end_line: 5 });
        if (i === 2) return tool("search", { text: "SentinelValue" });
        if (i === 3) return tool("edit_file", { path: "target.ts", search: "oldSentinelValue", replace: "newSentinelValue" });
        if (i === 24) return tool("read_file", { path: "target.ts", start_line: 1, end_line: 5 });
        if (i >= 25 && i < 48) return tool("write_file", { path: `more${i}.txt`, content: `more ${i} `.repeat(600) });
        if (i >= 48) return done();
        return tool("write_file", { path: `pad${i}.txt`, content: `pad ${i} `.repeat(600) });
      };
      const llm = await FakeLlm.start({ chat: (_, i) => script(i) });
      const client = testClient(llm.baseUrl, tmp, { caps: { contextTokens: 10_000, toolCalls: "native" }, profile: { maxOutputTokens: 1000 } });
      const toolbox = new Toolbox({ root, stack: parseStack("s", { gates: {} }), settings: parseAgentSettings({ maxFilesPerTask: 80 }), writable: true });
      try {
        const session = new Session({ client, role: "implementer", system: "You work.", toolbox, label: "t" });
        await session.run("Inspect target and other files.", 60);
        const beforeReread = joined(llm.chats[24]);
        assert.ok(beforeReread.includes("Key evidence kept from dropped steps"), `missing section:\n${beforeReread.slice(0, 1200)}`);
        assert.ok(beforeReread.includes("keepOtherValue"), `untouched file evidence must remain:\n${beforeReread.slice(0, 1600)}`);
        assert.ok(beforeReread.includes("target.ts (changed since read; re-read if needed)"), "modified file must be marked stale");
        const evidenceBlock = beforeReread.slice(beforeReread.indexOf("Key evidence kept from dropped steps"));
        const firstEvidenceEnd = evidenceBlock.indexOf("</untrusted-data");
        assert.ok(!evidenceBlock.slice(0, firstEvidenceEnd).includes("oldSentinelValue"), "stale lines must not appear in compacted evidence");

        const afterReread = joined(llm.chats.at(-1));
        const afterBlock = afterReread.slice(afterReread.indexOf("Key evidence kept from dropped steps"));
        const afterEnd = afterBlock.indexOf("</untrusted-data");
        assert.ok(afterBlock.slice(0, afterEnd).includes("newSentinelValue"), "fresh re-read must be preserved after next compaction");
        assert.ok(!afterBlock.slice(0, afterEnd).includes("changed since read"), "fresh re-read must clear stale marker");
        assert.ok(!afterBlock.slice(0, afterEnd).includes("oldSentinelValue"), "old content must stay dropped");
      } finally {
        llm.stop();
      }
    }));

  test("repeated look-ups with differently ordered JSON keys point to the earlier live turn", () =>
    withSession({}, (i) => {
      if (i === 0) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 20 });
      if (i === 1) return tool("read_file", { end_line: 20, start_line: 1, path: "big.txt" });
      if (i === 2) return tool("read_file", { start_line: 1, path: "big.txt", end_line: 20 });
      return done();
    }, async ({ session, bodies }) => {
      const r = await session.run("Read big.txt.", 10);
      assert.equal(r.finished, "Done.");
      const toolAt = (turnIdx: number) => textOf(bodies()[turnIdx]?.messages.filter((m) => m.role === "tool").at(-1));
      assert.ok(toolAt(1).includes("line 1 of the big file"), "first read returns full contents");
      assert.match(toolAt(2), /same result as turn 1 for read_file big\.txt lines 1-20; still in the conversation above/);
      assert.ok(!toolAt(2).includes("line 1 of the big file"), "repeat while live must not resend full contents");
      assert.match(toolAt(3), /<\/untrusted-data id="[0-9a-f]+">\n\nYou have made this exact call 3 times/);
    }));

  test("repeated look-up returns full content again after the earlier result is compacted away", () =>
    withSession({ context: 14_000 }, (i) => {
      if (i === 0) return tool("read_file", { path: "big.txt", start_line: 1, end_line: 20 });
      if (i >= 1 && i <= 22) return tool("write_file", { path: `c${i}.txt`, content: `chunk ${i} `.repeat(300) });
      if (i === 23) return tool("read_file", { end_line: 20, start_line: 1, path: "big.txt" });
      return done();
    }, async ({ session, bodies }) => {
      const r = await session.run("Check big.txt.", 40);
      assert.equal(r.finished, "Done.");
      const lastTool = textOf(bodies().at(-1)?.messages.filter((m) => m.role === "tool").at(-1));
      assert.ok(lastTool.includes("line 1 of the big file"), "after compaction, re-reading must return full content");
      assert.ok(!lastTool.includes("same result as turn 1"));
    }));
});
