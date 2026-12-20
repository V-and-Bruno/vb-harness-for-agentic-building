# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "net/http"
require "uri"
require_relative "../errors"
require_relative "../log"
require_relative "http"
require_relative "probe"
require_relative "wire"

module Harness
  module Model
    # Streaming chat completions for the app's Chat mode (DESIGN.md 11.3): text and thinking arrive as separate
    # pieces, whether the server sends reasoning in its own field or inline in <think> tags. The caller can stop a
    # stream between pieces.
    class Stream
      # Tool calls in one reply, and characters of one call's arguments: more is a model gone wrong.
      MAX_CALLS = 16
      MAX_ARGUMENTS = 20_000
      THINK_OPEN = "<think>"
      THINK_CLOSE = "</think>"
      THINK_OPEN_RE = /<think>/i
      THINK_CLOSE_RE = %r{</think>}i

      # One piece of a reply. kind: "text" or "thinking".
      Piece = Data.define(:kind, :text)

      # @param env [Hash{String=>String}] for the profile's apiKeyEnv (I12)
      # @param open_timeout [Numeric]
      # @param http [Http, nil] optional HTTP helper for persistent connections
      def initialize(env: ENV, open_timeout: 5, http: nil)
        @env = env
        @open_timeout = open_timeout
        @http = http || Http.new(open_timeout: open_timeout)
      end

      # @param profile [Profile]
      # @param model [String] the model id to ask for
      # @param messages [Array<Hash>] chat messages
      # @param max_tokens [Integer]
      # @param stop [#call] returns true when the user pressed Stop
      # @param thinking_off [String, nil] a probed thinking control to turn thinking off with, or nil to leave it
      # @param tools [Array<Hash>, nil] tool definitions the model may call
      # @param tool_choice [String, nil] "none" when tools are listed only because earlier messages used them
      # @param calls [Array<Hash>] filled with the tool calls the model made: {"id", "name", "arguments" (JSON text)}
      # @yieldparam piece [Piece]
      # @return [String] why it ended: "stop", "length", "stopped" (by the user) or another finish reason
      # @raise [ModelUnavailableError] when the server cannot be reached or answers with an error
      def call(profile:, model:, messages:, max_tokens:, stop: -> { false }, thinking_off: nil, tools: nil, tool_choice: nil, calls: [], &on_piece)
        uri = URI("#{profile.base_url}/chat/completions")
        body = { "model" => model, "messages" => messages, "stream" => true, "max_tokens" => max_tokens }
        body["temperature"] = profile.temperature unless profile.temperature.nil?
        body = Wire.thinking_off(body, thinking_off) if thinking_off
        body["tools"] = tools if tools
        body["tool_choice"] = tool_choice if tools && tool_choice
        parts = {}
        req = Net::HTTP::Post.new(uri)
        req["Content-Type"] = "application/json"
        Probe.headers(profile, @env).each { |k, v| req[k] = v }
        req.body = JSON.generate(body)
        finish = nil
        stopped = false
        splitter = InlineThinking.new
        @http.with_connection(uri, read_timeout: profile.timeout_sec, write_timeout: profile.timeout_sec) do |http|
          http.request(req) do |res|
            unless res.code.to_i.between?(200, 299)
              raw = res.body.to_s.dup.force_encoding(Encoding::UTF_8).scrub
              err = Http::Response.new(status: res.code.to_i, body: raw, json: parse_json(raw)).error_text
              raise ModelUnavailableError, "HTTP #{res.code}: #{Log.redact(err)[0, 300]}"
            end

            buffer = (+"").b
            res.read_body do |chunk|
              if stop.call
                stopped = true
                http.finish if http.started?
                return "stopped"
              end

              buffer << chunk.b
              while (nl = buffer.index("\n"))
                raw_line = buffer.slice!(0..nl)
                finish = process_line(raw_line, splitter, finish, parts, &on_piece)
              end
            end
            finish = process_line(buffer, splitter, finish, parts, &on_piece) unless stopped || buffer.empty?
          end
        end
        splitter.flush.each { |p| on_piece.call(p) } unless stopped
        truncated = parts.values.any? { |c| c["truncated"] }
        calls.concat(parts.sort.map { |_, c| c.except("truncated") }.reject { |c| c["name"].empty? })
        return "length" if truncated

        finish || "stop"
      rescue *Http.network_errors => e
        raise ModelUnavailableError, "streaming from #{profile.base_url} failed (#{e.class.name.split('::').last})"
      end

      private

      # @return [String, nil]
      def process_line(raw_line, splitter, finish, parts, &on_piece)
        line = raw_line.dup.force_encoding(Encoding::UTF_8).scrub.strip
        return finish unless line.start_with?("data:")

        data = line.delete_prefix("data:").strip
        return finish || "stop" if data == "[DONE]"

        emit(data, splitter, finish, parts, &on_piece)
      end

      # @return [String, nil] the finish reason, once known
      def emit(data, splitter, finish, parts, &on_piece)
        event = JSON.parse(data)
        if event.is_a?(Hash) && event["error"]
          err = event["error"]
          msg = err.is_a?(Hash) ? err["message"] : err
          raise ModelUnavailableError, "stream error: #{Log.redact(msg.to_s)[0, 300]}"
        end
        choice = event.is_a?(Hash) ? Array(event["choices"]).first : nil
        return finish unless choice.is_a?(Hash)

        delta = choice["delta"].is_a?(Hash) ? choice["delta"] : {}
        reasoning = [delta["reasoning_content"], delta["reasoning"]].find { |r| r.is_a?(String) && !r.empty? }
        on_piece.call(Piece.new(kind: "thinking", text: reasoning)) if reasoning
        splitter.feed(delta["content"]).each { |p| on_piece.call(p) } if delta["content"].is_a?(String)
        Array(delta["tool_calls"]).each { |c| gather(parts, c) if c.is_a?(Hash) }
        choice["finish_reason"] || finish
      rescue JSON::ParserError
        finish
      end

      # A tool call arrives in pieces: its name and id first, then its arguments a little at a time.
      # @return [void]
      def gather(parts, piece)
        index = if piece["index"].is_a?(Integer)
                  piece["index"]
                elsif piece["id"].is_a?(String) && !piece["id"].empty?
                  parts.find { |_, c| c["id"] == piece["id"] }&.first || (parts.empty? ? 0 : parts.keys.max + 1)
                else
                  parts.empty? ? 0 : parts.keys.max
                end
        return unless parts.key?(index) || parts.size < MAX_CALLS

        call = parts[index] ||= { "id" => +"", "name" => +"", "arguments" => +"", "truncated" => false }
        call["id"] << piece["id"] if piece["id"].is_a?(String) && call["id"].empty?
        fn = piece["function"].is_a?(Hash) ? piece["function"] : {}
        call["name"] << fn["name"] if fn["name"].is_a?(String) && call["name"].size < 200
        return unless fn["arguments"].is_a?(String) && !fn["arguments"].empty?

        remaining = MAX_ARGUMENTS - call["arguments"].size
        if remaining <= 0 || fn["arguments"].size > remaining
          call["truncated"] = true
        else
          call["arguments"] << fn["arguments"]
        end
      end

      # @return [Object, nil]
      def parse_json(body)
        JSON.parse(body)
      rescue JSON::ParserError
        nil
      end

      # Splits streamed content at <think> and </think> (case-insensitive), which may arrive cut across pieces.
      class InlineThinking
        def initialize
          @inside = false
          @pending = +""
        end

        # @param text [String]
        # @return [Array<Piece>]
        def feed(text)
          @pending << text
          out = []
          loop do
            if @inside
              if (m = @pending.match(THINK_CLOSE_RE))
                out << Piece.new(kind: "thinking", text: @pending[0...m.begin(0)]) if m.begin(0).positive?
                @pending = @pending[m.end(0)..]
                @inside = false
                next
              end
              keep = partial_tag(THINK_CLOSE)
            else
              open_m = @pending.match(THINK_OPEN_RE)
              close_m = @pending.match(THINK_CLOSE_RE)
              if close_m && (open_m.nil? || close_m.begin(0) < open_m.begin(0))
                out << Piece.new(kind: "thinking", text: @pending[0...close_m.begin(0)]) if close_m.begin(0).positive?
                @pending = @pending[close_m.end(0)..]
                next
              elsif open_m
                out << Piece.new(kind: "text", text: @pending[0...open_m.begin(0)]) if open_m.begin(0).positive?
                @pending = @pending[open_m.end(0)..]
                @inside = true
                next
              end
              keep = [partial_tag(THINK_OPEN), partial_tag(THINK_CLOSE)].max
            end
            emit = @pending[0...(@pending.size - keep)]
            out << Piece.new(kind: kind, text: emit) unless emit.empty?
            @pending = @pending[(@pending.size - keep)..]
            break
          end
          out
        end

        # Emit any buffered tail at the end of a stream.
        # @return [Array<Piece>]
        def flush
          return [] if @pending.empty?

          out = [Piece.new(kind: kind, text: @pending)]
          @pending = +""
          out
        end

        private

        def kind = @inside ? "thinking" : "text"

        # Length of a suffix that could be the start of tag (case-insensitive).
        def partial_tag(tag)
          tail = @pending.downcase
          (1...tag.size).reverse_each.find { |n| tail.end_with?(tag[0, n]) } || 0
        end
      end
    end
  end
end
