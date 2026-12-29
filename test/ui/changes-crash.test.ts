// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as exec from "../../src/exec.ts";
import { join, realpath, slash } from "../../src/fsx.ts";
import { Carrier, type Changes } from "../../src/ui/carrier.ts";
import { Draft } from "../../src/ui/changes.ts";
import { OpenFolders } from "../../src/ui/folders.ts";
import { NODE, childEnv, parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";

const FILES = { "me/Shop/scan1.pdf": "%PDF one", "me/Shop/scan2.pdf": "%PDF two", "me/Shop/notes.txt": "We open at 8.\r\nWe close at 6.\r\n", "me/Shop/old copy.txt": "old\n", "me/Shop/list.json": '{"a": 1}\n', "me/Shop/setup.exe": "MZ", "me/Shop/Sub/scan1.pdf": "%PDF three",
  "me/Shop/.env": "KEY=hidden\n", "me/Shop/site/.git/HEAD": "ref", "me/Shop/site/index.html": "<p>", "me/Other/far.txt": "far\n", "own/config.json": "{}" };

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

test("after a crash at any moment, finishing and undoing both lose nothing", withDir.bind(null, async (dir: string) => {
  const tmp = realpath(dir);
  const crash = async (what: "do" | "undo", disk: string, at: number, then: "finish" | "undo"): Promise<boolean> => {
    const base = `${tmp}/${what}-${disk}-${at}-${then}`;
    writeFiles(base, FILES);
    const [me, own, shop] = [`${base}/me`, `${base}/own`, `${base}/me/Shop`];
    const place = { env: { USERPROFILE: me, HOME: me }, own };
    const before = tree(shop);
    const first = new Carrier(own, place);
    const d = new Draft(new OpenFolders([shop], place), "balanced");
    await full(d);
    if (disk === "other") d.leave(["Shop/scan2.pdf"]);
    const { id } = first.create("c1", [shop], "balanced", d.wishes);
    if (what === "undo") await first.carryOut(id, every(first.get(id)));
    const r = await exec.run([NODE, fileURLToPath(new URL("../support/crash.ts", import.meta.url)), own, me, id, what, String(at), disk], { cwd: base, env: childEnv(), timeoutSec: 60 });
    if (r.exitCode === 0) return false;
    assert.equal(r.exitCode, 9, r.stderr);
    const where = `${what} on ${disk} disk, before act ${at}, then ${then}`;
    const kept = [...Object.values(tree(shop)), ...Object.values(tree(own))];
    for (const text of Object.values(before)) assert.ok(kept.includes(text), `${where}: ${text}`);
    const second = new Carrier(own, place);
    const end = then === "finish" ? await second.carryOut(id, []) : await second.undo(id);
    assert.ok(!Object.keys(tree(shop)).some((f) => f.includes(".half")), where);
    if (then === "undo") assert.deepEqual([end.state, tree(shop)], ["undone", before], where);
    else {
      assert.ok(end.steps.every((s) => s.state === "done" || (what === "undo" && s.state === "undone")), `${where}: ${JSON.stringify(end.steps.map((s) => [s.kind, s.state, s.why]))}`);
      if (what === "do") assert.deepEqual(Object.keys(tree(shop)).filter((f) => /Bills|old|notes/.test(f)), ["Bills", "Bills/2026", "Bills/2026/March.pdf", "Bills/Overview.csv", "notes.txt"], where);
      await second.undo(id).catch((e: Error) => assert.match(e.message, /decided already/));
      assert.deepEqual(tree(shop), before, `${where}, then undone`);
    }
    return true;
  };
  const ways = (["do", "undo"] as const).flatMap((what) => ["same", "other"].flatMap((disk) => (["finish", "undo"] as const).map((then) => ({ what, disk, then }))));
  const counts = await Promise.all(ways.map(async ({ what, disk, then }) => {
    let n = 0;
    while (await crash(what, disk, n, then)) n += 1;
    return n;
  }));
  assert.ok(counts.every((n) => n >= 5), String(counts));
}));
