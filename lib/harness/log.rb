# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "fileutils"
require "time"
require_relative "state/records"

module Harness
  # Append-only action log at logs/YYYY-MM-DD.log (local date), one line per action
  # (port of REVIEWER src/log.js):
  #   <UTC ISO time> run=<id> task=<id> action=<what> outcome=<result> detail="<short text>"
  # Details are single-line, capped and token-scrubbed, so a diff or a credential cannot land in a log.
  class Log
    TOKEN_PATTERNS = [
      /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
      /\b(?:Bearer|token)\s+[A-Za-z0-9._+\/=-]{16,}/i,
      /\bsk[-_][A-Za-z0-9_-]{16,}\b/,
      /\bfigd_[A-Za-z0-9_-]{16,}\b/,
      /\bhf_[A-Za-z0-9]{16,}\b/,
      /\bnpm_[A-Za-z0-9]{16,}\b/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bxox[bpars]-[A-Za-z0-9-]{10,}\b/
    ].freeze
    MAX_DETAIL = 400

    # @param text [Object]
    # @return [String] text with token-shaped substrings replaced by [REDACTED]
    def self.redact(text)
      s = text.to_s.dup.force_encoding(Encoding::UTF_8).scrub
      TOKEN_PATTERNS.reduce(s) { |acc, re| acc.gsub(re, "[REDACTED]") }
    end

    # @param dir [String] log directory, created on first write
    # @param clock [#call] returns the current Time
    # @param echo [IO, nil] also print each line here (the CLI passes $stderr)
    def initialize(dir:, clock: -> { Time.now }, echo: nil)
      @dir = dir
      @clock = clock
      @echo = echo
      @mutex = Mutex.new
      @dir_ready = false
    end

    # @param action [String]
    # @param outcome [String]
    # @param detail [String]
    # @param run [String]
    # @param task [String]
    # @return [String] the line written
    def write(action:, outcome:, detail: "", run: "-", task: "-")
      t = @clock.call
      clean = self.class.redact(detail).gsub(/[\r\n\t]+/, " ")[0, MAX_DETAIL].tr('"', "'")
      line = "#{t.utc.iso8601(3)} run=#{safe_field(run)} task=#{safe_field(task)} action=#{safe_field(action)} outcome=#{safe_field(outcome)}"
      line += " detail=\"#{clean}\"" unless clean.empty?
      @mutex.synchronize do
        unless @dir_ready
          FileUtils.mkdir_p(@dir)
          @dir_ready = true
        end
        path = File.join(@dir, "#{t.strftime('%Y-%m-%d')}.log")
        begin
          State.sharing_safe { File.write(path, "#{line}\n", mode: "a", encoding: "UTF-8") }
        rescue Errno::ENOENT
          FileUtils.mkdir_p(@dir)
          State.sharing_safe { File.write(path, "#{line}\n", mode: "a", encoding: "UTF-8") }
        end
        @echo&.puts(line)
      end
      line
    end

    private

    # @return [String]
    def safe_field(val)
      self.class.redact(val).gsub(/[\s"']+/, "_")
    end
  end
end
