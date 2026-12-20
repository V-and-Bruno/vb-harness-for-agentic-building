# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"

module Harness
  module Gates
    # The checks a project already has, as a stack for config.json: for projects no configured stack matches. It reads
    # a few well-known files (package.json, Gemfile, pyproject.toml, go.mod, Cargo.toml, Makefile) and builds fixed
    # argv from them. Nothing is run, installed or written here. The app shows the exact commands and writes the stack
    # only after the user confirms, so a run still runs only commands from config (I3). A project with no checks gets
    # no suggestion: there would be nothing to prove a change with (I7).
    module Suggest
      # label: the kind of project, for people; stack: the raw config hash (see Gates::Stack), without "project".
      Found = Data.define(:label, :stack)

      MAX_FILE = 512 * 1024
      PROTECTED = [".git/**", ".github/**", ".env*", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock",
                   "Gemfile.lock", "poetry.lock", "uv.lock", "go.sum", "Cargo.lock"].freeze
      # package.json scripts that check, by gate, in the order they are looked for. Never a script that watches.
      SCRIPTS = { "typecheck" => %w[typecheck type-check check-types check:types], "lint" => %w[lint], "check" => %w[check],
                  "unit" => %w[test:unit test], "build" => %w[build] }.freeze
      WATCHES = /--watch(?!=false|All=false)|\s-w\b|\bnodemon\b/
      # What npm init writes when there are no tests.
      NO_TESTS = /no test specified/
      LOCKFILES = { "pnpm-lock.yaml" => "pnpm", "yarn.lock" => "yarn", "bun.lock" => "bun", "bun.lockb" => "bun" }.freeze
      # Loads the given test files, or all test/**/*_test.rb when {tests} is empty.
      RUBY_TESTS = "files = ARGV.empty? ? Dir.glob('test/**/*_test.rb') : ARGV.grep(/_test\\.rb\\z/); files.each { |f| require File.expand_path(f) }"
      MAKE_TARGETS = %w[check test].freeze
      SCRIPT_PARSERS = [
        [/\bastro\s+check\b/i, "astro_check"],
        [/\btsc\b/i, "tsc"],
        [/\beslint\b/i, "eslint"],
        [/\bvitest\b/i, "vitest"],
        [/\bplaywright\b/i, "playwright"],
        [/\bjest\b/i, "jest"]
      ].freeze

      # @param root [String] the project's top folder
      # @param windows [Boolean] whether commands will run on Windows (the Python command differs)
      # @return [Found, nil] nil when the project has no checks this knows
      def self.for(root, windows: Gem.win_platform?)
        parts = [node(root), ruby(root), python(root, windows), go(root), rust(root)].compact
        parts = [make(root)].compact if parts.empty?
        return nil if parts.empty?

        gates = parts.each_with_object({}) do |part, out|
          part[:gates].each { |name, gate| out[out.key?(name) ? "#{part[:label].downcase}-#{name}" : name] = gate }
        end
        labels = parts.map { |p| p[:label] }
        stack = { "framework" => { "name" => labels.first }, "dependencyDirs" => parts.flat_map { |p| p[:dirs] || [] },
                  "gates" => gates, "alwaysGates" => gates.reject { |_, g| g["when"] == "integration" }.keys, "protectedPaths" => PROTECTED }
        preview = parts.filter_map { |p| p[:preview] }.first
        stack["preview"] = preview if preview
        Found.new(label: labels.join(" and "), stack: stack)
      end

      # @param stack [Hash] a raw stack
      # @return [Array<String>] one line per check, "name: command", for the confirm dialog
      def self.lines(stack)
        stack["gates"].map { |name, g| "#{name}: #{g['argv'].map { |a| a.match?(/[\s*?()|;&]/) ? "\"#{a}\"" : a }.join(' ')}" }
      end

      # @return [Hash, nil]
      def self.node(root)
        pkg = json(root, "package.json") or return nil
        scripts = pkg["scripts"].is_a?(Hash) ? pkg["scripts"] : {}
        manager = LOCKFILES.find { |f, _| file?(root, f) }&.last || "npm"
        gates = {}
        SCRIPTS.each do |gate, names|
          name = names.find { |n| scripts[n].is_a?(String) && !scripts[n].match?(WATCHES) && !scripts[n].match?(NO_TESTS) }
          next unless name

          script = scripts[name]
          parser = infer_parser(script)
          spec = { "argv" => [manager, "run", name], "scope" => "project", "costRank" => gates.size + 2 }
          spec["parser"] = parser if parser
          if gate == "unit" && script.match?(/\b(?:vitest|playwright|jest)\b/i) && !script.match?(/[;&|]/)
            spec["scope"] = "tests"
            spec["argv"] += manager == "npm" ? ["--", "{tests}"] : ["{tests}"]
          end
          spec.merge!("when" => "integration", "costRank" => 8) if gate == "build"
          gates[gate] = spec
        end
        if !gates.key?("typecheck") && !gates.key?("check") && file?(root, "tsconfig.json") && dependency?(pkg, "typescript")
          gates["typecheck"] = { "argv" => tsc_argv(manager), "scope" => "project", "parser" => "tsc", "costRank" => 2 }
        end
        return nil if gates.empty?

        installs = %w[dependencies devDependencies].any? { |k| pkg[k].is_a?(Hash) && !pkg[k].empty? }
        preview = scripts["dev"].is_a?(String) ? [manager, "run", "dev", "--", "--port", "{port}"] : nil
        { label: dependency?(pkg, "typescript") ? "TypeScript" : "JavaScript", gates: gates, dirs: installs ? ["node_modules"] : [], preview: preview }
      end

      # @return [Hash, nil]
      def self.ruby(root)
        return nil unless file?(root, "Gemfile") || file?(root, "Rakefile") || Dir.glob("*.gemspec", base: root).any? || ruby_script?(root, "bin/check")

        bundled = file?(root, "Gemfile.lock") ? %w[bundle exec] : []
        gemfile = read(root, "Gemfile").to_s
        gates = {}
        gates["check"] = { "argv" => %w[ruby bin/check], "scope" => "project", "costRank" => 6, "timeoutSec" => 1800 } if ruby_script?(root, "bin/check")
        if Dir.glob("test/**/*_test.rb", base: root).any?
          gates["unit"] = { "argv" => [*bundled, "ruby", "-Ilib", "-Itest", "-e", RUBY_TESTS, "{tests}"], "scope" => "tests",
                            "parser" => "minitest", "costRank" => 2 }
          gates["test"] = { "argv" => [*bundled, "rake", "test"], "scope" => "project", "parser" => "minitest", "costRank" => 5 } if gates["check"].nil? && file?(root, "Rakefile")
        end
        if Dir.glob("spec/**/*_spec.rb", base: root).any?
          gates["spec"] = { "argv" => [*bundled, "rspec", "{tests}"], "scope" => "tests", "parser" => "rspec", "costRank" => 5 }
        end
        if gemfile.match?(/\brubocop\b/) || file?(root, ".rubocop.yml")
          gates["lint"] = { "argv" => [*bundled, "rubocop"], "scope" => "project", "parser" => "rubocop", "blocking" => false, "costRank" => 3 }
        end
        return nil unless gates.any? { |_, g| %w[project tests].include?(g["scope"]) }

        { label: "Ruby", gates: gates }
      end

      # @return [Hash, nil]
      def self.python(root, windows)
        meta = %w[pyproject.toml setup.cfg requirements.txt requirements-dev.txt pytest.ini tox.ini].map { |f| read(root, f).to_s }.join("\n")
        return nil if meta.empty? && !file?(root, "setup.py")

        command = python_command(root, windows)
        gates = {}
        tests = Dir.glob("{tests,test}/**/{test_*,*_test}.py", base: root)
        root_tests = Dir.glob("{test_*,*_test}.py", base: root)
        if !tests.empty? || !root_tests.empty?
          if meta.match?(/\bpytest\b/)
            gates["test"] = { "argv" => [command, "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", "{tests}"],
                              "scope" => "tests", "parser" => "pytest", "costRank" => 5 }
          else
            dirs = tests.map { |t| t.split("/").first }.uniq
            runner = ["unittest", "discover", *(dirs.size == 1 ? ["-s", dirs.first] : [])]
            gates["test"] = { "argv" => [command, "-B", "-m", *runner], "scope" => "project", "costRank" => 5 }
          end
        end
        if meta.match?(/\bruff\b/) || file?(root, "ruff.toml") || file?(root, ".ruff.toml")
          gates["lint"] = { "argv" => [command, "-B", "-m", "ruff", "check", "."], "scope" => "project",
                            "parser" => "ruff", "blocking" => false, "costRank" => 2 }
        end
        if meta.match?(/\bmypy\b/) || file?(root, "mypy.ini") || file?(root, ".mypy.ini")
          gates["typecheck"] = { "argv" => [command, "-B", "-m", "mypy", "."], "scope" => "project",
                                 "parser" => "mypy", "costRank" => 3 }
        elsif meta.match?(/\bpyright\b/) || file?(root, "pyrightconfig.json")
          gates["typecheck"] = { "argv" => [command, "-B", "-m", "pyright"], "scope" => "project",
                                 "parser" => "pyright", "costRank" => 3 }
        end
        return nil if gates.empty?

        { label: "Python", gates: gates }
      end

      # @return [Hash, nil]
      def self.go(root)
        return nil unless file?(root, "go.mod")

        gates = { "vet" => { "argv" => %w[go vet -mod=readonly ./...], "scope" => "project", "costRank" => 2 },
                  "test" => { "argv" => %w[go test -mod=readonly ./...], "scope" => "project", "parser" => "go_test", "costRank" => 5 } }
        if file?(root, ".golangci.yml") || file?(root, ".golangci.yaml")
          gates["lint"] = { "argv" => %w[golangci-lint run], "scope" => "project", "blocking" => false, "costRank" => 3 }
        end
        { label: "Go", gates: gates }
      end

      # @return [Hash, nil]
      def self.rust(root)
        return nil unless file?(root, "Cargo.toml")

        gates = { "check" => { "argv" => %w[cargo check --offline], "scope" => "project", "parser" => "cargo", "costRank" => 2 },
                  "clippy" => { "argv" => %w[cargo clippy --offline -- -D warnings], "scope" => "project", "parser" => "cargo",
                                "blocking" => false, "costRank" => 3 },
                  "test" => { "argv" => %w[cargo test --offline], "scope" => "project", "parser" => "cargo", "costRank" => 5 } }
        { label: "Rust", gates: gates }
      end

      # @return [Hash, nil]
      def self.make(root)
        text = read(root, "Makefile") or return nil
        target = MAKE_TARGETS.find { |t| text.match?(/^#{t}\s*:(?!=)/) } or return nil
        { label: "Make", gates: { target => { "argv" => ["make", target], "scope" => "project", "costRank" => 5 } } }
      end

      # @return [Boolean]
      def self.dependency?(pkg, name) = %w[dependencies devDependencies].any? { |k| pkg[k].is_a?(Hash) && pkg[k].key?(name) }

      # @return [Boolean] an executable-style Ruby script at rel
      def self.ruby_script?(root, rel) = read(root, rel).to_s.lines.first.to_s.match?(/\A#!.*\bruby\b/)

      # @return [Boolean]
      def self.file?(root, rel) = File.file?(File.join(root, rel))

      # @return [String, nil] a file's text, or nil when it is missing, too large or unreadable
      def self.read(root, rel)
        full = File.join(root, rel)
        return nil unless File.file?(full) && File.size(full) <= MAX_FILE

        File.binread(full).force_encoding(Encoding::UTF_8).scrub
      rescue SystemCallError
        nil
      end

      # @return [String, nil]
      def self.infer_parser(script)
        SCRIPT_PARSERS.find { |re, _| script.match?(re) }&.last
      end

      # @return [Array<String>]
      def self.tsc_argv(manager)
        case manager
        when "pnpm" then ["pnpm", "exec", "tsc", "--noEmit"]
        when "yarn" then %w[yarn tsc --noEmit]
        when "bun" then %w[bun x tsc --noEmit]
        else %w[npx --offline --no -- tsc --noEmit]
        end
      end

      # @return [String]
      def self.python_command(root, windows)
        %w[.venv venv].each do |dir|
          rel = windows ? "#{dir}/Scripts/python.exe" : "#{dir}/bin/python"
          return rel if file?(root, rel)
        end
        windows ? "python" : "python3"
      end

      # @return [Hash, nil]
      def self.json(root, rel)
        data = JSON.parse(read(root, rel).to_s)
        data.is_a?(Hash) ? data : nil
      rescue JSON::ParserError
        nil
      end
      private_class_method :node, :ruby, :python, :go, :rust, :make, :dependency?, :ruby_script?, :file?, :read, :json,
                           :infer_parser, :tsc_argv, :python_command
    end
  end
end
