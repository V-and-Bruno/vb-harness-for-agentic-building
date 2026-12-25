// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { loadConfig, parseConfig, stackFor } from "../../src/config.ts";
import { ParseError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { type Comparison, compareGate, isOkComparison, loadBaseline, newDiagnostics, normalizeOutput, probeTouched, runBaseline, saveBaseline } from "../../src/gates/baseline.ts";
import { type Diagnostic, type Gate, type ParserName, parseGate, parseStack } from "../../src/gates/gate.ts";
import { parseDiagnostics } from "../../src/gates/parsers.ts";
import { type GateResult, NEEDS, Runner } from "../../src/gates/runner.ts";
import { type Suggestion, RUBY_TESTS, suggestStack } from "../../src/gates/suggest.ts";
import { NODE, ROOT, childEnv, withDir, writeFiles } from "../support/helpers.ts";

const gate = (argv: string[], more: object = {}): Gate => parseGate("check", { argv, ...more }, "gates.check");
/** A gate that prints out and err and exits with code. */
const says = (out: string, { code = 1, err = "", ...more }: { code?: number; err?: string } & Record<string, unknown> = {}): Gate =>
  gate([NODE, "-e", `process.stdout.write(${JSON.stringify(out)});process.stderr.write(${JSON.stringify(err)});process.exitCode=${code}`], more);
const runner = (root: string = ROOT): Runner => new Runner(root, childEnv());

test("passing, failing and unparsed output", async () => {
  assert.equal((await runner().run(says("", { code: 0 }))).status, "passed");
  const r = await runner().run(says("src/a.ts(3,5): error TS2322: Type mismatch\n", { parser: "tsc" }));
  assert.deepEqual([r.status, r.exitCode, r.diagnostics], ["failed", 1, [{ file: "src/a.ts", line: 3, col: 5, code: "TS2322", message: "Type mismatch", severity: "error" }]]);
  const long = (await runner().run(says(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n")))).diagnostics;
  assert.deepEqual([long.length, long[0]?.code, long[0]?.message.split("\n").length], [1, "output", 60]);
  assert.match(long[0]?.message ?? "", /line 99$/);
});

test("a timeout keeps what the gate printed", async () => {
  const r = await runner().run(gate([NODE, "-e", "console.log('slow start'); setInterval(() => {}, 1000)"], { timeoutSec: 1 }));
  assert.deepEqual([r.status, r.diagnostics[0]?.code, r.diagnostics[0]?.message], ["timeout", "timeout", "slow start"]);
});

// I6: a gate that cannot run is skipped with a reason; it never passes and is never blamed on the model's code.
test("gates that cannot run are skipped with the reason", async () => {
  const missing = await runner().run(gate(["no-such-tool-here"]));
  assert.equal(missing.status, "skipped");
  assert.match(missing.reason ?? "", /command not found.*ensure it is installed and on PATH/);
  for (const [out, err, reason] of [
    ["", "npm error could not determine executable to run", /^tool not installed: could not determine/],
    ["", "npm error code ENOTCACHED\nnpm error request failed", /^tool not installed: npm error code ENOTCACHED/],
    ["", "Error: An Application Control policy has blocked this file. compiler.node", /^blocked by the system's policy: Error: An App/],
    ["", "[error] No parser could be inferred for file a.astro", /^the tool cannot check these files: \[error\]/],
    ["", "ESLint couldn't find an eslint.config.(js|mjs) file.", /^the tool has no configuration in this project: ESLint/],
    ["No test files found, exiting with code 1", "", /^the project has no tests yet/],
    ["Astro requires the following dependency to be installed: \u001b[1m@astrojs/check\u001b[22m.\n it requires the following dependency to be installed: typescript.", "",
      new RegExp(`^${NEEDS}@astrojs/check, typescript$`)],
  ] as const) {
    const r = await runner().run(says(out, { err }));
    assert.equal(r.status, "skipped", out + err);
    assert.match(r.reason ?? "", reason);
  }
  const named = await runner().run(says("No test files found", { scope: "tests" }), { tests: ["a.test.ts"] });
  assert.equal(named.status, "failed", "tests that were named must exist");
  const mixed = await runner().run(says("src/a.ts(1,1): error TS1: command not found\n", { parser: "tsc" }));
  assert.equal(mixed.status, "failed", "a problem a parser understood is a failure, whatever words it uses");
});

test("no default gate lets npx download a package (I10)", () => {
  const config = loadConfig(join(ROOT, "config.example.json"), {});
  for (const name of ["astro", "nextjs", "vite"]) {
    const stack = config.stacks.get(name);
    assert.ok(stack && stack.preview && stack.gates.size > 0, name);
    for (const g of stack.gates.values()) if (g.argv[0] === "npx") assert.deepEqual(g.argv.slice(0, 4), ["npx", "--offline", "--no", "--"]);
  }
});

test("placeholders become separate arguments that no tool takes for an option", async () => {
  const print = [NODE, "-e", "console.log(process.argv.slice(1).join('|'))", "--"];
  const { result, output } = await runner().runWithOutput(gate([...print, "{files}"], { scope: "touched" }), { files: ["src/a b.ts", "-rf.ts"] });
  assert.deepEqual([result.status, output], ["passed", "src/a b.ts|./-rf.ts"]);
  assert.equal((await runner().run(gate(["x", "{files}"], { scope: "touched" }))).reason, "no files to check");
  assert.equal((await runner().runWithOutput(gate([...print, "all", "{tests}"], { scope: "tests" }))).output, "all", "no tests named: the whole suite");
  assert.equal((await runner().runWithOutput(gate(["x", "--files", "{tests}"], { scope: "tests", suiteArgv: [...print, "suite"] }))).output, "suite");
  assert.equal((await runner().run(gate(["x", "{files}"], { scope: "touched" }), { files: ["../out.ts"] })).status, "skipped");
});

test("an agent sees the start and the end of long output", async () => {
  const { output } = await runner().runWithOutput(gate([NODE, "-e", "console.log('HEAD' + 'x'.repeat(9000) + 'TAIL'); process.exitCode = 1"]));
  assert.ok(output.startsWith("HEAD") && output.endsWith("TAIL") && output.includes("chars omitted") && output.length < 6100);
});

test("config refuses gates that install, call git, or hide a placeholder", () => {
  for (const [argv, more] of [
    [["eslint", "--files={files}"], {}], [["npm", "exec", "--yes", "eslint"], {}], [["bun", "x", "-y", "tsc"], {}],
    [["eslint", "{files}"], { scope: "project" }], [["git", "status"], {}], [["npm", "ci"], {}],
  ] as const) assert.throws(() => gate([...argv], more), ParseError, argv.join(" "));
  assert.throws(() => parseStack("a", { alwaysGates: ["typecheck"] }), /no gate named "typecheck"/);
});

// --- parsers ---

const parse = (name: ParserName, text: string, root = "/r"): (string | number | null)[][] =>
  parseDiagnostics(name, text, root).map((d) => [d.file, d.line, d.code, d.message, d.severity]);

test("parsers read each tool's output", () => {
  for (const [name, text, expected] of [
    ["astro_check", "\u001b[36msrc/pages/index.astro\u001b[0m:5:7 - \u001b[31merror\u001b[0m ts(2322): Type 'number' is not assignable.\n",
      ["src/pages/index.astro", 5, "ts(2322)", "Type 'number' is not assignable.", "error"]],
    ["tsc", "src/app/(auth)/page.tsx(12,3): error TS2322: Type A\n  Type B is not assignable to type 'string'.\n",
      ["src/app/(auth)/page.tsx", 12, "TS2322", "Type A Type B is not assignable to type 'string'.", "error"]],
    ["vitest", " FAIL  |unit| tests/my app.test.ts > price > rounds up 12ms\nAssertionError: expected 1 to be 2\n",
      ["tests/my app.test.ts", null, "test", "price > rounds up — AssertionError: expected 1 to be 2", "error"]],
    ["playwright", "  1) [chromium] › tests/my spec.spec.ts:12:5 › home loads\n\n    Error: timeout\n",
      ["tests/my spec.spec.ts", 12, "test", "home loads — Error: timeout", "error"]],
    ["jest", "FAIL src/a.test.js\n", ["src/a.test.js", null, "test", "test suite failed", "error"]],
    ["rspec", "rspec ./spec/a_spec.rb:12 # fails\n", ["spec/a_spec.rb", 12, "test", "fails", "error"]],
    ["minitest", "FooTest#test_bar [test/a_test.rb:9]:\nExpected 1\n", ["test/a_test.rb", 9, "test", "FooTest#test_bar: Expected 1", "error"]],
    ["pytest", "FAILED tests/test_a.py::test_one - AssertionError\n", ["tests/test_a.py", null, "test", "test_one: AssertionError", "error"]],
    ["cargo", "error[E0308]: mismatched types\n --> src/main.rs:4:5\n", ["src/main.rs", 4, "E0308", "mismatched types", "error"]],
    ["rubocop", "lib/a.rb:2:1: C: Style/Foo: msg\n", ["lib/a.rb", 2, "Style/Foo", "msg", "warning"]],
    ["ruff", "app/a.py:3:1: E501 [*] Line too long\n", ["app/a.py", 3, "E501", "Line too long", "error"]],
    ["mypy", "app/a.py:4: error: bad type  [assignment]\n", ["app/a.py", 4, "assignment", "bad type", "error"]],
    ["pyright", "  /r/app/a.py:5:2 - error: bad (reportGeneralTypeIssues)\n", ["app/a.py", 5, "reportGeneralTypeIssues", "bad", "error"]],
  ] as const) assert.deepEqual(parse(name, text), [expected], name);
  assert.deepEqual(parse("go_test", "--- FAIL: TestX\n    pkg/a_test.go:7: boom\n").map((d) => [d[0], d[3]]), [[null, "TestX failed"], ["pkg/a_test.go", "TestX: boom"]]);
});

test("eslint rows belong to the file above them; the system's own paths become relative", () => {
  const [top, file] = process.platform === "win32" ? ["c:/repo", "C:\\repo\\src\\a.ts"] : ["/repo", "/repo/src/a.ts"];
  const text = file + "\n   3:5   error    'x' is assigned a value but never used  no-unused-vars\n  10:1  warning  Unexpected console statement  no-console\n\nWarning: something\n   1:1  error  not a file above\n\n✖ 2 problems (1 error, 1 warning)\n";
  assert.deepEqual(parse("eslint", text, top).map((d) => [d[0], d[1], d[2], d[4]]).slice(0, 2), [["src/a.ts", 3, "no-unused-vars", "error"], ["src/a.ts", 10, "no-console", "warning"]]);
  assert.equal(parse("tsc", `${file}(1,2): error TS1: x\n`, `${top}/`)[0]?.[0], "src/a.ts");
});

// --- baseline ---

const diag = (file: string | null, code: string, message: string): Diagnostic => ({ file, line: 1, col: 1, code, message, severity: "error" });
const result = (status: GateResult["status"], diagnostics: Diagnostic[] = [], exitCode = 1): GateResult => ({ gate: "g", status, exitCode, diagnostics, reason: null, ms: 1, argv: ["x"] });
const [A, B, C] = [diag("src/a.ts", "TS1", "one"), diag("src/b.ts", "TS2", "two"), diag("src/c.ts", "TS3", "three")];
const verdict = (c: Comparison): string => c.verdict;

// I7: only new problems block.
test("a problem that was there at baseline does not block, a new one does", () => {
  const same = compareGate(result("failed", [{ ...A, line: 90 }, B]), result("failed", [A, B]));
  assert.deepEqual([same.verdict, isOkComparison(same)], ["baseline_same", true], "line numbers move");
  const worse = compareGate(result("failed", [A, C]), result("failed", [A, B]));
  assert.deepEqual([worse.verdict, worse.newDiagnostics], ["regressed", [C]]);
  assert.equal(newDiagnostics([A, A], [A]).length, 1, "a second copy is new");
  assert.equal(verdict(compareGate(result("failed", [A]), result("failed", [A]), true)), "regressed", "a named acceptance test must pass");
  for (const [now, before, expected] of [
    [result("passed"), result("failed", [A]), "pass"], [result("failed", [A]), result("passed"), "regressed"], [result("failed", [A]), null, "regressed"],
    [result("skipped"), result("passed"), "skipped"], [result("timeout"), result("timeout"), "timeout"], [result("failed", [A]), result("timeout"), "regressed"],
  ] as const) assert.equal(verdict(compareGate(now, before)), expected);
});

test("unparsed failures compare by exit status and text, without times, sizes, paths and hashes", () => {
  const out = (text: string, code = 1): GateResult => result("failed", [diag(null, "output", text)], code);
  const build = (time: string, hash: string, ms: number, dir: string): string => `${time} [build] dist/index.${hash}.js 12.${ms} kB\nbuilt in ${ms}ms at ${dir}\nBuild failed`;
  const [one, two] = [build("03:08:43", "BkZ3c9aQ", 801, "/tmp/abc/x"), build("11:22:33", "Dz81kQ2w", 950, "/tmp/def/x")];
  assert.equal(verdict(compareGate(out(two), out(one))), "baseline_same");
  assert.equal(verdict(compareGate(out(one, 2), out(one))), "regressed");
  assert.equal(verdict(compareGate(out("4 tests failed"), out("3 tests failed"))), "regressed");
  assert.equal(normalizeOutput("in 8.01s at 03:08:43 in /tmp/abc/x"), "in <duration> at <time> in <path>");
  assert.equal(normalizeOutput("addr 0x7fff1234 --seed 42 pid 999 http://localhost:3000 /app/src/a.ts sha deadbeef id 12345678"),
    "addr <addr> --seed <seed> pid <pid> http://localhost:<port> <path> sha <hash> id 12345678");
});

test("the baseline is run, saved and read back; touched-files gates get a trial run", () => withDir(async (dir) => {
  writeFiles(dir, { "src/lib/a.ts": "export {};\n" });
  const gates = new Map([
    ["typecheck", { ...says("src/a.ts:1:1 - error TS1: old\n", { parser: "tsc", costRank: 3 }), name: "typecheck" }],
    ["quick", { ...says("", { code: 0, costRank: 1 }), name: "quick" }],
    ["lint", { ...says("", { err: "ESLint couldn't find an eslint.config file", scope: "touched" }), name: "lint" }],
    ["format", { ...says("bad format", { scope: "touched" }), name: "format" }],
  ]);
  for (const name of ["lint", "format"]) gates.set(name, { ...(gates.get(name) as Gate), argv: [...(gates.get(name) as Gate).argv, "{files}"] });
  const base = await runBaseline(runner(dir), gates);
  assert.deepEqual([...base.keys()], ["quick", "typecheck"]);
  saveBaseline(join(dir, "baseline.json"), base);
  assert.deepEqual(loadBaseline(join(dir, "baseline.json")), base);
  const trial = await probeTouched(runner(dir), gates, dir);
  assert.deepEqual([...trial.keys()], ["lint"], "a gate that ran is left alone");
  assert.match(trial.get("lint")?.reason ?? "", /^the tool has no configuration in this project: .* \(trial run at intake on src\/lib\/a\.ts\)$/);
  await withDir(async (empty) => assert.equal((await probeTouched(runner(empty), gates, empty)).size, 0));
}));

// --- suggested checks ---

function found(files: Record<string, string>, windows = false): Promise<Suggestion | null> {
  return withDir(async (dir) => {
    writeFiles(dir, files);
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    const out = suggestStack(dir, windows);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before, "nothing is written");
    if (out) parseStack("x", { ...out.stack, project: dir }); // always valid config (I4, I10)
    return out;
  });
}
const argvs = (s: Suggestion | null): Record<string, string> => Object.fromEntries(Object.entries(s?.stack.gates ?? {}).map(([k, g]) => [k, g.argv.join(" ")]));
const pkg = (o: object): string => JSON.stringify(o);

test("a project's own scripts become checks, but not ones that watch or do nothing", async () => {
  const s = await found({ "pnpm-lock.yaml": "", "package.json": pkg({ devDependencies: { typescript: "^5" }, scripts: {
    typecheck: "tsc --noEmit", lint: "eslint --watch .", test: 'echo "Error: no test specified" && exit 1', build: "vite build", dev: "vite" } }) });
  assert.equal(s?.label, "TypeScript");
  assert.deepEqual(argvs(s), { typecheck: "pnpm run typecheck", build: "pnpm run build" });
  assert.deepEqual([s?.stack.alwaysGates, s?.stack.dependencyDirs, s?.stack.preview?.join(" ")], [["typecheck"], ["node_modules"], "pnpm run dev -- --port {port}"]);
  const bun = await found({ "bun.lock": "", "tsconfig.json": "{}", "package.json": pkg({ scripts: { test: "vitest run" }, devDependencies: { typescript: "^5" } }) });
  assert.deepEqual(argvs(bun), { unit: "bun run test {tests}", typecheck: "bun x tsc --noEmit" });
  assert.equal(bun?.stack.gates["unit"]?.parser, "vitest");
});

test("Ruby, Python, Go, Rust and Make projects", async () => {
  const cases: [Record<string, string>, Record<string, string>][] = [
    [{ "x.gemspec": "", "bin/check": "#!/usr/bin/env ruby\n", "test/a_test.rb": "", Rakefile: "" }, { check: "ruby bin/check", unit: `ruby -Ilib -Itest -e ${RUBY_TESTS} {tests}` }],
    [{ Gemfile: "gem 'rubocop'", "Gemfile.lock": "", "spec/a_spec.rb": "" }, { spec: "bundle exec rspec {tests}", lint: "bundle exec rubocop" }],
    [{ "pyproject.toml": "[tool.pytest]\n[tool.ruff]\n[tool.mypy]", ".venv/bin/python": "", "tests/test_a.py": "" }, {
      test: ".venv/bin/python -B -m pytest -q -p no:cacheprovider {tests}", lint: ".venv/bin/python -B -m ruff check .", typecheck: ".venv/bin/python -B -m mypy ." }],
    [{ "setup.py": "", "tests/test_a.py": "" }, { test: "python3 -B -m unittest discover -s tests" }],
    [{ "go.mod": "", ".golangci.yml": "" }, { vet: "go vet -mod=readonly ./...", test: "go test -mod=readonly ./...", lint: "golangci-lint run" }],
    [{ "Cargo.toml": "" }, { check: "cargo check --offline", clippy: "cargo clippy --offline -- -D warnings", test: "cargo test --offline" }],
    [{ Makefile: "all:\n\tx\ncheck: all\n\ty\ntest:\n\tz\n" }, { check: "make check" }],
  ];
  for (const [files, expected] of cases) assert.deepEqual(argvs(await found(files)), expected);
  assert.match(argvs(await found({ "requirements.txt": "pytest", "test_a.py": "" }, true))["test"] ?? "", /^python -B/);
  const two = await found({ "go.mod": "", "package.json": pkg({ scripts: { test: "vitest run" } }) });
  assert.deepEqual([two?.label, Object.keys(two?.stack.gates ?? {}).sort()], ["JavaScript and Go", ["test", "unit", "vet"]]);
});

test("nothing is proposed when nothing could prove a change", async () => {
  const cases: Record<string, string>[] = [{ "index.html": "<h1>Hi</h1>" }, { "package.json": "not json" }, { "package.json": pkg({ scripts: { dev: "vite" } }) }, { Makefile: "check := 1\n" }];
  for (const files of cases) {
    assert.equal(await found(files), null);
  }
});

test("a stack for one project is used for that project only", () => withDir(async (dir) => {
  writeFiles(dir, { "a/go.mod": "", "b/go.mod": "", "copy/go.mod": "" });
  const [a, b, copy] = ["a", "b", "copy"].map((d) => join(dir, d)) as [string, string, string];
  const config = parseConfig({ profiles: { default: { baseUrl: "http://127.0.0.1:9/v1" } }, stacks: { a: { project: a, detect: ["go.mod"] }, gem: { detect: ["*.gemspec"] } } });
  assert.equal(stackFor(config, a)?.name, "a");
  assert.equal(stackFor(config, copy, a)?.name, "a", "a run's copy uses its project's checks");
  assert.deepEqual([stackFor(config, b), stackFor(config, copy)], [null, null]);
  writeFiles(dir, { "b/x.gemspec": "" });
  assert.equal(stackFor(config, b)?.name, "gem");
}));
