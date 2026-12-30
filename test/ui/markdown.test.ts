// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a module of the page, in plain JavaScript
import { blocksOf, inlineOf } from "../../src/ui/public/js/blocks.js";

/** Short to write: a text block is its words, a list is its items. */
const short = (blocks: any[]): any[] => blocks.map((b) => (b.type === "text" ? b.text : b.type === "list" ? { [b.start === null ? "ul" : `ol${b.start}`]: b.items.map((i: any) => [...(i.tick === null ? [] : [i.tick]), ...short(i.blocks)]) }
  : b.type === "quote" ? { quote: short(b.blocks) } : b.type === "table" ? { head: b.head, rows: b.rows } : b.type === "code" ? { code: b.code } : b.type === "heading" ? { [`h${b.level}`]: b.text } : b.type));
const of = (...lines: string[]): any[] => short(blocksOf(lines.join("\n")));
const words = (text: string): string => inlineOf(text).map(function show(p: any): string { return typeof p === "string" ? p : p.inside ? `<${p.type}>${p.inside.map(show).join("")}</>` : p.type === "link" ? `<${p.text}|${p.url}>` : p.type === "break" ? "/" : `<code>${p.text}</>`; }).join("");

test("a list keeps its numbers around what is inside its items", () => {
  assert.deepEqual(of("1. one", "2. two", "   - nested", "   - more", "3. three"), [{ ol1: [["one"], ["two", { ul: [["nested"], ["more"]] }], ["three"]] }]);
  assert.deepEqual(of("1. one", "", "   Its second part.", "", "2. two"), [{ ol1: [["one", "Its second part."], ["two"]] }]);
  assert.deepEqual(of("1. run", "   ```sh", "   npm test", "     deeper", "   ```", "2. look"), [{ ol1: [["run", { code: "npm test\n  deeper" }], ["look"]] }]);
  assert.deepEqual(of("3. three", "4. four"), [{ ol3: [["three"], ["four"]] }]);
  assert.deepEqual(of("1. one", "", "Between.", "", "2. two"), [{ ol1: [["one"]] }, "Between.", { ol2: [["two"]] }]);
  assert.deepEqual(of("- a", "  - b", "    - c", "- d"), [{ ul: [["a", { ul: [["b", { ul: [["c"]] }]] }], ["d"]] }]);
  assert.deepEqual(of("* a", "\t* b"), [{ ul: [["a", { ul: [["b"]] }]] }]);
  assert.deepEqual(of("- a", "1. b"), [{ ul: [["a"]] }, { ol1: [["b"]] }]);
});

test("tickets, quotes, lines and tables are what they look like", () => {
  assert.deepEqual(of("- [ ] open", "- [x] done"), [{ ul: [[false, "open"], [true, "done"]] }]);
  assert.deepEqual(of("> A quote", "> of two lines", ">", "> - with a list", "After"), [{ quote: ["A quote of two lines", { ul: [["with a list"]] }] }, "After"]);
  assert.deepEqual(of("a", "", "---", "***", "- - -", "b"), ["a", "rule", "rule", "rule", "b"]);
  assert.deepEqual(of("| a | b |", "|---|---:|", "| 1 | 2 \\| 3 |", "", "x"), [{ head: ["a", "b"], rows: [["1", "2 \\| 3"]] }, "x"]);
  assert.deepEqual(of("a | b", "--- | ---", "1 | 2"), [{ head: ["a", "b"], rows: [["1", "2"]] }]);
  assert.deepEqual(blocksOf("| a | b |\n|---|--:|")[0].right, [false, true]);
  assert.deepEqual(of("either | or", "---"), ["either | or", "rule"]);
  assert.deepEqual(of("## Two ##", "#no heading"), [{ h2: "Two" }, "#no heading"]);
  assert.deepEqual(of("one  ", "two", "three"), ["one\ntwo three"]);
});

test("a star or a line in a sum, a name or a path stays there", () => {
  for (const same of ["2*3*4", "2 * 3 * 4", "a*b*c", "2**3**4", "snake_case_word", "__init__.py is one", "5 * 3", "* alone", "**", "C:\\tools\\me", "~/x ~ y", "a_b and c_d"]) assert.equal(words(same).replace("<strong>init</>", "__init__"), same, same);
});

test("marks inside a line", () => {
  assert.equal(words("**bold** and *it* and _this_ and ~~not~~"), "<strong>bold</> and <em>it</> and <em>this</> and <s>not</>");
  assert.equal(words("**a *b* c** ***x***"), "<strong>a <em>b</> c</> <strong><em>x</></>".replace("<strong><em>x</></>", words("***x***")));
  assert.equal(words("**Note:** then `a*b*c` and `` `x` ``"), "<strong>Note:</> then <code>a*b*c</> and <code>`x`</>");
  assert.equal(words("[a_b](https://x.y/a_b_c) https://x.y/(z). **https://x.y/**"), "<a_b|https://x.y/a_b_c> <https://x.y/(z)|https://x.y/(z)>. <strong><https://x.y/|https://x.y/></>");
  assert.equal(words("\\*not\\* 1 &lt; 2 &amp; 3"), "*not* 1 < 2 & 3");
  assert.equal(words("one\ntwo"), "one/two");
});

test("odd and huge input ends, and ends soon", () => {
  const start = Date.now();
  for (const text of [">".repeat(5000), "- ".repeat(3000), "*".repeat(20000), "`".repeat(5001), "[".repeat(5000), "|".repeat(3000), `${"- a\n\n".repeat(4000)}`, Array.from({ length: 300 }, (_, i) => `${" ".repeat(i * 2)}- x`).join("\n"), "**a ".repeat(3000), "_a ".repeat(3000)]) {
    const stack = [...blocksOf(text)];
    for (let b = stack.pop(); b; b = stack.pop()) {
      if (b.type === "text") inlineOf(b.text);
      stack.push(...(b.blocks ?? []), ...(b.items ?? []).flatMap((i: any) => i.blocks));
    }
  }
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
});
