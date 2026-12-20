# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../test_helper"
require "tmpdir"

module OneHelper
  # @return [Object] the only element, asserting there is exactly one
  def one(list)
    assert_equal 1, list.size, list.inspect
    list.first
  end
end

class RunnerTest < Minitest::Test
  include OneHelper
  G = Harness::Gates
  RUBY = RbConfig.ruby

  def setup
    @root = Dir.mktmpdir("harness-gates-")
    @runner = G::Runner.new(root: @root, env: G::Env.build(ENV), max_output: 4096)
  end

  def teardown
    FileUtils.rm_rf(@root)
  end

  def gate(argv, **opts)
    G::Gate.parse("check", { "argv" => argv }.merge(opts.transform_keys(&:to_s)), "gates.check")
  end

  def ruby_gate(code, **opts)
    gate([RUBY, "-e", code], **opts)
  end

  def test_exit_zero_passes
    r = @runner.run(ruby_gate("exit 0"))
    assert r.passed?
    assert_equal "passed", r.status
  end

  def test_failure_is_parsed_into_diagnostics
    out = "#{@root}/src/a.ts(3,5): error TS2322: Type 'number' is not assignable to type 'string'."
    r = @runner.run(ruby_gate("puts ARGV[0]; exit 2", parser: "tsc").then { |g| g.with(argv: g.argv + [out]) })
    assert_equal "failed", r.status
    d = r.diagnostics.first
    assert_equal ["src/a.ts", 3, 5, "TS2322"], [d.file, d.line, d.col, d.code]
  end

  def test_unparsed_output_falls_back_to_the_last_60_lines
    r = @runner.run(ruby_gate("100.times { |i| puts \"line \#{i}\" }; exit 1"))
    d = r.diagnostics.then { |list| one(list) }
    assert_equal "output", d.code
    assert_equal 60, d.message.lines.size
    assert d.message.end_with?("line 99")
  end

  def test_timeout
    r = @runner.run(ruby_gate("STDOUT.sync = true; puts 'slow start'; sleep 30", timeoutSec: 1))
    assert_equal "timeout", r.status
    refute r.passed?
    assert_equal "timeout", r.diagnostics.first&.code
    assert_includes r.diagnostics.first&.message.to_s, "slow start"
  end

  def test_missing_binary_is_skipped_with_a_reason
    r = @runner.run(gate(["harness-missing-tool-#{Process.pid}", "check"]))
    assert_equal "skipped", r.status
    assert_match(/command not found.*ensure it is installed and on PATH/, r.reason)
    refute r.passed?
  end

  def test_gate_validation_for_bun_exec_and_project_files
    stack = G::Stack.parse("b", { "packageManager" => "bun", "gates" => {} })
    assert_equal "bun", stack.package_manager
    assert_raises(Harness::ParseError) { gate(%w[npm exec --yes eslint]) }
    assert_raises(Harness::ParseError) { gate(%w[bun x -y tsc]) }
    assert_raises(Harness::ParseError) { gate(["eslint", "{files}"], scope: "project") }
  end

  def test_output_keeps_head_and_tail_and_respects_explicit_tests_and_diagnostics
    big_runner = G::Runner.new(root: @root, env: G::Env.build(ENV), max_output: 16_384)
    r, out = big_runner.run_with_output(ruby_gate("puts 'HEAD_MARKER'; puts 'x' * 7000; puts 'TAIL_MARKER'; exit 1"))
    assert_equal "failed", r.status
    assert_includes out, "HEAD_MARKER"
    assert_includes out, "TAIL_MARKER"
    assert_includes out, "chars omitted"

    no_tests = @runner.run(ruby_gate("warn 'No test files found'; exit 1", scope: "tests"), tests: ["tests/missing.test.ts"])
    assert_equal "failed", no_tests.status, "explicit non-empty {tests} must fail rather than skip"
  end

  def test_a_launcher_that_cannot_find_the_tool_is_skipped
    r = @runner.run(ruby_gate("warn 'npm error could not determine executable to run'; exit 1"))
    assert_equal "skipped", r.status
    assert_match(/tool not installed/, r.reason)
  end

  # The default gates run npx --offline --no: a tool that is not installed fails at once with ENOTCACHED (no
  # download, no network), which is a missing tool, not a failure of the code.
  def test_an_offline_npx_with_a_missing_package_is_skipped
    msg = "npm error code ENOTCACHED\nnpm error request to https://registry.npmjs.org/eslint failed: cache mode is 'only-if-cached' but no cached response is available."
    r = @runner.run(ruby_gate("warn #{msg.inspect}; exit 1"))
    assert_equal "skipped", r.status
    assert_match(/tool not installed: npm error code ENOTCACHED/, r.reason)
    example = JSON.parse(File.read(File.expand_path("../../config.example.json", __dir__)))
    argvs = example.dig("stacks", "astro", "gates").values.map { |g| g["argv"] }
    assert(argvs.all? { |a| a.first(4) == ["npx", "--offline", "--no", "--"] }, "no default gate lets npx download")
  end

  # Field reports: an application-control policy blocked Astro's native compiler, and prettier without its Astro
  # plugin failed on every .astro file. Neither is the model's error, so the gate could not run; it did not fail.
  def test_a_tool_the_system_blocks_or_that_cannot_parse_the_files_is_skipped
    blocked = @runner.run(ruby_gate("warn 'Error: An Application Control policy has blocked this file. compiler.node'; exit 1"))
    assert_equal ["skipped", "blocked by the system's policy: Error: An Application Control policy has blocked this file. compiler.node"],
                 [blocked.status, blocked.reason]
    parser = @runner.run(ruby_gate("warn '[error] No parser could be inferred for file \"src/a.astro\".'; exit 2"))
    assert_equal "skipped", parser.status
    assert_match(/\Athe tool cannot check these files: \[error\] No parser could be inferred/, parser.reason)
    # ESLint 9+ in a project without an eslint.config.* file (an eval run counted this as a lint failure).
    unconfigured = @runner.run(ruby_gate("warn %{Oops! Something went wrong! :(\\n\\nESLint couldn't find an eslint.config.(js|mjs|cjs) file.}; exit 2"))
    assert_equal "skipped", unconfigured.status, "a tool without its configuration could not run; it did not fail"
    assert_match(/\Athe tool has no configuration in this project: ESLint couldn't find an eslint\.config/, unconfigured.reason)
  end

  def test_placeholders_expand_to_separate_arguments
    g = ruby_gate("print ARGV.join('|')", scope: "touched").then { |x| x.with(argv: x.argv + ["--", "{files}"]) }
    @runner.run(g, files: ["src/a b.ts", "-rf.ts"]).tap do |r|
      assert r.passed?
      assert_equal [RUBY, "-e", "print ARGV.join('|')", "--", "src/a b.ts", "./-rf.ts"], r.argv
    end
    assert_equal "skipped", @runner.run(g, files: []).status
    t = ruby_gate("print ARGV.size").then { |x| x.with(argv: x.argv + ["{tests}"]) }
    assert_equal [RUBY, "-e", "print ARGV.size"], @runner.run(t, tests: []).argv, "an empty {tests} runs the whole suite"
  end

  def test_placeholders_must_be_whole_arguments
    err = assert_raises(Harness::ParseError) { gate(["eslint", "--files={files}"]) }
    assert_match(/must be whole arguments/, err.message)
  end

  def test_gate_and_stack_parsing
    stack = G::Stack.parse("astro", {
                             "detect" => ["astro.config.mjs"],
                             "gates" => { "lint" => { "argv" => %w[npx eslint {files}], "scope" => "touched", "parser" => "eslint", "costRank" => 2 },
                                          "build" => { "argv" => %w[npx astro build], "when" => "integration", "costRank" => 8 } },
                             "alwaysGates" => ["lint"], "protectedPaths" => [".env*"]
                           })
    assert_equal %w[touched eslint 2 task], stack.gates["lint"].then { |g| [g.scope, g.parser, g.cost_rank.to_s, g.phase] }
    assert_equal "integration", stack.gates["build"].phase
    err = assert_raises(Harness::ParseError) { G::Stack.parse("astro", { "alwaysGates" => ["typecheck"] }) }
    assert_equal "stacks.astro.alwaysGates: no gate named \"typecheck\"; a gate removed from gates must be removed from alwaysGates too", err.message
  end

  def test_result_json_round_trip
    r = @runner.run(ruby_gate("puts 'src/x.ts:1:2 - error TS1: bad'; exit 1", parser: "tsc"))
    assert_equal r, G::Result.parse(JSON.parse(JSON.generate(r.to_json_hash)))
  end
end

class ParsersTest < Minitest::Test
  include OneHelper
  P = Harness::Gates::Parsers

  def test_astro_check_and_tsc_pretty
    text = "\e[31msrc/pages/index.astro:5:7 - error ts(2322): Type 'number' is not assignable to type 'string'.\e[0m\n"
    d = P.parse("astro_check", text, root: "/path/to/repo").then { |list| one(list) }
    assert_equal ["src/pages/index.astro", 5, 7, "ts(2322)", "error"], [d.file, d.line, d.col, d.code, d.severity]
    assert_equal "Type 'number' is not assignable to type 'string'.", d.message
  end

  def test_eslint_stylish
    text = <<~OUT
      /path/to/repo/src/a.ts
        3:5   error    'x' is assigned a value but never used  no-unused-vars
        10:1  warning  Unexpected console statement            no-console

      ✖ 2 problems (1 error, 1 warning)
    OUT
    ds = P.parse("eslint", text, root: "/path/to/repo")
    assert_equal [["src/a.ts", 3, "no-unused-vars", "error"], ["src/a.ts", 10, "no-console", "warning"]],
                 ds.map { |d| [d.file, d.line, d.code, d.severity] }
    assert_equal "'x' is assigned a value but never used", ds.first.message
  end

  def test_vitest_and_playwright
    v = P.parse("vitest", " FAIL  tests/unit/price.test.ts > price > rounds up\n", root: "/r").then { |list| one(list) }
    assert_equal ["tests/unit/price.test.ts", "price > rounds up"], [v.file, v.message]
    pw = P.parse("playwright", "  1) [chromium] › tests/e2e/home.spec.ts:12:5 › home loads\n", root: "/r").then { |list| one(list) }
    assert_equal ["tests/e2e/home.spec.ts", 12, "home loads"], [pw.file, pw.line, pw.message]
  end

  def test_windows_paths_are_made_relative
    d = P.parse("tsc", "C:\\path\\to\\repo\\src\\a.ts(1,1): error TS1005: ';' expected.", root: "C:/path/to/repo").then { |list| one(list) }
    assert_equal "src/a.ts", d.file
  end

  def test_tsc_nextjs_paths_continuations_vitest_playwright_and_eslint_headers
    tsc_out = "  src/app/(auth)/page.tsx(12,3): error TS2322: Type 'number'\n    is not assignable to type 'string'.\n"
    d = one(P.parse("tsc", tsc_out, root: "/r"))
    assert_equal ["src/app/(auth)/page.tsx", 12, 3, "TS2322"], [d.file, d.line, d.col, d.code]
    assert_includes d.message, "is not assignable to type 'string'."

    v = one(P.parse("vitest", " FAIL  |unit| tests/my app.test.ts > suite > case 12ms\n  → expected 1 to be 2\n", root: "/r"))
    assert_equal "tests/my app.test.ts", v.file
    assert_includes v.message, "expected 1 to be 2"

    pw = one(P.parse("playwright", "  1) tests/my spec.spec.ts:12:5 > home loads\n  Error: timeout\n", root: "/r"))
    assert_equal ["tests/my spec.spec.ts", 12], [pw.file, pw.line]
    assert_includes pw.message, "Error: timeout"

    es = P.parse("eslint", "Warning: noise\nsrc/a.ts\n  1:2  error  bad  no-undef\n", root: "/r")
    assert_equal ["src/a.ts"], es.map(&:file)
  end

  def test_extra_language_parsers
    assert_equal "spec/a_spec.rb", one(P.parse("rspec", "rspec ./spec/a_spec.rb:12 # fails\n", root: "/r")).file
    assert_equal "test/a_test.rb", one(P.parse("minitest", "FooTest#test_bar [test/a_test.rb:9]:\nExpected 1\n", root: "/r")).file
    assert_equal "tests/test_a.py", one(P.parse("pytest", "FAILED tests/test_a.py::test_one - AssertionError\n", root: "/r")).file
    assert_equal "src/main.rs", one(P.parse("cargo", "error[E0308]: mismatched types\n --> src/main.rs:4:5\n", root: "/r")).file
    assert_equal "lib/a.rb", one(P.parse("rubocop", "lib/a.rb:2:1: C: Style/Foo: msg\n", root: "/r")).file
    assert_equal "app/a.py", one(P.parse("ruff", "app/a.py:3:1: E501 [*] Line too long\n", root: "/r")).file
    assert_equal "app/a.py", one(P.parse("mypy", "app/a.py:4: error: bad type  [assignment]\n", root: "/r")).file
    assert_equal "app/a.py", one(P.parse("pyright", "  /r/app/a.py:5:2 - error: bad (reportGeneralTypeIssues)\n", root: "/r")).file
    assert_equal "pkg/a_test.go", P.parse("go_test", "--- FAIL: TestX\n    pkg/a_test.go:7: boom\n", root: "/r").last.file
    assert_equal "src/a.test.js", one(P.parse("jest", "FAIL src/a.test.js\n", root: "/r")).file
  end
end
