# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "gate"

module Harness
  module Gates
    # Gate output to Diagnostics. Each parser: text, root -> Array<Diagnostic>. Output a parser cannot read
    # falls back to the last 60 lines as one diagnostic (DESIGN.md 6).
    module Parsers
      FALLBACK_LINES = 60

      # "src/a.ts(3,5): error TS2322: msg" (tsc), "src/app/(auth)/page.tsx(3,5): error TS2322: msg" and "src/a.astro:3:5 - error ts(2322): msg"
      TSC_LINE = /^\s*(?<file>(?:[A-Za-z]:)?[^\s:][^:]*?)(?:\((?<line>\d+),(?<col>\d+)\)|:(?<line2>\d+):(?<col2>\d+))\s*[:-]\s*
                  (?<sev>error|warning|hint)\s+(?<code>TS\d+|ts\(\d+\))?:?\s*(?<msg>.+)$/x
      # eslint "stylish": a file header line, then "  3:5  error  message  rule-id"
      ESLINT_ROW = /^\s+(?<line>\d+):(?<col>\d+)\s+(?<sev>error|warning)\s+(?<msg>.+?)(?:\s{2,}(?<rule>[@\w\/-]+))?\s*$/
      ESLINT_HEADER = %r{\A(?:[A-Za-z]:[\\/]|[/.~]|\S*[\\/]\S+|\S+\.[A-Za-z0-9]{1,8})\z}
      # vitest: " FAIL  |project| tests/unit/x.test.ts > suite > case 12ms" or suite-load errors
      VITEST_FAIL = /^\s*(?:FAIL|×|✗)\s+(?:\|[^|]+\|\s+)?(?<file>.+?\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s*(?:>|\[)\s*(?<name>.+?))?(?:\s+\d+(?:\.\d+)?\s?(?:ms|s))?\s*$/
      # playwright: "  1) [chromium] › tests/e2e/a.spec.ts:12:5 › page loads" or ASCII ">"
      PLAYWRIGHT_FAIL = /^\s*\d+\)\s+(?:\[[^\]]+\]\s+[›>]\s+)?(?<file>.+?):(?<line>\d+):(?<col>\d+)\s+[›>]\s+(?<name>.+?)\s*$/
      ASSERT_LINE = /^\s*(?:→\s*|AssertionError:|Error:|TypeError:|ReferenceError:|Expected:|Received:|Timeout\b|expected\b)/
      # jest: "  ● suite › case" / "FAIL src/a.test.ts"
      JEST_FAIL = /^\s*FAIL\s+(?<file>.+?\.(?:test|spec)\.[cm]?[jt]sx?)\s*$/
      JEST_CASE = /^\s*●\s+(?<name>.+?)\s*$/
      # minitest: "Class#method [test/a_test.rb:12]:"
      MINITEST_LOC = /^\s*(?<name>\S+#\S+)\s+\[(?<file>.+?):(?<line>\d+)\]:\s*$/
      # rspec: "rspec ./spec/a_spec.rb:12 # desc"
      RSPEC_FAIL = /^\s*rspec\s+(?<file>.+?_spec\.rb):(?<line>\d+)\s+#\s+(?<msg>.+?)\s*$/
      # pytest: "FAILED tests/test_a.py::test_fn - AssertionError: ..."
      PYTEST_FAIL = /^\s*FAILED\s+(?<file>.+?\.py)::(?<name>\S+)(?:\s+-\s+(?<msg>.+))?\s*$/
      # go test: "--- FAIL: TestFoo" / "    foo_test.go:12: msg"
      GO_LOC = /^\s+(?<file>[^\s:]+\.go):(?<line>\d+):\s*(?<msg>.+?)\s*$/
      GO_FAIL = /^\s*---\s+FAIL:\s+(?<name>\S+)/
      # cargo / rustc: "error[E0308]: msg\n --> src/main.rs:12:5" and "test foo ... FAILED"
      CARGO_ERR = /^(?<sev>error|warning)(?:\[(?<code>[A-Z]\d+)\])?:\s+(?<msg>.+?)\s*$/
      CARGO_LOC = /^\s*-->\s+(?<file>.+?):(?<line>\d+):(?<col>\d+)\s*$/
      CARGO_TEST_FAIL = /^test\s+(?<name>\S+)\s+\.\.\.\s+FAILED\s*$/
      # rubocop: "lib/a.rb:12:5: C: Style/Foo: msg"
      RUBOCOP_LINE = /^\s*(?<file>.+?):(?<line>\d+):(?<col>\d+):\s+(?<sev>[CWERF]):\s+(?:(?<code>[\w\/]+):\s+)?(?<msg>.+?)\s*$/
      # ruff: "app/a.py:12:5: E501 Line too long"
      RUFF_LINE = /^\s*(?<file>.+?):(?<line>\d+):(?<col>\d+):\s+(?<code>[A-Z]+\d+)\s+(?:\[\*\]\s+)?(?<msg>.+?)\s*$/
      # mypy: "app/a.py:12: error: msg  [code]" (with optional col)
      MYPY_LINE = /^\s*(?<file>.+?):(?<line>\d+)(?::(?<col>\d+))?:\s+(?<sev>error|warning|note):\s+(?<msg>.+?)(?:\s+\[(?<code>[^\]]+)\])?\s*$/
      # pyright: "  /path/a.py:12:5 - error: msg (reportFoo)"
      PYRIGHT_LINE = /^\s*(?<file>.+?):(?<line>\d+):(?<col>\d+)\s+-\s+(?<sev>error|warning|information):\s+(?<msg>.+?)(?:\s+\((?<code>report\w+)\))?\s*$/

      # @param name [String, nil] parser name from config
      # @param text [String] combined gate output
      # @param root [String] worktree root, to make paths relative
      # @return [Array<Diagnostic>] never empty for non-empty output
      def self.parse(name, text, root:)
        clean = text.gsub(/\e\[[0-9;]*[A-Za-z]/, "").gsub("\r\n", "\n").gsub("\r", "\n")
        found = case name
                when "tsc", "astro_check" then tsc(clean, root)
                when "eslint" then eslint(clean, root)
                when "vitest" then vitest(clean, root)
                when "playwright" then playwright(clean, root)
                when "jest" then jest(clean, root)
                when "minitest" then minitest(clean, root)
                when "rspec" then rspec(clean, root)
                when "pytest" then pytest(clean, root)
                when "go_test" then go_test(clean, root)
                when "cargo" then cargo(clean, root)
                when "rubocop" then rubocop(clean, root)
                when "ruff" then ruff(clean, root)
                when "mypy" then mypy(clean, root)
                when "pyright" then pyright(clean, root)
                else []
                end
        found.empty? ? fallback(clean) : found
      end

      # @return [Array<Diagnostic>]
      def self.fallback(text)
        tail = text.strip.lines.last(FALLBACK_LINES).join.strip
        return [] if tail.empty?

        [Diagnostic.new(file: nil, line: nil, col: nil, code: "output", message: tail, severity: "error")]
      end

      # @return [Array<Diagnostic>]
      def self.tsc(text, root)
        out = []
        cont = 0
        text.each_line do |l|
          if (m = l.match(TSC_LINE))
            out << Diagnostic.new(file: rel(m[:file], root), line: (m[:line] || m[:line2]).to_i, col: (m[:col] || m[:col2]).to_i,
                                  code: m[:code], message: m[:msg].strip, severity: m[:sev])
            cont = 0
          elsif !out.empty? && cont < 5 && l.match?(/\A {2,}\S/)
            last = out.last
            next if last.message.length > 600

            out[-1] = last.with(message: "#{last.message} #{l.strip}")
            cont += 1
          else
            cont = 5
          end
        end
        out
      end

      # @return [Array<Diagnostic>]
      def self.eslint(text, root)
        file = nil
        text.each_line.filter_map do |l|
          if (m = l.match(ESLINT_ROW))
            next unless file

            Diagnostic.new(file: file, line: m[:line].to_i, col: m[:col].to_i, code: m[:rule], message: m[:msg].strip,
                           severity: m[:sev])
          else
            stripped = l.strip
            if l.match?(/\A\S/) && !stripped.start_with?("✖", "Warning:", "Error:") && !stripped.end_with?(":") && stripped.match?(ESLINT_HEADER)
              file = rel(stripped, root)
            end
            nil
          end
        end
      end

      # @return [Array<Diagnostic>]
      def self.vitest(text, root)
        lines = text.lines
        out = []
        lines.each_with_index do |l, i|
          m = l.match(VITEST_FAIL) or next
          detail = assertion_after(lines, i)
          name = m[:name].to_s.sub(/\s*\]\s*\z/, "").strip
          msg = [name.empty? ? nil : name, detail].compact.join(" — ")
          out << Diagnostic.new(file: rel(m[:file], root), line: nil, col: nil, code: "test", message: msg, severity: "error")
        end
        out.uniq
      end

      # @return [Array<Diagnostic>]
      def self.playwright(text, root)
        lines = text.lines
        out = []
        lines.each_with_index do |l, i|
          m = l.match(PLAYWRIGHT_FAIL) or next
          detail = assertion_after(lines, i)
          msg = [m[:name].strip, detail].compact.join(" — ")
          out << Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col].to_i, code: "test",
                                message: msg, severity: "error")
        end
        out.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.jest(text, root)
        file = nil
        lines = text.lines
        out = []
        lines.each_with_index do |l, i|
          if (m = l.match(JEST_FAIL))
            file = rel(m[:file], root)
            out << Diagnostic.new(file: file, line: nil, col: nil, code: "test", message: assertion_after(lines, i) || "test suite failed", severity: "error")
          elsif (m = l.match(JEST_CASE))
            detail = assertion_after(lines, i)
            msg = [m[:name].strip, detail].compact.join(" — ")
            out << Diagnostic.new(file: file, line: nil, col: nil, code: "test", message: msg, severity: "error")
          end
        end
        out.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.minitest(text, root)
        lines = text.lines
        out = []
        lines.each_with_index do |l, i|
          m = l.match(MINITEST_LOC) or next
          msg = lines[(i + 1), 3].to_a.map(&:strip).reject(&:empty?).join(" ")
          out << Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: nil, code: "test",
                                message: [m[:name], msg.empty? ? nil : msg].compact.join(": "), severity: "error")
        end
        out.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.rspec(text, root)
        text.each_line.filter_map do |l|
          m = l.match(RSPEC_FAIL) or next
          Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: nil, code: "test", message: m[:msg].strip, severity: "error")
        end.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.pytest(text, root)
        text.each_line.filter_map do |l|
          m = l.match(PYTEST_FAIL) or next
          msg = [m[:name], m[:msg]&.strip].compact.join(": ")
          Diagnostic.new(file: rel(m[:file], root), line: nil, col: nil, code: "test", message: msg, severity: "error")
        end.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.go_test(text, root)
        out = []
        test_name = nil
        text.each_line do |l|
          if (m = l.match(GO_FAIL))
            test_name = m[:name]
            out << Diagnostic.new(file: nil, line: nil, col: nil, code: "test", message: "#{test_name} failed", severity: "error")
          elsif (m = l.match(GO_LOC))
            msg = test_name ? "#{test_name}: #{m[:msg].strip}" : m[:msg].strip
            out << Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: nil, code: "test", message: msg, severity: "error")
          end
        end
        out.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.cargo(text, root)
        pending = nil
        out = []
        text.each_line do |l|
          if (m = l.match(CARGO_ERR))
            pending = { sev: m[:sev] == "warning" ? "warning" : "error", code: m[:code] || "cargo", msg: m[:msg].strip }
          elsif pending && (m = l.match(CARGO_LOC))
            out << Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col].to_i, code: pending[:code],
                                  message: pending[:msg], severity: pending[:sev])
            pending = nil
          elsif (m = l.match(CARGO_TEST_FAIL))
            out << Diagnostic.new(file: nil, line: nil, col: nil, code: "test", message: "#{m[:name]} failed", severity: "error")
          end
        end
        out.uniq(&:key)
      end

      # @return [Array<Diagnostic>]
      def self.rubocop(text, root)
        text.each_line.filter_map do |l|
          m = l.match(RUBOCOP_LINE) or next
          sev = %w[E F].include?(m[:sev]) ? "error" : "warning"
          Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col].to_i, code: m[:code] || m[:sev],
                         message: m[:msg].strip, severity: sev)
        end
      end

      # @return [Array<Diagnostic>]
      def self.ruff(text, root)
        text.each_line.filter_map do |l|
          m = l.match(RUFF_LINE) or next
          Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col].to_i, code: m[:code],
                         message: m[:msg].strip, severity: "error")
        end
      end

      # @return [Array<Diagnostic>]
      def self.mypy(text, root)
        text.each_line.filter_map do |l|
          m = l.match(MYPY_LINE) or next
          next if m[:sev] == "note"

          Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col]&.to_i, code: m[:code] || "mypy",
                         message: m[:msg].strip, severity: m[:sev])
        end
      end

      # @return [Array<Diagnostic>]
      def self.pyright(text, root)
        text.each_line.filter_map do |l|
          m = l.match(PYRIGHT_LINE) or next
          sev = m[:sev] == "information" ? "hint" : m[:sev]
          Diagnostic.new(file: rel(m[:file], root), line: m[:line].to_i, col: m[:col].to_i, code: m[:code] || "pyright",
                         message: m[:msg].strip, severity: sev)
        end
      end

      # @return [String, nil] first nearby assertion/error line after a test failure header
      def self.assertion_after(lines, index)
        lines[(index + 1), 6].to_a.each do |next_line|
          break if next_line.match?(VITEST_FAIL) || next_line.match?(PLAYWRIGHT_FAIL) || next_line.match?(JEST_CASE)

          return next_line.strip[0, 240] if next_line.match?(ASSERT_LINE)
        end
        nil
      end

      # @return [String] path relative to root, "/" separators
      def self.rel(path, root)
        p = path.strip.tr("\\", "/")
        r = root.tr("\\", "/").chomp("/")
        p = p[(r.length + 1)..] if p.downcase.start_with?("#{r.downcase}/")
        p.delete_prefix("./")
      end
      private_class_method :fallback, :tsc, :eslint, :vitest, :playwright, :jest, :minitest, :rspec, :pytest,
                           :go_test, :cargo, :rubocop, :ruff, :mypy, :pyright, :assertion_after, :rel
    end
  end
end
