# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../ascii"
require_relative "../errors"
require_relative "../parse"

module Harness
  module Gates
    PARSERS = %w[astro_check tsc eslint vitest playwright jest minitest rspec pytest go_test cargo rubocop ruff mypy pyright].freeze
    SCOPES = %w[touched project tests].freeze
    PLACEHOLDERS = %w[{files} {tests}].freeze

    # One problem reported by a gate. file is relative to the worktree with "/" separators, or nil.
    Diagnostic = Data.define(:file, :line, :col, :code, :message, :severity) do
      # Identity for baseline comparison: same file, rule or code, and message (line numbers move).
      # @return [Array]
      def key
        [file, code, message]
      end
    end

    # A configured check (DESIGN.md 6). phase is config "when": "task" or "integration".
    # suite_argv: optional command for baseline and integration when {tests} is empty.
    Gate = Data.define(:name, :argv, :scope, :parser, :blocking, :cost_rank, :phase, :timeout_sec, :suite_argv) do
      # @param suite_argv [Array<String>, nil] optional whole-suite command when {tests} is empty
      def initialize(suite_argv: nil, **rest)
        super
      end

      # When {tests} is empty (baseline and integration), it is dropped from argv. If {tests} directly follows an
      # option flag such as "--files" or "-f" (and no suiteArgv is configured), that option is left without a value.
      # @return [String, nil] the option flag that would be left dangling, or nil
      def dangling_tests_option
        return nil if suite_argv

        idx = argv.index("{tests}")
        return nil unless idx&.positive?

        prev = argv[idx - 1]
        prev.start_with?("-") && prev != "--" && !prev.include?("=") ? prev : nil
      end

      # The command as it runs at baseline and integration (with no {tests}). For touched-file gates, {files} stays
      # as a placeholder since it depends on which files a task changes.
      # @return [Array<String>]
      def baseline_argv
        return suite_argv if suite_argv

        argv.reject { |a| a == "{tests}" }
      end
    end

    # Parsing for Gate.
    class Gate
      KEYS = %w[argv suiteArgv scope parser blocking costRank when timeoutSec].freeze
      # A gate checks; it never installs (I10) or touches a remote (I4). Installs need the user's approval.
      PACKAGE_MANAGERS = %w[npm pnpm yarn bun].freeze
      INSTALL_WORDS = %w[install i add ci update upgrade up dlx].freeze
      AUTO_INSTALL = %w[--yes -y].freeze
      NEVER = %w[git gh].freeze

      # @param name [String]
      # @param raw [Hash]
      # @param path [String] location for error messages
      # @return [Gate]
      # @raise [ParseError]
      def self.parse(name, raw, path)
        h = Parse.hash!(raw, path)
        Parse.known_keys!(h, KEYS, path)
        argv = Parse.strings!(h["argv"], "#{path}.argv")
        Parse.fail!("#{path}.argv", "non-empty argv array", argv) if argv.empty? || argv[0].strip.empty?
        argv.each_with_index do |a, i|
          next if PLACEHOLDERS.include?(a) || !a.match?(/\{(?:files|tests)\}/)

          raise ParseError, "#{path}.argv[#{i}]: {files} and {tests} must be whole arguments, got #{a.inspect}"
        end
        refuse_side_effects!(argv, path)
        scope = Parse.enum!(h.fetch("scope", "project"), "#{path}.scope", SCOPES)
        if scope == "project" && argv.include?("{files}")
          raise ParseError, "#{path}.argv: {files} cannot be used with scope \"project\"; use scope \"touched\" or remove {files}"
        end
        suite_argv = if h.key?("suiteArgv") && !h["suiteArgv"].nil?
                       sa = Parse.strings!(h["suiteArgv"], "#{path}.suiteArgv")
                       Parse.fail!("#{path}.suiteArgv", "non-empty argv array", sa) if sa.empty? || sa[0].strip.empty?
                       if sa.any? { |a| a.match?(/\{(?:files|tests)\}/) }
                         raise ParseError, "#{path}.suiteArgv: must not contain {files} or {tests} placeholders"
                       end
                       refuse_side_effects!(sa, path)
                       sa.dup.freeze
                     end
        parser = h["parser"]
        Parse.enum!(parser, "#{path}.parser", PARSERS) unless parser.nil?
        new(name: name, argv: argv.dup.freeze, scope: scope,
            parser: parser, blocking: Parse.bool!(h.fetch("blocking", true), "#{path}.blocking"),
            cost_rank: Parse.int!(h.fetch("costRank", 5), "#{path}.costRank", min: 0),
            phase: Parse.enum!(h.fetch("when", "task"), "#{path}.when", %w[task integration]),
            timeout_sec: Parse.int!(h.fetch("timeoutSec", 600), "#{path}.timeoutSec", min: 1),
            suite_argv: suite_argv)
      end

      # @return [void]
      # @raise [ParseError] for a gate that would install packages, run git or gh, or let npx install on its own
      def self.refuse_side_effects!(argv, path)
        tool = File.basename(argv[0], ".*").downcase
        raise ParseError, "#{path}.argv: a gate may not run #{tool} (no git or remote calls, I4)" if NEVER.include?(tool)
        if PACKAGE_MANAGERS.include?(tool) && argv[1..].any? { |a| INSTALL_WORDS.include?(a) }
          raise ParseError, "#{path}.argv: a gate may not install packages (I10); install them yourself first"
        end
        if ((tool == "npm" && argv[1] == "exec") || (tool == "bun" && argv[1] == "x")) && argv[2..].any? { |a| AUTO_INSTALL.include?(a) }
          raise ParseError, "#{path}.argv: #{argv[0]} #{argv[1]} with --yes/-y installs missing packages (I10)"
        end
        return unless %w[npx pnpx bunx].include?(tool) && argv[1..].any? { |a| AUTO_INSTALL.include?(a) }

        raise ParseError, "#{path}.argv: #{argv[0]} with --yes installs missing packages (I10)"
      end
      private_class_method :refuse_side_effects!
    end

    # A stack profile from config "stacks" (DESIGN.md 6). framework and docs stay raw hashes. dependency_dirs are
    # git-ignored folders (node_modules) mirrored from the repository into each worktree, so gates can run there.
    # fix_hints: [{"match" => text in a diagnostic, "hint" => what the fixer is told}]; review_notes: facts and
    # pitfalls of the stack for the reviewer and verifier. Both are config data, so lib/ stays stack-neutral.
    # setup: {dependency dir => argv} that creates the folder when it is missing (e.g. a generated client), offered as
    # a one-click fix in the app after the user sees the exact command; node_modules needs no entry (an install).
    # preview: argv of the project's dev server with a {port} placeholder (the app's Preview), or nil.
    # project: the one folder this stack is for (its checks were set up for it), or nil: any project with a detect file.
    Stack = Data.define(:name, :detect, :framework, :docs, :package_manager, :gates, :always_gates, :protected_paths,
                        :dependency_dirs, :fix_hints, :review_notes, :setup, :preview, :project) do
      # @param path [String] a project's top folder
      # @return [Boolean] whether this stack is for that one project
      def for_project?(path)
        !project.nil? && (File.expand_path(project) == File.expand_path(path) || File.identical?(project, path))
      rescue SystemCallError
        false
      end

      # @param root [String] a project's folder, or a run's copy of it
      # @return [Boolean] whether root has one of the detect files (a name, or a pattern such as "*.gemspec")
      def detected?(root)
        return false if project

        detect.any? { |f| f.match?(/[*?\[{]/) ? Dir.glob(f, base: root).any? : File.exist?(File.join(root, f)) }
      end
    end

    # Parsing for Stack.
    class Stack
      KEYS = %w[detect framework docs packageManager gates alwaysGates protectedPaths dependencyDirs fixHints reviewNotes setup preview project].freeze

      # @param name [String]
      # @param raw [Hash]
      # @return [Stack]
      # @raise [ParseError]
      def self.parse(name, raw)
        path = "stacks.#{name}"
        h = Parse.hash!(raw, path)
        Parse.known_keys!(h, KEYS, path)
        gates = Parse.hash!(h.fetch("gates", {}), "#{path}.gates").to_h do |g, spec|
          [g, Gate.parse(g, spec, "#{path}.gates.#{g}")]
        end
        always = Parse.strings!(h.fetch("alwaysGates", []), "#{path}.alwaysGates")
        always.each do |g|
          next if gates.key?(g)

          raise ParseError, "#{path}.alwaysGates: no gate named #{g.inspect}; " \
                            "a gate removed from gates must be removed from alwaysGates too"
        end
        new(name: name, detect: Parse.strings!(h.fetch("detect", []), "#{path}.detect").dup.freeze,
            framework: Parse.hash!(h.fetch("framework", {}), "#{path}.framework"),
            docs: Parse.hash!(h.fetch("docs", {}), "#{path}.docs"),
            package_manager: Parse.enum!(h.fetch("packageManager", "auto"), "#{path}.packageManager", %w[auto npm pnpm yarn bun]),
            gates: gates.freeze, always_gates: always.dup.freeze,
            protected_paths: protected_paths(h, path), dependency_dirs: dependency_dirs(h, path),
            fix_hints: fix_hints(h, path), review_notes: Parse.strings!(h.fetch("reviewNotes", []), "#{path}.reviewNotes").dup.freeze,
            setup: setup(h, path), preview: preview(h, path), project: project(h, path))
      end

      # @return [String, nil] an absolute folder
      # @raise [ParseError]
      def self.project(h, path)
        return nil if h["project"].nil?

        dir = Parse.str!(h["project"], "#{path}.project")
        raise ParseError, "#{path}.project: expected the project's full path" unless dir.start_with?("/") || dir.match?(%r{\A[A-Za-z]:[\\/]})

        dir
      end

      # @return [Array<String>, nil] the dev server's argv, with {port} where the port goes
      # @raise [ParseError] when it is not a list of strings with {port}
      def self.preview(h, path)
        return nil unless h.key?("preview") && !h["preview"].nil?

        argv = Parse.strings!(h["preview"], "#{path}.preview")
        raise ParseError, "#{path}.preview: expected the dev server's command with {port} where the port goes" unless argv.include?("{port}")

        argv.dup.freeze
      end

      # @return [Hash{String=>Array<String>}] for each dependency folder, the argv that creates it
      # @raise [ParseError] for a folder not in dependencyDirs, or an argv that is not a non-empty list of strings
      def self.setup(h, path)
        dirs = dependency_dirs(h, path)
        Parse.hash!(h.fetch("setup", {}), "#{path}.setup").to_h do |dir, argv|
          raise ParseError, "#{path}.setup.#{dir}: not one of dependencyDirs (#{dirs.join(", ")})" unless dirs.include?(dir)

          list = Parse.strings!(argv, "#{path}.setup.#{dir}")
          raise ParseError, "#{path}.setup.#{dir}: expected the command as a non-empty list of strings" if list.empty?

          [dir, list.dup.freeze]
        end.freeze
      end

      # @return [Array<Hash{String=>String}>]
      # @raise [ParseError]
      def self.fix_hints(h, path)
        raw = h.fetch("fixHints", [])
        Parse.fail!("#{path}.fixHints", "array", raw) unless raw.is_a?(Array)
        raw.each_with_index.map do |x, i|
          hint = Parse.hash!(x, "#{path}.fixHints[#{i}]")
          Parse.known_keys!(hint, %w[match hint], "#{path}.fixHints[#{i}]")
          { "match" => Parse.str!(hint["match"], "#{path}.fixHints[#{i}].match"),
            "hint" => Parse.str!(hint["hint"], "#{path}.fixHints[#{i}].hint") }.freeze
        end.freeze
      end

      # The configured protectedPaths plus every dependencyDirs folder: mirrored files are hard links into the
      # user's checkout, so nothing in the harness may write them (I11).
      # @return [Array<String>]
      def self.protected_paths(h, path)
        mirrored = dependency_dirs(h, path).flat_map { |d| [d, "#{d}/**"] }
        (Parse.strings!(h.fetch("protectedPaths", []), "#{path}.protectedPaths") + mirrored).uniq.freeze
      end

      # @return [Array<String>] plain folder names at the repository root
      # @raise [ParseError]
      def self.dependency_dirs(h, path)
        dirs = Parse.strings!(h.fetch("dependencyDirs", []), "#{path}.dependencyDirs")
        bad = dirs.find { |d| !d.match?(/\A[A-Za-z0-9_][A-Za-z0-9_.-]*\z/) || Ascii.same?(d, ".git") }
        raise ParseError, "#{path}.dependencyDirs: #{bad.inspect} must be a folder name at the repository root" if bad

        dirs.dup.freeze
      end
    end
  end
end
