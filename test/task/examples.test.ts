// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import { ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { gateEnv } from "../../src/gates/env.ts";
import { Runner } from "../../src/gates/runner.ts";
import { type Example, type Tried, callable, exampleLines, mismatchLines, parseExamples, tryExamples } from "../../src/task/examples.ts";
import { parallelTest as test, withDir, writeFiles } from "../support/helpers.ts";

const ex = (file: string, name: string, args: unknown[], expected: unknown): Example => ({ file, name, args, expected });
const tryIn = (files: Record<string, string>, examples: Example[], request = ""): Promise<Tried> => withDir((tmp) => {
  const root = join(tmp, "a project");
  writeFiles(root, { "package.json": '{"type": "module"}\n', ...files });
  return tryExamples({ runner: new Runner(root, gateEnv(process.env)), root, examples, protectedPaths: [], request });
});

test("only files whose functions Node can call are used", () => {
  assert.deepEqual(callable(["src/a.js", "src/b.ts", "src/c.test.ts", "tests/d.js", "src/e.d.ts", "index.html", "src/f.tsx", "src/latest.js", "src/contest/g.mjs"]),
    ["src/a.js", "src/b.ts", "src/latest.js", "src/contest/g.mjs"]);
});

test("a model's examples are read as data, and one that is no plain call is left out", () => {
  const one = (over: object = {}): object => ({ file: "src/a.js", name: "add", args: "[2, 3]", how: "2 + 3", expected: "5", ...over });
  const read = (...examples: object[]): Example[] => parseExamples({ examples }, ["src/a.js"]);
  assert.deepEqual(read(one()), [ex("src/a.js", "add", [2, 3], 5)]);
  assert.deepEqual(read(one({ file: "./src/a.js", args: [2, 3], expected: 5 })), read(one()), "values that are not written as text");
  assert.deepEqual(read(one({ expected: "two words" }), one({ args: "[1]", expected: "undefined" })).map((e) => e.expected), ["two words", null]);
  assert.equal(read(one(), one(), one({ args: "[9, 9]" })).length, 2, "the same call once");
  for (const bad of [{ file: "src/other.js" }, { file: "../a.js" }, { name: "a; process.exit()" }, { name: "a.b" }, { args: "2, 3" }, { args: `["${"x".repeat(3000)}"]` }]) assert.deepEqual(read(one(bad)), [], JSON.stringify(bad).slice(0, 60));
  assert.equal(read(...Array.from({ length: 20 }, (_, i) => one({ args: `[${i}]` }))).length, 6);
  assert.throws(() => parseExamples({ examples: [{ file: "src/a.js", name: "add", args: "[]" }] }, ["src/a.js"]), ParseError);
  assert.equal(exampleLines(read(one())), "- add(2, 3) in src/a.js must give 5");
});

// The wrong code of a trial of eight small builds: each of these was called done.
test("the mistakes that real builds called done are seen", async () => {
  const cases: [string, string, Example[], string[]][] = [
    ["text instead of a number", "export function totalPrice(items, { discountPct = 0, shipping = 0 } = {}) {\n  const s = items.reduce((n, i) => n + i.price * i.qty, 0);\n  return (Math.max(0, s * (1 - discountPct / 100)) + shipping).toFixed(2);\n}\n",
      [ex("src/a.js", "totalPrice", [[{ price: 10, qty: 2 }], { discountPct: 10, shipping: 5 }], 23)], ['"23.00"']],
    ["a wrong sum", "export function toF(c) {\n  if (c < -273.15) return null;\n  return Math.round((c * 9) / 5 + 32 * 100) / 100;\n}\n",
      [ex("src/a.js", "toF", [100], 212), ex("src/a.js", "toF", [-300], null)], ["33.8"]],
    ["the value that was given, not the corrected one", "export function paginate(items, page = 1, size = 10) {\n  const totalPages = Math.ceil(items.length / size);\n  const p = Math.min(Math.max(page, 1), totalPages);\n  return { page, totalPages, items: items.slice((p - 1) * size, p * size) };\n}\n",
      [ex("src/a.js", "paginate", [["a", "b", "c"], 0, 2], { items: ["a", "b"], page: 1, totalPages: 2 })], ['{"items":["a","b"],"page":0,"totalPages":2}']],
    ["a line break changed", 'export const row = (v) => v.map((x) => { const s = String(x).replace(/\\n/g, "\\\\n"); return /[",\\n]/.test(s) ? `"${s}"` : s; }).join(",");\n',
      [ex("src/a.js", "row", [["line1\nline2", "x"]], '"line1\nline2",x')], ['"line1\\\\nline2,x"']],
  ];
  await Promise.all(cases.map(async ([name, code, examples, got]) => {
    const r = await tryIn({ "src/a.js": code }, examples);
    assert.deepEqual([r.skipped, r.mismatches.map((m) => m.got), r.matched], [null, got, examples.length - got.length], name);
  }));
});

test("right code matches, whatever the order of keys, and what it prints is no result", async () => {
  const code = 'export const pair = (a, b) => { console.log("harness-examples:[]"); return { b, a }; };\nexport const nothing = () => {};\nexport const later = async (n) => n + 1;\nexport const bad = () => NaN;\n';
  const r = await tryIn({ "src/a.ts": code.replace("(n)", "(n: number): Promise<number>") }, [ex("src/a.ts", "pair", [1, [2]], { a: 1, b: [2] }), ex("src/a.ts", "nothing", [], null), ex("src/a.ts", "later", [1], 2), ex("src/a.ts", "bad", [], null)]);
  assert.deepEqual([r.matched, r.mismatches.map((m) => m.got), r.skipped], [3, ['"NaN"'], null]);
});

test("an error and a missing function are told apart from code that cannot be tried here", async () => {
  const files = { "src/a.js": 'export const boom = () => { throw new TypeError("no"); };\n', "src/b.js": 'import x from "not-installed";\nexport const b = () => x;\n', "src/c.js": "export const c = () => { for (;;); };\n" };
  const [threw, named, guessed, broken, endless] = await Promise.all([
    tryIn(files, [ex("src/a.js", "boom", [], 1)]), tryIn(files, [ex("src/a.js", "gone", [1], 1)], "Add gone(n)."), tryIn(files, [ex("src/a.js", "gone", [1], 1)], "Something else."),
    tryIn(files, [ex("src/b.js", "b", [], 1)]), tryIn(files, [ex("src/c.js", "c", [], 1)])]);
  assert.equal(mismatchLines(threw.mismatches), "- boom() in src/a.js must give 1, but gives an error: TypeError: no");
  assert.match(mismatchLines(named.mismatches), /exports no function gone/);
  assert.deepEqual([guessed.mismatches, guessed.skipped], [[], "the functions are not there"]);
  assert.match(broken.skipped ?? "", /could not be loaded: Error.*not-installed/);
  assert.match(endless.skipped ?? "", /no result after 20 seconds/);
});

test("what an example holds stays data in the module that runs it", async () => {
  const r = await tryIn({ "src/a.js": "export const same = (x) => x;\n" }, [ex("src/a.js", "same", ['"); process.exit(3); ("'], '"); process.exit(3); ("'), ex("src/a.js", "same", ["</script>${1}`\u2028"], "</script>${1}`\u2028")]);
  assert.deepEqual([r.matched, r.skipped], [2, null]);
});
