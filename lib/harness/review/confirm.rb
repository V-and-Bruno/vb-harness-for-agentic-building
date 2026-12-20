# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "find"
require_relative "../errors"
require_relative "../gates/baseline"
require_relative "../model/client"
require_relative "../prompts"
require_relative "../repo/filters"
require_relative "../repo/paths"
require_relative "../task/edits"
require_relative "../untrusted"

module Harness
  module Review
    # status: confirmed (the test fails, so the claim holds) or question; reason: a confirm.* code for questions.
    Confirmation = Data.define(:claim, :status, :reason, :detail, :test_path, :test_content)

    # Confirm by test (DESIGN.md 8.4): the fixer writes a test that should fail if the claim is true, and the
    # harness runs it with the stack's test gate. A failing test confirms the claim; a passing test, or one that
    # cannot be written or run, sends the claim to the report's Questions (I8). The test is removed afterwards;
    # a confirmed claim carries it to its follow-up fix task.
    class Confirm
      TEST_NAME = /(?:\.(?:test|spec)\.[cm]?[a-z]+|_spec\.rb|_test\.(?:rb|py|go|rs)|(?:^|\/)test_[^\/]+\.py)\z/
      DEFAULT_SUFFIX = ".test.ts"
      MAX_CODE_LINES = 400
      MAX_EXAMPLE_BYTES = 3000
      LOAD_ERROR = /\b(?:SyntaxError|ReferenceError|Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|LoadError|ModuleNotFoundError|ImportError|NameError|Failed to resolve import|Failed to load url|No test suite found|compilation failed|cannot find package)\b/i
      GATE_LANG = {
        "minitest" => /\.rb\z/, "rspec" => /_spec\.rb\z/, "rubocop" => /\.rb\z/,
        "pytest" => /\.py\z/, "go_test" => /_test\.go\z/, "cargo" => /\.rs\z/,
        "vitest" => /\.(?:test|spec)\.[cm]?[jt]sx?\z/, "jest" => /\.(?:test|spec)\.[cm]?[jt]sx?\z/,
        "playwright" => /\.(?:test|spec)\.[cm]?[jt]sx?\z/
      }.freeze

      # @param ctx [Context]
      # @param stack [Gates::Stack]
      # @param runner [Gates::Runner]
      # @param baseline [Hash{String=>Gates::Result}]
      # @param root [String] worktree root
      # @param name [String] used in the test file name, e.g. the task id
      def initialize(ctx:, stack:, runner:, baseline:, root:, name:)
        @ctx = ctx
        @stack = stack
        @runner = runner
        @baseline = baseline
        @root = root
        @name = name.gsub(/[^A-Za-z0-9-]/, "-")
      end

      # @param claim [Claim] an accepted claim
      # @return [Confirmation]
      def call(claim)
        gate = pick_gate
        return question(claim, "confirm.test_not_writable", "confirm.no_gate: the stack has no runnable test gate") unless gate

        example = example_test(gate)
        path = test_path(claim, example, gate)
        @ctx.emit("review.confirm_test", "stage_started", subject: subject(claim), detail: path)
        edit_set = ask(claim, path, example)
        return question(claim, "confirm.test_not_writable", "confirm.no_test: the fixer wrote no test") unless edit_set

        applied = Task::Edits.apply(root: @root, edit_set: edit_set, modify: [], create: [path], protected: @stack.protected_paths)
        return question(claim, "confirm.test_not_writable", "confirm.apply_rejected: #{applied.rejections.map(&:message).join('; ')}"[0, 300]) unless applied.ok?

        content = File.read(File.join(@root, path), encoding: "UTF-8")
        cmp = Gates::Baseline.compare(@runner.run(gate, files: [], tests: [path]), @baseline[gate.name])
        first_diag = (cmp.new_diagnostics.first || cmp.current.diagnostics.first)&.message.to_s.lines.first.to_s.strip[0, 200]
        if %w[skipped timeout].include?(cmp.current.status)
          code = cmp.current.status == "timeout" ? "confirm.test_timeout" : "confirm.test_skipped"
          question(claim, "confirm.test_not_writable", "#{code}: #{cmp.current.reason || cmp.current.status}#{first_diag.empty? ? '' : " (#{first_diag})"}")
        elsif cmp.ok?
          question(claim, "confirm.test_passes", "confirm.test_passes: the test passes, so the claim is not shown")
        elsif load_error?(cmp)
          question(claim, "confirm.test_not_writable", "confirm.test_load_error: the test failed to load or compile: #{first_diag}")
        else
          detail = first_diag.empty? ? "#{path} fails" : "#{path} fails: #{first_diag}"
          @ctx.emit("review.confirm_test", "accepted", subject: subject(claim), detail: detail)
          Confirmation.new(claim: claim, status: "confirmed", reason: nil, detail: detail, test_path: path, test_content: content)
        end
      rescue ModelOutputError, ContextOverflowError, PathError => e
        question(claim, "confirm.test_not_writable", "confirm.error: #{e.message}"[0, 300])
      ensure
        full = path && File.join(@root, path)
        File.delete(full) if full && File.file?(full)
      end

      private

      # @return [Gates::Gate, nil] cheapest runnable tests-scope gate
      def pick_gate
        @stack.gates.values.select { |g| g.scope == "tests" && g.phase == "task" && @baseline[g.name]&.status != "skipped" }.min_by(&:cost_rank)
      end

      # @return [Boolean] whether the failure looks like a load/syntax/import error instead of an assertion failure
      def load_error?(cmp)
        text = (cmp.new_diagnostics + cmp.current.diagnostics).map(&:message).join("\n")
        text.match?(LOAD_ERROR)
      end

      # @return [Task::EditSet, nil] nil when the fixer says no test can be written
      def ask(claim, path, example)
        f = claim.finding
        claim_text = ["file: #{f.file}", "line: #{f.line}", "problem: #{f.problem}", "trigger: #{claim.verdict&.fetch('trigger', '')}"].join("\n")
        user = Prompts.render("confirm_user", claim: Untrusted.fence(claim_text), code: Untrusted.fence(code_of(f.file, f.line)), path: path,
                                              example: example ? Untrusted.fence(example[1]) : "", notes: @ctx.notes)
        parser = lambda do |obj|
          raise ParseError, "the reply is not a JSON object" unless obj.is_a?(Hash)
          next nil if Array(obj["tests"]).empty? && Array(obj["edits"]).empty?

          set = Task::EditSet.parse(obj)
          raise ParseError, "write exactly one test, at #{path}, and change nothing else" unless set.edits.empty? && set.tests.map(&:path) == [path]

          set
        end
        @ctx.client.complete(:fixer, Model::Messages.new(system: Prompts.render("confirm_system", path: path), user: user),
                             label: "#{@ctx.label}.confirm.#{claim.id}", schema: Task::EditSet::SCHEMA, parser: parser).value
      end

      # @return [String] the claim's file, numbered, centered around line when longer than MAX_CODE_LINES
      def code_of(rel, line = nil)
        full = Repo::Paths.resolve_in_worktree(@root, rel, protected: @stack.protected_paths)
        lines = File.read(full, mode: "rb").force_encoding(Encoding::UTF_8).scrub.lines
        start_idx = if lines.size > MAX_CODE_LINES && line&.positive?
                      [[line - 1 - (MAX_CODE_LINES / 2), 0].max, lines.size - MAX_CODE_LINES].min
                    else
                      0
                    end
        slice = lines[start_idx, MAX_CODE_LINES] || []
        "#{rel}:\n" + slice.each_with_index.map { |l, i| "#{(start_idx + i + 1).to_s.rjust(5)}  #{l.chomp}" }.join("\n")
      rescue PathError, SystemCallError
        "#{rel}: (not readable)"
      end

      # @return [Array(String, String), nil] path and start of an existing test file matching gate when possible
      def example_test(gate = nil)
        @example_tests ||= {}
        key = gate&.name
        return @example_tests[key] if @example_tests.key?(key)

        preferred = gate_ext_pattern(gate)
        root_norm = @root.tr("\\", "/").chomp("/")
        best_match = nil
        best_any = nil
        Find.find(@root) do |full|
          rel = full.tr("\\", "/").delete_prefix("#{root_norm}/")
          if File.directory?(full)
            Find.prune if full != @root && Repo::Filters.skip_reason("#{rel}/")
            next
          end
          next unless rel.match?(TEST_NAME) && !Repo::Paths.protected?(rel, @stack.protected_paths)

          best_any = rel if best_any.nil? || rel < best_any
          best_match = rel if preferred && rel.match?(preferred) && (best_match.nil? || rel < best_match)
        end
        found = best_match || best_any
        @example_tests[key] = found && [found, File.read(File.join(@root, found), encoding: "UTF-8").scrub[0, MAX_EXAMPLE_BYTES]]
      end

      # @return [Regexp, nil]
      def gate_ext_pattern(gate)
        return nil unless gate
        return GATE_LANG[gate.parser] if GATE_LANG.key?(gate.parser)

        hay = gate.argv.join(" ")
        return /\.rb\z/ if hay.match?(/\b(?:ruby|rspec|minitest|rake)\b/i)
        return /\.py\z/ if hay.match?(/\b(?:pytest|python3?|unittest)\b/i)
        return /_test\.go\z/ if hay.match?(/\bgo\b/i)
        return /\.rs\z/ if hay.match?(/\bcargo\b/i)
        return /\.(?:test|spec)\.[cm]?[jt]sx?\z/ if hay.match?(/\b(?:vitest|jest|playwright|node|npm|pnpm|yarn|bun)\b/i)

        nil
      end

      # @return [String] a new test file next to the project's tests
      def test_path(claim, example, gate = nil)
        dir = example ? File.dirname(example[0]) : "tests"
        if example && File.basename(example[0]).match?(/\Atest_.+\.py\z/)
          base = "test_harness_confirm_#{@name}_#{claim.id}.py".tr("-", "_")
          return dir == "." ? base : "#{dir}/#{base}"
        end
        suffix = if example then example[0][TEST_NAME]
                 elsif gate && gate_ext_pattern(gate) == /\.rb\z/ then "_test.rb"
                 elsif gate && gate_ext_pattern(gate) == /\.py\z/ then "_test.py"
                 elsif gate && gate_ext_pattern(gate) == /_test\.go\z/ then "_test.go"
                 else DEFAULT_SUFFIX
                 end
        base = suffix.start_with?("_") ? "harness_confirm_#{@name}_#{claim.id}".tr("-", "_") : "harness-confirm-#{@name}-#{claim.id}"
        dir == "." ? "#{base}#{suffix}" : "#{dir}/#{base}#{suffix}"
      end

      # @return [Confirmation]
      def question(claim, reason, detail)
        @ctx.emit("review.confirm_test", "question", subject: subject(claim), reason: reason, detail: detail.to_s[0, 300])
        Confirmation.new(claim: claim, status: "question", reason: reason, detail: detail, test_path: nil, test_content: nil)
      end

      # @return [String]
      def subject(claim) = "claim #{claim.id} (#{claim.finding.where})"
    end
  end
end
