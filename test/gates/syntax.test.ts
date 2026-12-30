// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { gateEnv } from "../../src/gates/env.ts";
import { Runner } from "../../src/gates/runner.ts";
import { checkSyntax } from "../../src/gates/syntax.ts";
import { join } from "../../src/fsx.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";

/** @returns the problems of one file, given how it was before (null for a new file) */
const problems = (name: string, text: string, old: string | null = null): Promise<string[]> => withDir(async (root) => {
  fs.writeFileSync(join(root, name), text);
  const scratch = join(root, "scratch");
  const r = await checkSyntax({ root, files: [name], before: async () => old, runner: new Runner(root, gateEnv(process.env)), scratch });
  assert.equal(fs.existsSync(scratch), false, "copies are removed");
  return (r?.diagnostics ?? []).map((d) => `${d.file}:${d.line}: ${d.message}`);
});

test("a script or data file that cannot be read is reported with its line", async () => {
  assert.deepEqual(await problems("icons.js", "export const a = 1;\nexport const help: [[\n"), ["icons.js:2: this file is not valid JavaScript: SyntaxError: Missing initializer in const declaration"]);
  assert.match((await problems("a.js", "const f = (a: string) => a;\n"))[0] ?? "", /^a\.js:1: this file is not valid JavaScript/);
  assert.match((await problems("a.json", '{"a": }'))[0] ?? "", /^a\.json:null: this file is not valid JSON/);
});

test("what is fine, or not plain JavaScript, is left alone", async () => {
  const fine: [string, string][] = [["m.js", 'import a from "a";\nexport default await a;\n'], ["c.js", 'const a = require("a");\nif (a) return;\nmodule.exports = a;\n'],
    ["old.js", "with (Math) { max(1, 2); }\n"], ["jsx.js", "export const A = () => <div>hi</div>;\n"], ["flow.js", "// @flow\nconst a: string = 'x';\n"],
    ["deco.js", "@tracked\nclass A {}\n"], ["tsconfig.json", '{\n  // strict\n  "a": 1,\n}\n'], ["bom.json", '\uFEFF{"a": 1}'], ["a.ts", "const a: = 1"], ["a.css", "a {"]];
  for (const [name, text] of fine) assert.deepEqual(await problems(name, text), [], name);
});

test("a file that could not be read before the task is not the task's fault", async () => {
  assert.deepEqual(await problems("a.js", "const = 2;\n", "const = 1;\n"), []);
  assert.equal((await problems("a.js", "const = 2;\n", "const a = 1;\n")).length, 1);
});
