// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain JavaScript of the page
import { ACTIONS, actionOf } from "../../src/ui/public/js/mascot.js";

const page = (name: string): string => fs.readFileSync(fileURLToPath(new URL(`../../src/ui/public/${name}`, import.meta.url)), "utf8");

test("each step of a build and each tool has its own thing to do", () => {
  const cases: [string | null, string, string][] = [
    [null, "", "think"], ["plan", "", "plan"], ["task.gather", "", "read"], ["task.implement", "", "write"], ["task.gates", "", "test"], ["task.fix", "", "fix"], ["review.verify", "", "review"],
    ["task.implement", "read_file: src/a.ts", "read"], ["task.implement", "search: price", "search"], ["task.implement", "run_gate: test", "test"], ["task.fix", "edit_file: src/a.ts", "fix"],
    ["task.implement", "ask_user", "ask"], ["something.new", "unknown_tool", "think"],
  ];
  for (const [stage, tool, action] of cases) assert.equal(actionOf(stage, tool), action, `${stage} ${tool}`);
  assert.equal(ACTIONS.length, 10);
  for (const [, , action] of cases) assert.ok(ACTIONS.includes(action));
});

test("the drawings keep to the page's policy, and every movement they name exists", () => {
  const js = page("js/mascot.js");
  assert.doesNotMatch(js, /\bstyle="/, "the page allows no style attributes");
  const css = page("app.css");
  for (const name of new Set([...css.matchAll(/\bm-[a-z]+(?= [\d.]+s)/g)].map((m) => m[0]))) assert.ok(css.includes(`@keyframes ${name} `), name);
  assert.match(css, /prefers-reduced-motion: reduce\) \{ \.mascot svg, \.mascot svg \* \{ animation: none/);
});
