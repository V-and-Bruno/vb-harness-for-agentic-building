// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { ConfigError, ParseError } from "../src/errors.ts";
import { join } from "../src/fsx.ts";
import { Notepad, NotepadDesk } from "../src/taskmaster.ts";
import { cli } from "./support/cli.ts";
import { parallelTest as test, withDir, writeFiles } from "./support/helpers.ts";
import { withUi } from "./support/ui.ts";

const PAGE = "# Bakery\n- [ ] Photos\n\n## Later\n- [ ] Shop\n- [x] Name\n";
const withPage = (body: (pad: Notepad, desk: NotepadDesk, home: string) => void) => () => withDir(async (home) => {
  const pad = new Notepad(home);
  pad.save(PAGE, pad.version());
  body(pad, new NotepadDesk(home), home);
});
const approve = (pad: Notepad, id: string): void => pad.answer(id, true, pad.waiting().find((w) => w.id === id)!.seen);

test("the page is kept as written, and two windows never overwrite each other", withPage((pad) => {
  const seen = pad.version();
  pad.save("one\r\ntwo", seen);
  assert.equal(pad.text(), "one\ntwo");
  assert.throws(() => pad.save("older window", seen), ConfigError);
  assert.throws(() => pad.save(3, pad.version()), ParseError);
  assert.throws(() => pad.save("x".repeat(400_001), pad.version()), /full/);
  assert.equal(pad.text(), "one\ntwo");
}));

test("a request changes nothing until the user approves it, and shows whole lines", withPage((pad, desk) => {
  const add = desk.ask({ action: "add", text: "Prices", under: "bakery", from: "A", why: "Needed" });
  const change = desk.ask({ action: "change", old: "[ ] Shop", text: "[x] Shop" });
  const remove = desk.ask({ action: "remove", old: "- [x] Name" });
  const last = desk.ask({ action: "add", text: "## New\n- [ ] More" });
  assert.equal(pad.text(), PAGE);
  assert.deepEqual(pad.waiting().map((w) => w.effect), [{ before: "", after: "- [ ] Prices" }, { before: "- [ ] Shop", after: "- [x] Shop" }, { before: "- [x] Name", after: "" }, { before: "", after: "## New\n- [ ] More" }]);
  approve(pad, add);
  assert.equal(pad.text(), "# Bakery\n- [ ] Photos\n\n## Later\n- [ ] Shop\n- [x] Name\n- [ ] Prices\n", "the whole section, with the smaller headings in it");
  approve(pad, change);
  approve(pad, remove);
  pad.answer(last, false, "");
  assert.equal(pad.text(), "# Bakery\n- [ ] Photos\n\n## Later\n- [x] Shop\n- [ ] Prices\n");
  assert.deepEqual([add, change, remove, last, "0".repeat(12)].map((id) => desk.outcome(id)), ["approved", "approved", "approved", "declined", "unknown"]);
  assert.throws(() => pad.answer(add, true, ""), ConfigError);
}));

test("an approval covers only what was on the screen", withPage((pad, desk, home) => {
  const id = desk.ask({ action: "change", old: "Photos", text: "Better photos" });
  const { seen } = pad.waiting()[0]!;
  const file = join(home, `taskmaster/requests/${id}.json`);
  const honest = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, honest.replace("Better photos", "Something else")); // swapped after the user looked
  assert.throws(() => pad.answer(id, true, seen), /look again/);
  fs.writeFileSync(file, honest);
  pad.save(PAGE.replace("Photos", "Photos of bread"), pad.version()); // or the line is not what it was
  assert.throws(() => pad.answer(id, true, seen), /look again/);
  pad.save("nothing of it", pad.version());
  assert.equal(pad.waiting()[0]!.effect, null);
  assert.throws(() => pad.answer(id, true, pad.waiting()[0]!.seen), /look again/);
  assert.equal(pad.text(), "nothing of it");
  pad.save(`${PAGE}Written elsewhere on the page`, pad.version());
  pad.answer(id, true, seen); // the line it is about is as the user saw it
  assert.match(pad.text(), /- \[ \] Better photos\n[^]*elsewhere/);
}));

test("requests that do not fit or are broken are refused, and a broken file hides no other", withPage((_, desk, home) => {
  const bad = [{}, { action: "approve" }, { action: "add" }, { action: "add", text: "x", under: "Nowhere" }, { action: "change", old: "[ ]", text: "x" }, { action: "change", old: "gone", text: "x" }, { action: "remove" }, { action: "add", text: 3 }, { action: "add", text: "x", why: "y".repeat(501) }];
  for (const b of bad) assert.throws(() => desk.ask(b), ParseError, JSON.stringify(b).slice(0, 50));
  desk.ask({ action: "add", text: "Good\u202e\u200b one" });
  writeFiles(join(home, "taskmaster/requests"), { "aaaaaaaaaaaa.json": "{", "bbbbbbbbbbbb.json": "{\"action\":\"approve\"}", "x.txt": "?" });
  assert.deepEqual(desk.waiting().map((w) => w.text), ["- [ ] Good one"], "invisible characters are gone");
  for (let i = 1; i < 50; i += 1) desk.ask({ action: "add", text: `n${i}` });
  assert.throws(() => desk.ask({ action: "add", text: "one too many" }), /already wait/);
}));

test("harness taskmaster reads and asks, and has no way to approve", () => withDir(async (home) => {
  const run = (...args: string[]) => cli(["taskmaster", ...args, "--config", join(home, "config.json")]);
  assert.deepEqual(await run(), [0, "(the page is empty)\n", ""]);
  const [code, out] = await run("add", "Write the guide", "--from", "Docs session");
  assert.equal(code, 0);
  assert.match(out, /waits for the user's approval .* Nothing has changed yet/);
  const id = /Request (\w+)/.exec(out)![1]!;
  assert.deepEqual(await run("check", id), [0, "waiting\n", ""]);
  const pad = new Notepad(home);
  assert.deepEqual([pad.text(), pad.waiting()[0]?.from], ["", "Docs session"]);
  approve(pad, id);
  assert.deepEqual([await run("check", id), await run("read")], [[0, "approved\n", ""], [0, "- [ ] Write the guide\n", ""]]);
  assert.equal((await run("change", "- [ ] Write the guide", "- [x] Write the guide"))[0], 0);
  const listed = JSON.parse((await run("read", "--json"))[1]);
  assert.deepEqual([listed.text, listed.waiting[0].text], ["- [ ] Write the guide", "- [x] Write the guide"]);
  for (const wrong of [["approve", id], ["decline", id], ["change", "x"], ["change", "nowhere", "x"], ["remove", "nowhere"], ["add"], ["add", "two", "texts"], ["read", "x"]]) assert.equal((await run(...wrong))[0], 2, wrong.join(" "));
  assert.equal(pad.text(), "- [ ] Write the guide");
}));

test("the page saves and approves with its token; without it, nothing changes", () => withDir((tmp) => withUi(tmp, {}, async ({ get, post, bare, home }) => {
  const { version, command } = (await get("/api/taskmaster")).json;
  assert.match(command, /^node ".*src\/cli\/main\.ts" taskmaster --config ".*config\.json"$/);
  assert.equal((await post("/api/taskmaster", { text: "- [ ] Mine", version })).status, 200);
  assert.equal((await post("/api/taskmaster", { text: "older window", version })).status, 400);
  const id = new NotepadDesk(home).ask({ action: "add", text: "Theirs" });
  const { waiting: [ask] } = (await get("/api/taskmaster")).json;
  const path = `/api/taskmaster/${id}/approve`;
  assert.equal((await bare(path, { seen: ask.seen })).status, 403);
  assert.equal((await post(path, { seen: "x" })).status, 400);
  assert.equal((await get("/api/taskmaster")).json.text, "- [ ] Mine");
  assert.equal((await post(path, { seen: ask.seen })).status, 200);
  assert.equal((await get("/api/taskmaster")).json.text, "- [ ] Mine\n- [ ] Theirs");
})));
