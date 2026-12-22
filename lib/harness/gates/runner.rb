# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../errors"
require_relative "../exec"
require_relative "../parse"
require_relative "../repo/paths"
require_relative "gate"
require_relative "parsers"

module Harness
  module Gates
    # Outcome of one gate run. status: passed | failed | timeout | skipped. A skipped gate always has a
    # reason and never counts as passed (I6).
    Result = Data.define(:gate, :status, :exit_code, :diagnostics, :reason, :ms, :argv) do
      # @return [Boolean] true only for status "passed"
      def passed?
        status == "passed"
      end

      # @return [Hash] JSON form for baseline.json and gates-<round>.json
      def to_json_hash
        { "gate" => gate, "status" => status, "exitCode" => exit_code, "reason" => reason, "ms" => ms, "argv" => argv,
          "diagnostics" => diagnostics.map { |d| d.to_h.transform_keys(&:to_s) } }
      end
    end

    # JSON parsing for Result (resume and baseline files).
    class Result
      STATUSES = %w[passed failed timeout skipped].freeze

      # @param raw [Hash]
      # @return [Result]
      # @raise [ParseError]
      def self.parse(raw)
        h = Parse.hash!(raw, "gate result")
        status = Parse.enum!(h["status"], "gate result.status", STATUSES)
        diags = h.fetch("diagnostics", [])
        Parse.fail!("gate result.diagnostics", "array", diags) unless diags.is_a?(Array)
        new(gate: Parse.str!(h["gate"], "gate result.gate"), status: status, exit_code: h["exitCode"],
            diagnostics: diags.map { |d| Diagnostic.new(**Diagnostic.members.to_h { |m| [m, Parse.hash!(d, "diagnostic")[m.to_s]] }) },
            reason: h["reason"], ms: h["ms"], argv: h.fetch("argv", []))
      end
    end

    # Runs configured gates through Harness::Exec (I3) with the scrubbed environment (I5).
    class Runner
      # Output that means the tool itself is missing, even though a launcher (npx, cmd) started.
      MISSING_TOOL = Regexp.union(
        "could not determine executable to run", "canceled due to missing packages", "npm error code E404",
        "is not recognized as an internal or external command", "command not found",
        # npx --offline --no (the default gates): a package that is not installed fails here, with no network
        "npm error code ENOTCACHED", "cache mode is 'only-if-cached'"
      )
      # A tool that names a package it needs before it can run (Astro's checker asks for @astrojs/check and
      # typescript). The skip reason carries the names, so the app can offer to install them (ProjectSetup).
      NEEDS_PACKAGE = /requires the following dependenc(?:y|ies) to be installed:\s*([@\w.\/-]+)/
      # Terminal colour codes: tools colour the very words matched above.
      ANSI = /\e\[[0-9;]*[A-Za-z]/
      # Output that means the gate could not run here, though its tool is installed: the operating system's
      # application-control policy blocked a binary (a field run's Astro compiler), or the tool cannot parse the
      # touched file type (prettier without its Astro plugin). Neither is a problem in the model's code.
      CANNOT_RUN = {
        "blocked by the system's policy" => Regexp.union("Application Control policy has blocked", "blocked by group policy",
                                                           "blocked by your organization"),
        "the tool cannot check these files" => Regexp.union("No parser could be inferred"),
        # The tool is installed but the project has no configuration for it: ESLint 9+ without an eslint.config.*
        # file stops with an error on any file. An eval run counted that as a lint failure on every task and sent
        # each one back to fix a problem no code change could fix.
        "the tool has no configuration in this project" => Regexp.union("couldn't find an eslint.config", "No ESLint configuration found",
                                                                        "couldn't find a configuration file"),
        # A new project with no tests yet: vitest and playwright exit 1 on an empty suite. A field run counted that as a
        # failing baseline and, with requireGreenBaseline, stopped every build of a fresh project. Nothing is broken.
        "the project has no tests yet" => Regexp.union("No test files found", "Error: No tests found", /^No tests found/)
      }.freeze

      # Characters of output an agent sees after running a gate or command (head + tail).
      OUTPUT_TAIL = 6000
      OUTPUT_HEAD = 2000
      SHORT_LAUNCHER_BYTES = 2000

      # @param root [String] worktree root
      # @param env [Hash{String=>String}] from Env.build
      # @param max_output [Integer] maxGateOutputBytes, per stream
      def initialize(root:, env:, max_output: 204_800)
        @root = root
        @env = env
        @max_output = max_output
      end

      # @param gate [Gate]
      # @param files [Array<String>] touched files (relative), for {files}
      # @param tests [Array<String>] test files (relative), for {tests}; empty runs the whole suite
      # @return [Result]
      def run(gate, files: [], tests: [])
        run_with_output(gate, files: files, tests: tests).first
      end

      # #run, plus the end of the command's output, for an agent that has to read it (Agent::Toolbox).
      # @param gate [Gate]
      # @param files [Array<String>]
      # @param tests [Array<String>]
      # @return [Array(Result, String)] the result and up to OUTPUT_TAIL characters of stdout and stderr
      def run_with_output(gate, files: [], tests: [])
        argv = expand(gate.argv, files, tests, suite_argv: gate.suite_argv)
        return [skipped(gate, "no files to check", gate.argv), ""] if argv.nil?

        r = Exec.run(argv, chdir: @root, env: @env, timeout: gate.timeout_sec, max_output: @max_output)
        output = "#{r.stdout}\n#{r.stderr}"
        trimmed = output.strip
        tail = if trimmed.length > OUTPUT_TAIL
                 head = trimmed[0, OUTPUT_HEAD]
                 end_part = trimmed[-(OUTPUT_TAIL - OUTPUT_HEAD)..]
                 "#{head}\n… (#{trimmed.length - OUTPUT_TAIL} chars omitted) …\n#{end_part}"
               else
                 trimmed
               end
        if r.timed_out
          diags = tail.empty? ? [] : [Diagnostic.new(file: nil, line: nil, col: nil, code: "timeout", message: tail, severity: "error")]
          return [result(gate, "timeout", r, diags, "timed out after #{gate.timeout_sec}s"), tail]
        end
        return [result(gate, "passed", r, [], nil), tail] if r.success?

        plain = output.gsub(ANSI, "")
        plain_err = r.stderr.gsub(ANSI, "")
        parsed = Parsers.parse(gate.parser, output, root: @root)
        has_structured = parsed.any? { |d| d.code != "output" }
        launcher_text = if !plain_err.strip.empty? then plain_err
                        elsif plain.length <= SHORT_LAUNCHER_BYTES then plain
                        else ""
                        end
        if !has_structured && !launcher_text.empty? && launcher_text.match?(MISSING_TOOL)
          return [skipped(gate, "tool not installed: #{launcher_text[MISSING_TOOL]}", argv), tail]
        end

        packages = plain.scan(NEEDS_PACKAGE).flatten.map { |p| p.strip.chomp(".") }.uniq
        return [skipped(gate, "packages not installed: #{packages.join(', ')}", argv), tail] unless packages.empty?

        unless has_structured
          CANNOT_RUN.each do |why, pattern|
            next if why == "the project has no tests yet" && !tests.empty?

            source = !plain_err.strip.empty? && plain_err.match?(pattern) ? plain_err : plain
            if source.match?(pattern)
              return [skipped(gate, "#{why}: #{source.lines.find { |l| l.match?(pattern) }.to_s.strip[0, 200]}", argv), tail]
            end
          end
        end

        [result(gate, "failed", r, parsed, nil), tail]
      rescue CommandNotFoundError => e
        [skipped(gate, "command not found: #{argv&.first} (#{e.message}; ensure it is installed and on PATH)", argv || gate.argv), ""]
      rescue UnsafeArgumentError, PathError => e
        [skipped(gate, e.message, argv || gate.argv), ""]
      end

      private

      # {files} and {tests} become separate argv entries. Returns nil when {files} has nothing to check;
      # an empty {tests} uses suite_argv when configured, else drops {tests} so the whole suite runs.
      # @return [Array<String>, nil]
      def expand(argv, files, tests, suite_argv: nil)
        return nil if argv.include?("{files}") && files.empty?
        return suite_argv.dup if tests.empty? && suite_argv

        argv.flat_map do |a|
          case a
          when "{files}" then files.map { |f| safe_path(f) }
          when "{tests}" then tests.map { |f| safe_path(f) }
          else [a]
          end
        end
      end

      # A normalized relative path that a tool cannot mistake for an option.
      # @return [String]
      def safe_path(path)
        rel = Repo::Paths.normalize(path)
        rel.start_with?("-") ? "./#{rel}" : rel
      end

      # @return [Result]
      def result(gate, status, r, diagnostics, reason)
        Result.new(gate: gate.name, status: status, exit_code: r.exit_code, diagnostics: diagnostics, reason: reason,
                   ms: r.ms, argv: r.argv)
      end

      # @return [Result]
      def skipped(gate, reason, argv)
        Result.new(gate: gate.name, status: "skipped", exit_code: nil, diagnostics: [], reason: reason, ms: 0, argv: argv)
      end
    end
  end
end
