// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { dirname, join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { EDIT_SET_SCHEMA, type ApplyOptions, type ApplyResult, applyEdits, parseEditSet } from "../../src/task/edits.ts";
import { withDir, writeFiles } from "../support/helpers.ts";

const CARD = "export function card() {\n  return 1;\n}\n";
interface E { root: string; read(p: string): string; has(p: string): boolean; apply(edits: Json[], over?: Partial<ApplyOptions>): ApplyResult }
const withEdits = (body: (e: E) => void) => withDir((tmp) => {
  const root = join(tmp, "wt");
  writeFiles(root, { "src/card.ts": CARD, "src/twice.ts": "const x = 1;\nconst x = 1;\n", "src/crlf.ts": "line one\r\nline two\r\n", "src/big.ts": "x".repeat(5000) });
  body({ root, read: (p) => fs.readFileSync(join(root, p), "utf8"), has: (p) => fs.existsSync(join(root, p)),
    apply: (edits, over) => applyEdits({ root, edits: parseEditSet({ edits, notes: "untrusted" }).edits, modify: ["src/card.ts", "src/twice.ts", "src/crlf.ts", "src/big.ts"], create: ["src/new.ts"],
      protectedPaths: [".env*", "**/*.lock"], rewriteMaxBytes: 4096, ...over }) });
});
const replace = (path: string, search: string, text: string): Json => ({ op: "replace", path, search, replace: text });
const create = (path: string, content: string): Json => ({ op: "create", path, content });
const remove = (path: string): Json => ({ op: "delete", path });
const reasons = (r: ApplyResult): string[] => r.rejections.map((x) => x.reason);

test("a replace needs exactly one match", () => withEdits(({ apply, read }) => {
  assert.deepEqual(apply([replace("src/card.ts", "  return 1;", "  return 2;")]).written, ["src/card.ts"]);
  assert.equal(read("src/card.ts"), CARD.replace("1", "2"));
  const [none] = apply([replace("src/card.ts", "  return one;", "x")]).rejections;
  assert.equal(none?.reason, "edit.search_not_found");
  assert.ok(none?.message.includes("matched 0 times in src/card.ts") && none.message.includes("2:   return 2;"), none?.message);
  const [two] = apply([replace("src/twice.ts", "const x = 1;", "y")]).rejections;
  assert.equal(two?.reason, "edit.search_ambiguous");
  assert.ok(two?.message.includes("matched 2 times"));
  assert.deepEqual(reasons(apply([replace("src/card.ts", "return  2;", "x")])), ["edit.search_not_found"], "spaces are not normalized");
}));

test("line endings are kept, and edits to one file apply in order", () => withEdits(({ apply, read }) => {
  assert.deepEqual(reasons(apply([replace("src/crlf.ts", "line one\nline two", "line 1\nline 2")])), []);
  assert.equal(read("src/crlf.ts"), "line 1\r\nline 2\r\n");
  apply([replace("src/card.ts", "return 1;", "return 2;"), replace("src/card.ts", "return 2;", "return 3;")]);
  assert.ok(read("src/card.ts").includes("return 3;"));
}));

test("creating: new files, small rewrites and the task's own files", () => withEdits(({ root, apply, read }) => {
  const made = apply([create("src/new.ts", "export const n = 1;\n")]);
  assert.deepEqual([made.written, made.created, read("src/new.ts")], [["src/new.ts"], ["src/new.ts"], "export const n = 1;\n"]);
  assert.deepEqual(reasons(apply([create("src/card.ts", "rewritten\n")])), [], "a small file the task changes may be rewritten whole");
  assert.deepEqual(reasons(apply([create("src/big.ts", "y")])), ["edit.create_exists"]);
  writeFiles(root, { "src/other.ts": "x" });
  assert.deepEqual(reasons(apply([create("src/other.ts", "y")], { create: ["src/other.ts"] })), ["edit.create_exists"]);
  assert.deepEqual(reasons(apply([create("src/other.ts", "again\n")], { create: ["src/other.ts"], own: ["src/other.ts"] })), []);
  assert.equal(read("src/other.ts"), "again\n");
  fs.rmSync(join(root, "src/new.ts"));
  const twice = apply([create("src/new.ts", "a"), create("src/new.ts", "b")]).rejections[0];
  assert.equal(twice?.reason, "edit.create_exists");
  assert.ok(twice?.message.includes("duplicate create in this reply"));
}));

test("deleting: only files the task lists, never protected or outside ones", () => withEdits(({ root, apply, has }) => {
  const only = { modify: [], create: [], remove: ["src/twice.ts"] };
  const changed = apply([replace("src/twice.ts", "const x = 1;\nconst x = 1;", "const x = 1;")], only).rejections[0];
  assert.equal(changed?.reason, "edit.undeclared_path");
  assert.match(changed?.message ?? "", /listed for deletion only/);
  assert.deepEqual(reasons(apply([remove("src/card.ts")], only)), ["edit.undeclared_path"]);
  assert.deepEqual(apply([remove("src/twice.ts")], only).written, ["src/twice.ts"]);
  assert.deepEqual([has("src/twice.ts"), has("src/card.ts")], [false, true]);
  assert.deepEqual(reasons(apply([remove("src/new.ts")])), ["edit.search_not_found"]);
  writeFiles(root, { ".env": "SECRET=1", "../outside.txt": "keep" });
  assert.deepEqual(reasons(apply([remove(".env"), remove("../outside.txt")], { ...only, remove: [".env", "../outside.txt"] })), ["edit.protected_path", "edit.outside_worktree"]);
  assert.ok(has(".env") && has("../outside.txt"));
}));

test("undeclared, protected and outside paths are refused, and one refusal writes nothing", () => withEdits(({ root, apply, read, has }) => {
  assert.deepEqual(reasons(apply([create("src/sneaky.ts", "x"), create(".env", "x"), create("../escape.ts", "x")], { create: ["src/new.ts", ".env"] })),
    ["edit.undeclared_path", "edit.protected_path", "edit.outside_worktree"]);
  assert.ok(!has("src/sneaky.ts") && !fs.existsSync(join(dirname(root), "escape.ts")));
  const r = apply([replace("src/card.ts", "return 1;", "return 2;"), replace("src/twice.ts", "nope", "x")]);
  assert.deepEqual([r.rejections.length, r.written, read("src/card.ts")], [1, [], CARD]);
  assert.deepEqual([...r.staged.keys()], ["src/twice.ts"], "the refused file is shown again for the retry");
}));

test("a failed write restores what was written", () => withEdits(({ root, apply, read }) => {
  writeFiles(root, { "src/lone.ts": "a\n" });
  const below = apply([replace("src/lone.ts", "a", "b"), create("src/lone.ts/child.ts", "x")], { modify: ["src/lone.ts"], create: ["src/lone.ts/child.ts"] });
  assert.match(below.rejections[0]?.message ?? "", /below a file/);
  assert.equal(read("src/lone.ts"), "a\n");
  // Each of these is fine alone; the second new file cannot be written once the first is there.
  assert.throws(() => apply([replace("src/lone.ts", "a", "b"), create("src/new.ts", "x"), create("src/new.ts/child.ts", "x")], { modify: ["src/lone.ts"], create: ["src/new.ts", "src/new.ts/child.ts"] }));
  assert.equal(read("src/lone.ts"), "a\n");
  assert.ok(!fs.existsSync(join(root, "src/new.ts")));
}));

test("a file that is not UTF-8 is refused, and the closest lines help", () => withEdits(({ root, apply }) => {
  fs.writeFileSync(join(root, "src/bad.ts"), Buffer.from([0xff, 0xfe, 0x69, 0x6e]));
  assert.deepEqual(reasons(apply([replace("src/bad.ts", "in", "ok")], { modify: ["src/bad.ts"] })), ["edit.invalid_encoding"]);
  writeFiles(root, { "src/long.ts": "const a = 1;\nexport function computeUniqueTotalValue(x) {\n  return x;\n}\n" });
  const [miss] = apply([replace("src/long.ts", "{\nexport function computeUniqueTotalValu(x) {\n}", "ok")], { modify: ["src/long.ts"] }).rejections;
  assert.ok(miss?.message.includes("2: export function computeUniqueTotalValue(x) {"), miss?.message);
}));

test("a bad reply names the field", () => {
  const message = (raw: unknown): string => {
    try {
      parseEditSet(raw);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.match(message({ edits: [{ op: "replace", path: "a", replace: "b" }] }), /^edits\[0\]\.search: expected non-empty string/);
  assert.match(message({ edits: [{ op: "move" }] }), /^edits\[0\]\.op: expected one of create, replace, delete/);
  assert.match(message({ edits: [{ op: "create", path: "a", content: "", search: "x" }] }), /^edits\[0\]\.search: unknown key/);
  assert.equal(message({ edits: [] }), "edits: the reply contains no edits");
  assert.match(message({ notes: "hi" }), /^edits: expected array/);
  assert.equal(parseEditSet({ edits: [], tests: [create("tests/x.test.ts", "t")] }).tests.length, 1);
});

test("a new file whose text came under \"replace\", or with a replacement's keys to spare, is still that file", () => {
  const one = (edit: object): unknown => parseEditSet({ edits: [{ op: "create", path: "a.html", ...edit }] }).edits[0];
  const file = { op: "create", path: "a.html", content: "<p>" };
  for (const edit of [{ replace: "<p>" }, { search: "", replace: "<p>" }, { content: "<p>", replace: "<p>" }, { content: "<p>", search: "", replace: "" }, { content: "<p>", search: null }]) assert.deepEqual(one(edit), file);
  assert.throws(() => one({ content: "<p>", replace: "<b>" }), /edits\[0\]\.replace: unknown key/);
  assert.throws(() => one({ content: "<p>", search: "x" }), /edits\[0\]\.search: unknown key/);
  assert.throws(() => one({ search: "x", replace: "<p>" }), /unknown keys/);
  assert.throws(() => one({ replace: "" }), /edits\[0\]\.content: expected string/);
});

test("the schema offers each operation only its own keys", () => {
  const { items } = (EDIT_SET_SCHEMA["properties"] as { edits: { items: { anyOf: { required: string[]; additionalProperties: boolean; properties: object }[] } } }).edits;
  assert.deepEqual(items.anyOf.map((s) => s.required), [["op", "path", "content"], ["op", "path", "search", "replace"], ["op", "path"]]);
  for (const s of items.anyOf) assert.deepEqual([Object.keys(s.properties), s.additionalProperties], [s.required, false]);
});

test("missed replace gives exact hints for read_file line-number prefixes and whitespace mismatches", () => withEdits(({ apply }) => {
  const [prefixed] = apply([replace("src/card.ts", "    2|  return 1;", "  return 2;")]).rejections;
  assert.equal(prefixed?.reason, "edit.search_not_found");
  assert.match(prefixed?.message ?? "", /Hint: remove the leading line numbers and separator copied from read_file\./);
  const [ws] = apply([replace("src/card.ts", "    return 1;", "  return 2;")]).rejections;
  assert.equal(ws?.reason, "edit.search_not_found");
  assert.match(ws?.message ?? "", /Whitespace differs at lines 2-2\. Exact text:\n  return 1;/);
}));

test("multi-line replace adjusts a unique uniform leading-space shift while preserving relative indent", () => withEdits(({ root, apply, read }) => {
  const res = apply([replace("src/card.ts", "  export function card() {\n    return 1;\n  }", "  export function card() {\n    return 42;\n  }")]);
  assert.deepEqual(res.rejections, []);
  assert.equal(read("src/card.ts"), "export function card() {\n  return 42;\n}\n");
  // Ambiguous (two different shifted matches, no exact match) must stay rejected
  writeFiles(root, { "src/dup.ts": "  function f() {\n    return 1;\n  }\n    function f() {\n      return 1;\n    }\n" });
  const [amb] = apply([replace("src/dup.ts", "function f() {\n  return 1;\n}", "function f() {\n  return 2;\n}")], { modify: ["src/dup.ts"] }).rejections;
  assert.equal(amb?.reason, "edit.search_not_found");
  // Replacement with leading tab must not be mixed with space shift
  const [tab] = apply([replace("src/card.ts", "  export function card() {\n    return 42;\n  }", "  export function card() {\n\treturn 99;\n  }")]).rejections;
  assert.equal(tab?.reason, "edit.search_not_found");
}));
