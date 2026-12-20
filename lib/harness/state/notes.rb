# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "fileutils"
require "json"
require "time"
require_relative "../errors"

module Harness
  module State
    # Notes from the user to a running agent-mode run, in runs/<runId>/notes.jsonl: steering ("use the existing
    # Button component") and answers to an agent's question. Written by `harness steer` and the app, read by the
    # run between agent turns. A note is the user's own words, so the agent sees it as an instruction, not as
    # untrusted data.
    class Notes
      MAX_CHARS = 4000

      # @param dir [String] the run's folder
      def initialize(dir)
        @path = File.join(dir, "notes.jsonl")
      end

      # @param text [String]
      # @param clock [#call]
      # @return [Integer] the note's number
      # @raise [ParseError] for an empty note
      def add(text, clock: -> { Time.now })
        text = text.to_s.strip
        raise ParseError, "the note is empty" if text.empty?

        FileUtils.mkdir_p(File.dirname(@path))
        # Numbered under the lock, so two notes sent at once (the app and harness steer) never share a number.
        File.open(@path, File::RDWR | File::CREAT | File::BINARY) do |f|
          f.flock(File::LOCK_EX)
          f.rewind
          max_seq = 0
          last_byte = nil
          f.each_line do |line|
            last_byte = line.getbyte(-1)
            parsed = begin
              JSON.parse(line.force_encoding(Encoding::UTF_8).scrub)
            rescue JSON::ParserError, ArgumentError
              nil
            end
            s = parsed.is_a?(Hash) ? parsed["seq"] : nil
            max_seq = s if s.is_a?(Integer) && s > max_seq
          end
          seq = max_seq + 1
          f.seek(0, IO::SEEK_END)
          f.write("\n") if last_byte && last_byte != 10
          line = "#{JSON.generate({ 'seq' => seq, 'at' => clock.call.utc.iso8601, 'text' => text[0, MAX_CHARS] })}\n"
          f.write(line.b)
          f.flush
          seq
        end
      end

      # @param after [Integer] notes with a higher number only
      # @return [Array<Hash>] {"seq", "at", "text"}
      def read(after: 0)
        return [] unless File.file?(@path)

        File.open(@path, "rb") do |f|
          f.flock(File::LOCK_SH)
          f.each_line.filter_map do |line|
            note = JSON.parse(line.force_encoding(Encoding::UTF_8).scrub)
            note if note.is_a?(Hash) && note["seq"].to_i > after
          rescue JSON::ParserError, ArgumentError
            nil
          end
        end
      end
    end
  end
end
