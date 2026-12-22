# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

# Regression tests for the three issues found in a real run (0.1.90):
# 1. Existing acceptance tests (write: false) dropped from {tests} and baseline_same accepted as proof.
# 2. Dangling option before empty {tests} and missing expanded commands / baseline first line in doctor and --dry-run.
# 3. Apply retry cannot drop a rejected edit when valid edits remain, and blocked.patch missing for valid edits.

require_relative "test_helper"
require_relative "support/run_fixture"
require "json"
require "tmpdir"

class RealRunFixesTest < Minitest::Test
  F = TestSupport::RunFixture
  Fake = TestSupport::FakeLlmServer
  RUBY = RbConfig.ruby
  TASK_AGENT = "You are a careful software engineer"

  # A tiny test runner script: runs named test files, or all tests/**/*.spec.ts when no files are given.
  # A test file passes when src/lib/price.ts contains "return n * 2;".
  # An unrelated test file (tests/unrelated.spec.ts) always fails.
  TEST_RUNNER = <<~'RUBY'
    files = ARGV.empty? ? Dir.glob("tests/**/*.spec.ts").sort : ARGV
    if files.empty?
      warn "No test files found"
      exit 1
    end
    price = File.exist?("src/lib/price.ts") ? File.read("src/lib/price.ts") : ""
    failed = []
    files.each do |f|
      if f.include?("unrelated")
        failed << "FAIL #{f}: unrelated pre-existing failure"
      elsif !File.exist?(f)
        failed << "FAIL #{f}: file not found"
      elsif !price.include?("return n * 2;")
        failed << "FAIL #{f}: expected price to be doubled"
      end
    end
    if failed.empty?
      puts "PASS #{files.join(', ')}"
      exit 0
    else
      puts failed.join("\n")
      exit 1
    end
  RUBY

  def setup
    @tmp = Dir.mktmpdir("harness-real-run-fixes-")
  end

  def teardown
    @server&.stop
    @result&.server&.stop
    FileUtils.rm_rf(@tmp)
  end

  def fixture_files
    F::FILES.merge(
      "tools/test_runner.rb" => TEST_RUNNER,
      "tests/browser/motion.spec.ts" => "// existing acceptance test\n",
      "tests/unrelated.spec.ts" => "// pre-existing broken test\n"
    )
  end

  def unit_gate
    { "unit" => { "argv" => [RUBY, "tools/test_runner.rb", "{tests}"], "scope" => "tests", "costRank" => 4 } }
  end

  def call_tool(name, args, id = "c1")
    { "id" => id, "type" => "function", "function" => { "name" => name, "arguments" => JSON.generate(args) } }
  end

  # --- Problem 1: existing acceptance test (write: false) ---

  def test_existing_acceptance_test_red_then_green_is_committed_in_pipeline_mode
    task = {
      "id" => "T1", "title" => "Fix motion", "intent" => "Double the price so motion.spec.ts passes.",
      "files" => { "modify" => ["src/lib/price.ts"] },
      "dependsOn" => [],
      "acceptance" => [
        { "kind" => "test", "path" => "tests/browser/motion.spec.ts", "write" => false, "describe" => "motion works" }
      ]
    }
    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T1 implement" => F.replace("src/lib/price.ts", "  return n;", "  return n * 2;") },
                    files: fixture_files, extra_gates: unit_gate, review: "off")
    t1 = @result.outcome.tasks.first
    assert_equal "done", t1.status, "red->green acceptance test commits"
    assert t1.commit, "task should have a commit"
    gates = JSON.parse(File.read(File.join(@result.store.task_dir("T1"), "gates-0.json")))
    unit = gates.find { |g| g["gate"] == "unit" }
    assert unit, "unit gate must have run"
    assert_includes unit["argv"], "tests/browser/motion.spec.ts", "existing acceptance test must be passed to {tests}"
    assert_equal "passed", unit["status"]
  end

  def test_existing_acceptance_test_red_then_still_red_is_blocked_in_pipeline_mode
    task = {
      "id" => "T1", "title" => "Fix motion", "intent" => "Double the price so motion.spec.ts passes.",
      "files" => { "modify" => ["src/lib/price.ts"] },
      "dependsOn" => [],
      "acceptance" => [
        { "kind" => "test", "path" => "tests/browser/motion.spec.ts", "write" => false, "describe" => "motion works" }
      ]
    }
    # Change price.ts to something that still fails motion.spec.ts (not "return n * 2;")
    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T1 implement" => F.replace("src/lib/price.ts", "  return n;", "  return n + 1;"),
                      "T1 fix" => F.replace("src/lib/price.ts", "  return n + 1;", "  return n + 2;") },
                    files: fixture_files, extra_gates: unit_gate, review: "off")
    t1 = @result.outcome.tasks.first
    assert_equal "blocked", t1.status, "acceptance test that stays red must block the task, not count as baseline_same"
    assert_nil t1.commit
    assert_operator t1.fix_rounds, :>=, 1, "failures should go to fix rounds before blocking"
  end

  def test_unrelated_red_baseline_tests_are_still_allowed
    # Task only asks for typecheck; unit is in alwaysGates and fails on unrelated.spec.ts at baseline and after.
    task = F.task("T1", "Raise the tax", modify: ["src/lib/tax.ts"])
    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T1 implement" => F.replace("src/lib/tax.ts", "export const rate = 0.2;", "export const rate = 0.25;") },
                    files: fixture_files, extra_gates: unit_gate, always: ["unit"], review: "off")
    t1 = @result.outcome.tasks.first
    assert_equal "done", t1.status, "unrelated red baseline tests must still be allowed as baseline_same"
    assert_equal 0, @result.outcome.exit_code
  end

  def test_light_review_does_not_skip_when_a_gate_is_baseline_same
    # Put a pre-existing typecheck error in price.ts; T1 edits tax.ts so typecheck is baseline_same.
    broken_files = F::FILES.merge("src/lib/price.ts" => "export function price(n: number): number {\n  return n; // BROKEN\n}\n")
    task = F.task("T1", "Raise the tax", modify: ["src/lib/tax.ts"])
    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T1 implement" => F.replace("src/lib/tax.ts", "export const rate = 0.2;", "export const rate = 0.25;") },
                    files: broken_files, review: "light")
    assert_equal "done", @result.outcome.tasks.first.status
    events = Harness::State::Events.read(@result.store.events_path)
    skipped = events.find { |e| e["task"] == "T1" && e["stage"] == "review.discover" && e["kind"] == "skipped" }
    assert_nil skipped, "light review must not skip T1 when a blocking gate was baseline_same"
  end

  def test_existing_acceptance_test_in_agent_mode_red_then_green_and_red_then_still_red
    task = {
      "id" => "T1", "title" => "Fix motion", "intent" => "Double the price so motion.spec.ts passes.",
      "files" => { "modify" => ["src/lib/price.ts"] },
      "dependsOn" => [],
      "acceptance" => [
        { "kind" => "test", "path" => "tests/browser/motion.spec.ts", "write" => false, "describe" => "motion works" }
      ]
    }
    # Case A: agent makes it green -> committed
    steps = [
      Fake.ok("", tool_calls: [call_tool("edit_file", { "path" => "src/lib/price.ts", "search" => "  return n;", "replace" => "  return n * 2;" })]),
      Fake.ok("", tool_calls: [call_tool("run_gate", { "name" => "unit" })]),
      Fake.ok("", tool_calls: [call_tool("finish", { "summary" => "Fixed price." })])
    ]
    seen = 0
    @server = Fake.new do |body, _n|
      if body["messages"].first["content"].start_with?(TASK_AGENT)
        r = steps[seen] || Fake.ok("", tool_calls: [call_tool("finish", { "summary" => "done" })])
        seen += 1
        r
      else
        F::NO_FINDINGS
      end
    end
    repo, env = TestSupport.repo(File.join(@tmp, "a"), fixture_files)
    config = F.config(@server.base_url, extra_gates: unit_gate, review: "off", top: { "mode" => "agent" })
    store = Harness::State::RunStore.new(runs_dir: File.join(@tmp, "runs-a"), run_id: "ra1")
    setup = Harness::Run.intake(config: config, repo: repo, store: store, parent_env: ENV.to_h.merge(env))
    outcome = Harness::Run.new(config: config, client: F.client(config, store), setup: setup)
                          .execute(Harness::Plan::PlanParser.parse({ "tasks" => [task] }))
    assert_equal "done", outcome.tasks.first.status
    gates = JSON.parse(File.read(File.join(store.task_dir("T1"), "gates-0.json")))
    assert_includes gates.find { |g| g["gate"] == "unit" }["argv"], "tests/browser/motion.spec.ts"
    @server.stop

    # Case B: agent leaves it red -> blocked
    seen_b = 0
    @server = Fake.new do |body, _n|
      if body["messages"].first["content"].start_with?(TASK_AGENT)
        seen_b += 1
        if seen_b == 1
          Fake.ok("", tool_calls: [call_tool("edit_file", { "path" => "src/lib/price.ts", "search" => "  return n;", "replace" => "  return n + 1;" })])
        else
          Fake.ok("", tool_calls: [call_tool("finish", { "summary" => "Tried." })])
        end
      else
        F::NO_FINDINGS
      end
    end
    repo_b, env_b = TestSupport.repo(File.join(@tmp, "b"), fixture_files)
    config_b = F.config(@server.base_url, extra_gates: unit_gate, review: "off", top: { "mode" => "agent", "agent" => { "maxRounds" => 1 } })
    store_b = Harness::State::RunStore.new(runs_dir: File.join(@tmp, "runs-b"), run_id: "rb1")
    setup_b = Harness::Run.intake(config: config_b, repo: repo_b, store: store_b, parent_env: ENV.to_h.merge(env_b))
    outcome_b = Harness::Run.new(config: config_b, client: F.client(config_b, store_b), setup: setup_b)
                            .execute(Harness::Plan::PlanParser.parse({ "tasks" => [task] }))
    assert_equal "blocked", outcome_b.tasks.first.status, "agent mode must block when existing acceptance test stays red"
  end

  # --- Problem 2: empty {tests}, dangling option warning, doctor and --dry-run ---

  def test_empty_tests_runs_whole_suite_and_suite_argv_overrides_when_set
    runner = Harness::Gates::Runner.new(root: @tmp, env: Harness::Gates::Env.build(ENV))
    File.write(File.join(@tmp, "echo_argv.rb"), "puts ARGV.inspect; exit 0\n")
    gate = Harness::Gates::Gate.parse("unit", { "argv" => [RUBY, "echo_argv.rb", "{tests}"], "scope" => "tests" }, "gates.unit")
    res, out = runner.run_with_output(gate, tests: [])
    assert res.passed?
    assert_equal "[]", out.strip
    assert_equal [RUBY, "echo_argv.rb"], res.argv

    with_suite = Harness::Gates::Gate.parse("unit", {
      "argv" => [RUBY, "echo_argv.rb", "--files", "{tests}"],
      "suiteArgv" => [RUBY, "echo_argv.rb"],
      "scope" => "tests"
    }, "gates.unit")
    res_all, out_all = runner.run_with_output(with_suite, tests: [])
    assert res_all.passed?
    assert_equal "[]", out_all.strip
    res_one, out_one = runner.run_with_output(with_suite, tests: ["tests/a.spec.ts"])
    assert res_one.passed?
    assert_includes out_one, "--files"
    assert_includes out_one, "tests/a.spec.ts"
  end

  def test_doctor_and_dry_run_show_expanded_commands_baseline_first_line_and_dangling_option_warning
    @server = Fake.new(models: [{ "id" => "small" }])
    files = fixture_files.merge(
      "tools/bad_runner.rb" => "if ARGV.last == '--files'; warn 'Missing value for option \"files\"'; exit 1; end; exit 0\n"
    )
    repo, git_env = TestSupport.repo(@tmp, files)
    home = File.join(@tmp, "home")
    FileUtils.mkdir_p(home)
    config_path = File.join(home, "config.json")
    plan_path = File.join(home, "plan.json")
    File.write(config_path, JSON.generate({
      "profiles" => { "default" => { "baseUrl" => @server.base_url } },
      "gateEnvAllow" => %w[GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM],
      "stacks" => { "astro" => {
        "detect" => ["astro.config.mjs"],
        "gates" => {
          "unit" => { "argv" => [RUBY, "tools/bad_runner.rb", "--files", "{tests}"], "scope" => "tests" }
        },
        "alwaysGates" => ["unit"]
      } }
    }))
    File.write(plan_path, JSON.generate({ "tasks" => [F.task("T1", "Raise tax", modify: ["src/lib/tax.ts"]).merge("acceptance" => [{ "kind" => "gate", "gate" => "unit" }])] }))

    # doctor shows expanded command and warns on dangling --files before {tests}
    out = TestSupport::Sink.new
    code = Harness::CLI.run(["doctor", "--config", config_path, "--repo", repo, "--json"], out: out, err: TestSupport::Sink.new, env: ENV.to_h.merge(git_env))
    doc = JSON.parse(out.string)
    unit_checks = doc["checks"].select { |c| c["area"] == "gate" }
    assert unit_checks.any? { |c| c["command"].to_s.include?("tools/bad_runner.rb --files") }, "doctor must show expanded command"
    assert unit_checks.any? { |c| c["detail"].include?("--files") && c["detail"].include?("{tests}") }, "doctor must warn on dangling option before {tests}"
    assert_equal 2, code

    # --dry-run shows expanded command, first line of failing baseline output, and dangling option warning
    dry_out = TestSupport::Sink.new
    Harness::CLI.run(["run", "--repo", repo, "--from-plan", plan_path, "--config", config_path, "--dry-run"],
                     out: dry_out, err: TestSupport::Sink.new, env: ENV.to_h.merge(git_env))
    assert_includes dry_out.string, "tools/bad_runner.rb --files"
    assert_includes dry_out.string, 'Missing value for option "files"'
    assert_includes dry_out.string, "{tests}"
  end

  # --- Problem 3: one undeclared edit + two valid edits ---

  def test_apply_retry_can_drop_undeclared_edit_and_apply_two_valid_edits
    task = {
      "id" => "T2", "title" => "Update price and tax", "intent" => "Double price and raise tax.",
      "files" => { "modify" => ["src/lib/price.ts", "src/lib/tax.ts"] },
      "dependsOn" => [],
      "acceptance" => [
        { "kind" => "test", "path" => "tests/browser/motion.spec.ts", "write" => false, "describe" => "motion works" }
      ]
    }
    first_reply = Fake.ok(JSON.generate({
      "edits" => [
        { "op" => "replace", "path" => "src/lib/price.ts", "search" => "  return n;", "replace" => "  return n * 2;" },
        { "op" => "replace", "path" => "src/lib/tax.ts", "search" => "export const rate = 0.2;", "replace" => "export const rate = 0.25;" }
      ],
      "tests" => [
        { "op" => "create", "path" => "tests/browser/motion.spec.ts", "content" => "// oops\n" }
      ],
      "notes" => "updated price, tax, and test"
    }))
    drop_reply = Fake.ok(JSON.generate({ "edits" => [], "tests" => [], "notes" => "Dropped the undeclared test edit." }))

    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T2 implement" => first_reply, "T2 retry" => drop_reply },
                    files: fixture_files, extra_gates: unit_gate, review: "off")
    t2 = @result.outcome.tasks.first
    assert_equal "done", t2.status, "dropping the rejected edit should apply the two valid edits and commit"
    assert_includes File.read(File.join(@result.outcome.worktree, "src/lib/price.ts")), "return n * 2;"
    assert_includes File.read(File.join(@result.outcome.worktree, "src/lib/tax.ts")), "rate = 0.25;"

    # Implementer prompt should have told the model not to create or edit the write: false test
    impl_sys = @result.server.chat_bodies.first["messages"].first["content"]
    assert_includes impl_sys, "tests/browser/motion.spec.ts"
    assert_match(/already exists.*must pass.*not create or edit/i, impl_sys)
  end

  def test_blocked_apply_saves_valid_edits_to_blocked_patch
    task = {
      "id" => "T2", "title" => "Update price and tax", "intent" => "Double price and raise tax.",
      "files" => { "modify" => ["src/lib/price.ts", "src/lib/tax.ts"] },
      "dependsOn" => [],
      "acceptance" => [{ "kind" => "gate", "gate" => "typecheck" }]
    }
    first_reply = Fake.ok(JSON.generate({
      "edits" => [
        { "op" => "replace", "path" => "src/lib/price.ts", "search" => "  return n;", "replace" => "  return n * 2;" },
        { "op" => "replace", "path" => "src/lib/tax.ts", "search" => "export const rate = 0.2;", "replace" => "export const rate = 0.25;" }
      ],
      "tests" => [
        { "op" => "create", "path" => "tests/browser/motion.spec.ts", "content" => "// oops\n" }
      ],
      "notes" => "three edits"
    }))
    bad_retry = Fake.ok(JSON.generate({
      "edits" => [{ "op" => "create", "path" => "tests/browser/other.spec.ts", "content" => "// still undeclared\n" }],
      "notes" => "still bad"
    }))

    @result = F.run(@tmp, { "tasks" => [task] },
                    { "T2 implement" => first_reply, "T2 retry" => bad_retry },
                    files: fixture_files, review: "off")
    t2 = @result.outcome.tasks.first
    assert_equal "blocked", t2.status
    patch_path = File.join(@result.store.task_dir("T2"), "blocked.patch")
    assert File.file?(patch_path), "valid edits must be saved to blocked.patch even when apply fails"
    patch = File.read(patch_path)
    assert_includes patch, "return n * 2;"
    assert_includes patch, "rate = 0.25;"
  end

  def test_status_points_to_blocked_json_when_blocked_patch_does_not_exist
    store = Harness::State::RunStore.new(runs_dir: File.join(@tmp, "runs-status"), run_id: "rs1")
    store.update_run({ "status" => "failed" })
    Harness::State.write_json(store.plan_path, { "tasks" => [{ "id" => "T1", "title" => "First" }, { "id" => "T2", "title" => "Second" }] })
    store.write_task_state("T1", { "id" => "T1", "state" => "blocked", "reason" => "model.schema_mismatch" })
    store.write_task_state("T2", { "id" => "T2", "state" => "blocked", "reason" => "fix.rounds_exhausted" })
    store.write_task_file("T2", "blocked.patch", "diff --git a/x b/x\n")
    rendered = Harness::Report::Status.render(store)
    assert_includes rendered, "(tasks/T1/blocked.json)"
    assert_includes rendered, "(tasks/T2/blocked.patch)"
  end

  def test_thinking_effort_none_or_budget_zero_turns_thinking_off_from_first_request
    seen = []
    @server = Fake.new do |body, _n|
      seen << body
      Fake.ok("hello")
    end
    caps = Harness::Model::Probe::Result.new(**TestSupport::CAPS.merge(thinking_control: "chat_template_kwargs"))
    [
      { "control" => "probe", "effort" => "none" },
      { "control" => "probe", "effort" => "low", "budgetTokens" => 0 }
    ].each do |thinking_cfg|
      seen.clear
      cfg = Harness::Config.parse({
        "profiles" => { "default" => { "baseUrl" => @server.base_url, "thinking" => thinking_cfg } }
      })
      client = Harness::Model::Client.new(config: cfg, probe: ->(_) { caps }, http: Harness::Model::Http.new, env: {}, sleeper: ->(_) {})
      client.complete(:implementer, Harness::Model::Messages.new(system: "s", user: "u"), label: "T1.implement")
      assert_equal({ "enable_thinking" => false }, seen.first["chat_template_kwargs"],
                   "expected thinking off on first request for #{thinking_cfg.inspect}")
    end
  end
end
