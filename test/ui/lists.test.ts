// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
import { renamedList } from "../../src/taskmaster.ts";
// @ts-expect-error a module of the page, in plain JavaScript
import { cutList, dropList, freeName, listNames, renameList, shortName, tickOff } from "../../src/ui/public/js/lists.js";
// @ts-expect-error the same
import { partsOf } from "../../src/ui/public/js/pad.js";
// @ts-expect-error the same
import { sentence } from "../../src/ui/public/js/dom.js";
import { withDir } from "../support/helpers.ts";
import { withUi } from "../support/ui.ts";

const PAGE = "- [ ] Buy flour\n\n# Website\n- [ ] Photos\n## Later\n- [ ] Map\n\n# Garden\n- [ ] Water the beds";

test("a list is edited by itself: nothing else on the page changes", () => {
  assert.deepEqual(listNames(PAGE), ["Website", "Garden"]);
  const { body, whole, isNew } = cutList(PAGE, "Website");
  assert.equal(isNew, false);
  assert.equal(body, "- [ ] Photos\n## Later\n- [ ] Map");
  assert.equal(whole(body), PAGE);
  assert.equal(whole("- [x] Photos"), "- [ ] Buy flour\n\n# Website\n- [x] Photos\n\n# Garden\n- [ ] Water the beds");
  assert.deepEqual(listNames(whole("")), ["Website", "Garden"]);
  assert.deepEqual(listNames(whole("- [ ] a\n# Third\n- [ ] b")), ["Website", "Third", "Garden"]);
  assert.equal(cutList(PAGE, "Garden").whole("- [ ] Rake"), PAGE.replace("Water the beds", "Rake"));
});

test("a new list comes last, and never takes another one's name", () => {
  assert.equal(cutList("", "Oven").whole("- [ ] Clean"), "# Oven\n- [ ] Clean");
  assert.equal(cutList("- [ ] Buy flour\n", "Oven").whole("- [ ] Clean"), "- [ ] Buy flour\n\n# Oven\n- [ ] Clean");
  assert.equal(freeName(PAGE, "  Garden "), "Garden 2");
  assert.equal(freeName(PAGE, ""), "New list");
  assert.equal(renameList(PAGE, "Garden", "Yard"), PAGE.replace("# Garden", "# Yard"));
});

test("a tab shows about 20 characters of a name", () => {
  assert.equal(shortName("Garden"), "Garden");
  assert.equal(shortName("x".repeat(20)), "x".repeat(20));
  assert.equal(shortName("In five short lines: the two colours"), "In five short lines:…");
});

test("a deleted list takes nothing else with it", () => {
  assert.equal(dropList(PAGE, "Website"), "- [ ] Buy flour\n\n# Garden\n- [ ] Water the beds");
  assert.equal(dropList(PAGE, "Garden"), "- [ ] Buy flour\n\n# Website\n- [ ] Photos\n## Later\n- [ ] Map");
  assert.equal(dropList("# Only\n- [ ] One", "Only"), "");
  assert.equal(dropList("# First\n- [ ] One\n\n# Second\n", "First"), "# Second\n");
  assert.equal(dropList(PAGE, "None"), PAGE);
});

test("a ticket is ticked off where it is now, not where it was", () => {
  const lines = ["# A", "- [ ] one", "- [ ] two", "- [ ] three", "", "- [ ] one"];
  const first = tickOff(lines, "- [ ] one", 1);
  assert.deepEqual(first, ["# A", "- [ ] two", "- [ ] three", "- [x] one", "", "- [ ] one"]);
  assert.deepEqual(tickOff(first, "- [ ] two", 2), ["# A", "- [ ] three", "- [x] one", "- [x] two", "", "- [ ] one"], "a quick second tick, after the first moved the lines");
  assert.deepEqual(tickOff(lines, "- [ ] one", 5).at(-1), "- [x] one", "the nearer of two that are the same");
  assert.equal(tickOff(lines, "- [ ] gone", 1), lines);
});

test("an empty bullet, number, ticket or heading is one, and other text is not", () => {
  const kind = (text: string): string => partsOf(text).kind;
  assert.deepEqual(["-", "- ", "*", "1.", "- [ ]", "#", "##", "  -"].map(kind), ["bullet", "bullet", "bullet", "number", "check", "h1", "h2", "bullet"]);
  assert.deepEqual(["2026.", "-5 degrees", "#tag", "1.5 kg", "--", "**bold**", ""].map(kind), ["p", "p", "p", "p", "p", "p", "p"]);
  assert.deepEqual([partsOf("1. a").rest, partsOf("12) b").rest, partsOf("- [x] c").box], ["a", "b", "x"]);
});

test("an error alone on the page is a sentence, and code in it stays as it is", () => {
  assert.equal(sentence("give it a name"), "Give it a name.");
  assert.equal(sentence("the title: 1 to 80 characters"), "The title: 1 to 80 characters.");
  for (const same of ["Done.", "config.json is not valid JSON.", "Is it running?", "npm: not found!"]) assert.equal(sentence(same), same);
  assert.equal(sentence("one\ntwo"), "one\ntwo");
});

test("a renamed list is told apart from one that was added, removed or moved", () => {
  assert.deepEqual(renamedList(PAGE, PAGE.replace("# Garden", "# Yard")), { from: "Garden", to: "Yard" });
  assert.equal(renamedList(PAGE, `${PAGE}\n# Third`), null);
  assert.equal(renamedList(PAGE, "# Garden\n# Website"), null);
  assert.equal(renamedList(PAGE, PAGE.replace("Photos", "Pictures")), null);
});

test("a chat keeps its own list when the list is renamed, and stays where it is in the sidebar", () => withDir((tmp) => withUi(tmp, {}, async ({ get, post }) => {
  const chat = (await post("/api/chats", {})).json;
  assert.equal((await post(`/api/chats/${chat.id}/tasks`, { list: "Garden" })).status, 200);
  assert.equal((await post(`/api/chats/${chat.id}/tasks`, { list: " " })).status, 400);
  const { version } = (await get("/api/taskmaster")).json;
  const saved = (await post("/api/taskmaster", { text: PAGE, version })).json;
  await post("/api/taskmaster", { text: PAGE.replace("# Garden", "# Yard"), version: saved.version });
  const now = (await get(`/api/chats/${chat.id}`)).json;
  assert.equal(now.tasks, "Yard");
  assert.equal(now.updated, chat.updated);
})));
