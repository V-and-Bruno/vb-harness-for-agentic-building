// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { join } from "../../src/fsx.ts";
import { NamedFiles } from "../../src/ui/named-files.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";

const withFiles = (body: (files: NamedFiles, home: string) => void) => () => withDir((home) => {
  writeFiles(home, {
    "Downloads/spring-prices-2026.csv": "Item,Price\nBun,2\n", "Downloads/holiday.png": "x", "Downloads/setup.exe": "x", "Downloads/.env": "KEY=1", "Downloads/credentials.json": "{}",
    "Documents/plan.docx": "x", ".private/plan.txt": "x", "work/notes 2026.md": "hello",
  });
  body(new NamedFiles({ USERPROFILE: home, HOME: home }), home);
});
const names = (files: NamedFiles, text: string): string[] => files.find(text).map((f) => `${f.folder}/${f.name}`);

test("a file is found by the words that name it", withFiles((files, home) => {
  for (const text of ["find the ~/Downloads vb file called spring-prices and check it", "look at Spring_Prices-2026 in my downloads folder", 'open "~/Downloads/spring-prices-2026.csv"', "what is in spring-prices-2026.csv?"]) {
    assert.deepEqual(names(files, text), ["Downloads/spring-prices-2026.csv"], text);
  }
  assert.deepEqual(names(files, `read "${join(home, "work/notes 2026.md")}"`), ["work/notes 2026.md"]);
  assert.deepEqual(names(files, "is plan.docx any good?"), ["Documents/plan.docx"]);
}));

test("words that name no file find none", withFiles((files) => {
  for (const text of ["", "how do downloads work?", "make a well-known 2-column page", "see https://example.com/plan.docx", "clean up my desktop"]) assert.deepEqual(names(files, text), [], text);
}));

test("keys, hidden folders, programs and other computers are never offered", withFiles((files, home) => {
  for (const text of ["~/Downloads/.env", "~/Downloads/credentials.json", "the credentials.json in downloads", `${home}/.private/plan.txt`, "setup.exe in downloads", "\\\\server\\share\\plan.docx", "//server/share/plan.docx"]) assert.deepEqual(names(files, text), [], text);
}));

test("the page gets no path, and only a file that was found can be opened", withFiles((files, home) => {
  const [found] = files.find("spring-prices-2026.csv");
  assert.deepEqual([found?.size, JSON.stringify(found).includes(home)], [17, false]);
  const { name, bytes } = files.open(found?.id ?? "");
  assert.deepEqual([name, Buffer.from(bytes).toString()], ["spring-prices-2026.csv", "Item,Price\nBun,2\n"]);
  for (const id of ["", "nope", join(home, "Downloads/spring-prices-2026.csv")]) assert.throws(() => files.open(id), /not there any more/);
}));
