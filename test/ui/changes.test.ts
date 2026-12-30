// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, realpath, slash } from "../../src/fsx.ts";
import { Carrier, type Changes } from "../../src/ui/carrier.ts";
import { type Care, Draft } from "../../src/ui/changes.ts";
import { FileRequestFilter, fileRequestAsWritten } from "../../src/ui/folder-bench.ts";
import { OpenFolders } from "../../src/ui/folders.ts";
// @ts-expect-error plain JavaScript of the page
import { differs } from "../../src/ui/public/js/differs.js";
import { type FakeLlm, isChatStream, ok, withLlm } from "../support/fake-llm.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";
import { type Ui, eventsIn, rawConfig, streamed, withUi } from "../support/ui.ts";

const FILES = { "me/Shop/scan1.pdf": "%PDF one", "me/Shop/scan2.pdf": "%PDF two", "me/Shop/notes.txt": "We open at 8.\r\nWe close at 6.\r\n", "me/Shop/old copy.txt": "old\n", "me/Shop/list.json": '{"a": 1}\n', "me/Shop/setup.exe": "MZ", "me/Shop/Sub/scan1.pdf": "%PDF three",
  "me/Shop/.env": "KEY=hidden\n", "me/Shop/site/.git/HEAD": "ref", "me/Shop/site/index.html": "<p>", "me/Other/far.txt": "far\n", "own/config.json": "{}" };

interface Shop { tmp: string; at: string; own: string; place: { env: Record<string, string>; own: string }; carrier: Carrier; draft(care?: Care): Draft; list(d: Draft): Changes }
const withShop = (body: (s: Shop) => Promise<void>) => () => withDir(async (dir) => {
  const tmp = realpath(dir);
  writeFiles(tmp, FILES);
  const own = `${tmp}/own`;
  const place = { env: { USERPROFILE: `${tmp}/me`, HOME: `${tmp}/me` }, own };
  const at = `${tmp}/me/Shop`;
  const carrier = new Carrier(own, place);
  await body({ tmp, at, own, place, carrier, draft: (care = "balanced") => new Draft(new OpenFolders([at], place), care), list: (d) => carrier.create("c1", [at], "balanced", d.wishes) });
});
/** Every file below a folder with what is in it. */
const tree = (dir: string): Record<string, string> => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).map(slash).sort().map((f) => [f, fs.statSync(join(dir, f)).isDirectory() ? "(folder)" : fs.readFileSync(join(dir, f), "latin1")]));
const every = (all: Changes): number[] => all.steps.map((s) => s.n);

/** One of each kind, with a new folder and a change of capitals. */
async function full(d: Draft): Promise<void> {
  await d.move([{ from: "Shop/scan1.pdf", to: "Shop/Bills/2026/March.pdf" }, { from: "Shop/scan2.pdf", to: "Shop/SCAN2.pdf" }]);
  await d.change("Shop/notes.txt", "open at 8.\nWe", "open at 9.\nWe", "");
  d.make("Shop/Bills/Overview.csv", "Date,Amount\n2026-03-01,12.50", "2026-03-01 12.50");
  await d.bin(["Shop/old copy.txt"]);
}

test("what may not be done never gets on the list", withShop(async ({ tmp, at, draft }) => {
  const d = draft();
  const refused = async (what: () => unknown, why: RegExp): Promise<void> => { await assert.rejects(async () => { await what(); }, why); };
  for (const to of ["Shop/../Other/x.pdf", "../x.pdf", "Shop/.hidden.pdf", "Shop/con.pdf", "Shop/a:b.pdf", "Shop/a. /x.pdf", "Shop/bad\u202Efdp.pdf", "Shop/new/../../x.pdf", "Shop/x\n.pdf"]) await refused(() => d.move([{ from: "Shop/scan1.pdf", to }]), /cannot be used as a name|there is no|give the file/);
  await refused(() => d.move([{ from: "Shop/scan1.pdf", to: "Shop/scan1.bat" }]), /must keep its ending/);
  await refused(() => d.move([{ from: "Shop/scan1.pdf", to: "Shop/Scan2.PDF" }]), /already/);
  await refused(() => d.move([{ from: "Shop/scan1.pdf", to: "Shop/scan1.pdf" }]), /that name already/);
  await refused(() => d.move([{ from: "Shop/Sub", to: "Shop/Sub2" }]), /is a folder/);
  await refused(() => d.move([{ from: "Shop/.env", to: "Shop/env.txt" }]), /there is no/);
  await refused(() => d.bin(["Other/far.txt"]), /there is no/);
  await refused(() => d.bin(["Shop/site/index.html"]), /code project/);
  await refused(() => d.move([{ from: "Shop/scan1.pdf", to: "Shop/site/new/scan1.pdf" }]), /code project/);
  for (const name of ["run.bat", "a.ps1", "a.html", "a.js", "a.lnk", "a.docm", "a.svg", "a"]) await refused(() => d.make(`Shop/${name}`, "x", ""), /only plain text/);
  await refused(() => d.make("Shop/notes.txt", "x", ""), /already/);
  await refused(() => d.make("Shop/key.txt", "password: flour-and-water", ""), /password or key/);
  await refused(() => d.make("Shop/a.json", "{a}", ""), /valid JSON/);
  for (const cell of ["=cmd|'/c calc'!A0", '"=HYPERLINK(""http://x.example"")"', "+WEBSERVICE(1)"]) await refused(() => d.make("Shop/a.csv", `Name\n${cell}`, ""), /fetch or start/);
  await refused(() => d.change("Shop/notes.txt", "We", "They", ""), /more than once/);
  await refused(() => d.change("Shop/notes.txt", "we open", "x", ""), /not in the file/);
  await refused(() => d.change("Shop/setup.exe", "MZ", "x", ""), /only plain text/);
  await refused(() => d.change("Shop/list.json", "1}", "1", ""), /valid JSON/);
  await refused(() => d.change("Shop/notes.txt", "[hidden]", "x", ""), /leave those lines/);
  fs.symlinkSync(`${tmp}/me/Other`, `${at}/way-out`, "junction");
  await refused(() => d.move([{ from: "Shop/scan1.pdf", to: "Shop/way-out/scan1.pdf" }]), /may not be seen/);
  assert.deepEqual(d.wishes, []);

  // Two for one name, capitals or not; and the good ones of a list stay on it.
  assert.match(await d.move([{ from: "Shop/scan1.pdf", to: "Shop/Same.pdf" }, { from: "Shop/scan2.pdf", to: "Shop/same.pdf" }]), /Rename 1 file\.[^]*two files would be called/);
  await d.change("Shop/notes.txt", "8", "9", "");
  await refused(() => d.move([{ from: "Shop/notes.txt", to: "Shop/n.txt" }]), /to be changed/);
  assert.match(d.leave(["Shop/notes.txt"]), /Off the list/);
  await refused(() => d.leave(["Shop/nothing.txt"]), /none of these/);
}));

test("numbers in a new file that are in no source are named", withShop(async ({ draft }) => {
  const d = draft();
  d.make("Shop/sum.csv", "Total,4711\nMarch,1250\nApril,2026-04,300", "March 1250, 2026-04: 300");
  assert.deepEqual(d.wishes[0]!.step.unfound, ["4711"]);
}));

test("a list is carried out as agreed, and undone without a trace", withShop(async ({ at, carrier, draft, list }) => {
  const before = tree(at);
  const d = draft();
  await full(d);
  const all = list(d);
  assert.deepEqual(tree(at), before, "nothing happens before the yes");
  assert.match(carrier.tell(all.id), /Make 1 file, change 1, rename 1, move 1, put 1 in the bin\): the user has not decided/);
  assert.deepEqual(carrier.texts(all.id, all.steps.find((s) => s.kind === "change")!.n), { before: FILES["me/Shop/notes.txt"], after: "We open at 9.\r\nWe close at 6.\r\n" });

  const left = all.steps.find((s) => s.kind === "bin")!.n;
  const done = await carrier.carryOut(all.id, every(all).filter((n) => n !== left));
  assert.deepEqual(done.steps.map((s) => s.state).sort(), ["done", "done", "done", "done", "left"]);
  const now = tree(at);
  assert.equal(now["notes.txt"], "We open at 9.\r\nWe close at 6.\r\n");
  assert.equal(now["Bills/2026/March.pdf"], "%PDF one");
  assert.equal(now["Bills/Overview.csv"], "Date,Amount\n2026-03-01,12.50\n");
  assert.ok("SCAN2.pdf" in now && !("scan2.pdf" in now) && "old copy.txt" in now);
  await assert.rejects(carrier.carryOut(all.id, every(all)), /decided already/);
  assert.equal((await carrier.undo(all.id)).state, "undone");
  assert.deepEqual(tree(at), before);
}));

test("a file that changed meanwhile is left alone, both ways", withShop(async ({ at, carrier, draft, list }) => {
  const d = draft();
  await full(d);
  const all = list(d);
  fs.writeFileSync(`${at}/notes.txt`, "Mine now.");
  fs.rmSync(`${at}/old copy.txt`);
  fs.mkdirSync(`${at}/Bills`);
  fs.writeFileSync(`${at}/Bills/Overview.csv`, "mine");
  const done = await carrier.carryOut(all.id, every(all));
  const why = Object.fromEntries(done.steps.filter((s) => s.state === "failed").map((s) => [s.kind, s.why]));
  assert.match(why["change"]!, /changed since/);
  assert.match(why["bin"]!, /there is no/);
  assert.match(why["make"]!, /taken/);
  assert.equal(fs.readFileSync(`${at}/notes.txt`, "utf8"), "Mine now.");
  assert.equal(fs.readFileSync(`${at}/Bills/Overview.csv`, "utf8"), "mine");
  assert.match(carrier.tell(all.id), /2 done, 0 left out by the user, 3 not done/);

  fs.appendFileSync(`${at}/Bills/2026/March.pdf`, " and a note");
  fs.writeFileSync(`${at}/scan2.txt`, "x");
  const back = await carrier.undo(all.id);
  assert.equal(back.state, "done");
  assert.match(back.steps.find((s) => s.kind === "move" && s.state === "done")!.why!, /not put back: it was changed since/);
  assert.equal(fs.readFileSync(`${at}/Bills/2026/March.pdf`, "utf8"), "%PDF one and a note");
}));

test("a folder that became a link, or a code project, after the yes is not followed", withShop(async ({ tmp, at, carrier, draft, list }) => {
  const d = draft();
  await d.move([{ from: "Shop/scan1.pdf", to: "Shop/Sub/a.pdf" }]);
  const all = list(d);
  fs.rmSync(`${at}/Sub`, { recursive: true });
  fs.symlinkSync(`${tmp}/me/Other`, `${at}/Sub`, "junction");
  assert.equal((await carrier.carryOut(all.id, every(all))).steps[0]!.state, "failed");
  assert.deepEqual(fs.readdirSync(`${tmp}/me/Other`), ["far.txt"]);
  const e = draft();
  await e.bin(["Shop/scan1.pdf"]);
  const next = list(e);
  fs.mkdirSync(`${at}/.git`);
  assert.match((await carrier.carryOut(next.id, every(next))).steps[0]!.why!, /code project/);
}));

test("another disk and a full disk lose nothing", withShop(async ({ at, own, place, draft }) => {
  const before = tree(at);
  for (const fault of ["EXDEV", "ENOSPC"]) {
    const carrier = new Carrier(own, place, (act) => { if (act.startsWith(fault === "EXDEV" ? "move " : "copy ")) throw Object.assign(new Error(fault), { code: fault }); });
    const d = draft();
    await full(d);
    const all = carrier.create("c1", [at], "balanced", d.wishes);
    const done = await carrier.carryOut(all.id, every(all));
    if (fault === "ENOSPC") assert.match(done.steps.at(-1)!.why!, /disk is full/);
    else assert.deepEqual(done.steps.filter((s) => s.state !== "done").map((s) => s.to), fs.existsSync(at.toUpperCase()) ? ["Shop/SCAN2.pdf"] : [], "only capitals cannot be copied, where they do not count");
    if (done.steps.some((s) => s.state === "done")) await carrier.undo(all.id);
    assert.deepEqual(tree(at), before, fault);
  }
}));

test("two hundred files at a time, and no more", withShop(async ({ at, carrier, draft, list }) => {
  for (let i = 0; i < 210; i += 1) fs.writeFileSync(`${at}/p${i}.jpg`, `picture ${i}`);
  const pairs = Array.from({ length: 210 }, (_, i) => ({ from: `Shop/p${i}.jpg`, to: `Shop/Pictures/${String(i).padStart(3, "0")}.jpg` }));
  const d = draft();
  assert.match(await d.move(pairs), /Move 200 files\.[^]*the list is full with 200/);
  await assert.rejects(draft("careful").move(pairs.slice(0, 51)).then((t) => { if (/full with 50/.test(t)) throw new Error("full"); }), /full/);
  const all = list(d);
  assert.ok((await carrier.carryOut(all.id, every(all))).steps.every((s) => s.state === "done"));
  assert.equal(fs.readdirSync(`${at}/Pictures`).length, 200);
  assert.equal((await carrier.undo(all.id)).state, "undone");
  assert.equal(fs.existsSync(`${at}/Pictures`), false);
}));

test("requests for the list are taken out of the text whole", () => {
  const text = 'I sort.\n<files-move>\nShop/a b.pdf -> Shop/New/b.pdf\n- Shop/c.pdf → Shop/d.pdf\n</files-move>\n<files-make path="Shop/t.md">\n# A <b> table\n</files-make><files-change path="Shop/n.txt">\n<<<<\nold\nline\n====\nnew\n>>>>\n</files-change><files-bin>\nShop/x.txt\n</files-bin> End.';
  for (const size of [1, 13, 900]) {
    const filter = new FileRequestFilter();
    let shown = "";
    for (let i = 0; i < text.length; i += size) shown += filter.feed(text.slice(i, i + size));
    assert.equal((shown + filter.flush()).replace(/\s+/g, " "), "I sort. End.");
    assert.deepEqual(filter.found.map((f) => f.args), [{ moves: [{ from: "Shop/a b.pdf", to: "Shop/New/b.pdf" }, { from: "Shop/c.pdf", to: "Shop/d.pdf" }] }, { path: "Shop/t.md", text: "\n# A <b> table\n" }, { path: "Shop/n.txt", find: "old\nline", replace: "new" }, { paths: ["Shop/x.txt"] }]);
    const again = new FileRequestFilter();
    again.feed(filter.found.map(fileRequestAsWritten).join("\n"));
    assert.deepEqual(again.found, filter.found);
  }
});

test("a request without its last tag is never shown, and never half done", () => {
  const said = (text: string, size: number): [string, unknown[]] => {
    const filter = new FileRequestFilter();
    let shown = "";
    for (let i = 0; i < text.length; i += size) shown += filter.feed(text.slice(i, i + size));
    return [(shown + filter.flush()).trim(), filter.found.map((f) => [f.name, f.args])];
  };
  for (const size of [1, 11, 900]) {
    assert.deepEqual(said('<files-change path="Shop/n.txt">\n<<<<\n- a\n- b\n====\n- b\n>>>>\n\nIt is on the list.', size), ["It is on the list.", [["change_files", { path: "Shop/n.txt", find: "- a\n- b", replace: "- b" }]]]);
    for (const [cut, name] of [['<files-change path="Shop/n.txt">\n<<<<\n- a\n====\n- b', "change_files"], ['<files-make path="Shop/a.csv">Date,Amount\n1', "make_files"], ["<files-bin>\nShop/a.txt\nAll done.", "bin_files"], ["<files-read>Shop/a", "read_files"]] as const) assert.deepEqual(said(`First.\n${cut}`, size), ["First.", [[name, { unfinished: true }]]]);
  }
  assert.deepEqual(said("Is 3 < 4? See <files- and <b>.", 5), ["Is 3 < 4? See <files- and <b>.", []]);
});

test("the page shows the lines that differ", () => {
  assert.deepEqual(differs("a\nb\nc\nd\n", "a\nb\nX\nd\n").map((l: any) => l.sign + l.text), [" a", " b", "−c", "+X", " d"]);
  assert.deepEqual(differs("a\r\nb\r\nc\r\n", "a\r\nc\r\n").map((l: any) => l.sign + l.text), [" a", "−b", " c"]);
  assert.deepEqual(differs(null, "a\nb\n").map((l: any) => l.sign + l.text), ["+a", "+b"]);
});

test("in the app: a file's orders end on a list, and only the user's yes changes anything", () => withDir(async (dir) => {
  const tmp = realpath(dir);
  writeFiles(tmp, FILES);
  const at = `${tmp}/me/Shop`;
  const replies = ["<files-bin>\nShop/old copy.txt\n</files-bin>\n<files-move>\nShop/scan1.pdf -> Shop/March.pdf\n</files-move>", "It is on the list.", "Good."];
  let n = 0;
  await withLlm({ chat: (b) => (isChatStream(b) ? streamed([{ content: replies[Math.min(n++, 2)]! }]) : ok("OK")) }, (llm: FakeLlm) =>
    withUi(`${tmp}/app`, { env: { ...process.env as Record<string, string>, USERPROFILE: `${tmp}/me`, HOME: `${tmp}/me` }, config: rawConfig(llm.baseUrl) }, async ({ get, post, bare, app }: Ui) => {
      const before = tree(at);
      const chat = (await post("/api/chats")).json.id;
      const send = async (text: string): Promise<any> => eventsIn((await get(`/api/streams/${(await post(`/api/chats/${chat}/send`, { mode: "agent", text, folders: [at] })).json.stream}`)).body).at(-1)![1];
      const { changes } = await send("Tidy up");
      assert.match(changes, /^[0-9a-f]{16}$/);
      assert.equal((await get(`/api/chats/${chat}`)).json.messages.at(-1).changes, changes);
      const url = `/api/agent/changes/${changes}`;
      const steps = (await get(url)).json.steps.map((s: any) => s.n);
      assert.deepEqual(tree(at), before);
      assert.equal((await bare(`${url}/do`, { steps })).status, 403);
      assert.equal((await app.call({ method: "POST", path: `${url}/do`, query: {}, headers: {}, body: JSON.stringify({ steps }), remote: true })).status, 403);
      assert.equal((await post(`${url}/do`, { steps: [] })).status, 400);
      assert.deepEqual(tree(at), before);
      assert.equal((await post(`${url}/do`, { steps })).json.state, "done");
      assert.ok(fs.existsSync(`${at}/March.pdf`) && !fs.existsSync(`${at}/old copy.txt`));
      assert.match((await post(`/api/chats/${chat}/delete`)).json.error, /its bin/, "the binned file is only there");
      await send("Thanks");
      assert.match(JSON.stringify(llm.chats.filter(isChatStream).at(-1)!.messages), /Your list of changes \(Rename 1 file, put 1 in the bin\): 2 done/);
      assert.equal((await post(`${url}/undo`)).json.state, "undone");
      assert.deepEqual(tree(at), before);
      assert.equal((await post(`/api/chats/${chat}/delete`)).json.deleted, chat);
    }));
}));
