# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"

module Harness
  module Model
    # Request and reply details shared by the probe and the client. Nothing here depends on which model
    # answers: each thinking control is a generic request parameter, chosen by the probe or the profile.
    module Wire
      # Request fields that turn thinking off, per control.
      THINKING_OFF = {
        "chat_template_kwargs" => { "chat_template_kwargs" => { "enable_thinking" => false } },
        "reasoning_effort" => { "reasoning_effort" => "none" },
        "budget" => { "thinking_budget_tokens" => 0 },
        "none" => {}
      }.freeze
      THINKING_KEYS = %w[chat_template_kwargs reasoning_effort thinking_budget_tokens].freeze
      # Request fields that make a server continue a final assistant message instead of starting a new reply, per
      # continuation mode. "prefill" servers do it when the last message is the assistant's; "none" cannot.
      CONTINUE = {
        "prefill" => {},
        "continue_final_message" => { "continue_final_message" => true, "add_generation_prompt" => false },
        "none" => nil
      }.freeze
      THINK_BLOCK = %r{<think>.*?</think>}im
      THINK_OPEN_RE = /<think>/i
      THINK_CLOSE_RE = %r{</think>}i
      # A Markdown code fence (three backticks, written as \x60 so lib/ has no backtick characters, I3).
      CODE_FENCE = /\x60{3}([^\r\n]*)\r?\n(.*?)\r?\n?\x60{3}/m

      module_function

      # Fields for a normal request: thinking as the profile configures it.
      # @param thinking [Thinking] the profile's thinking settings
      # @param control [String] the effective control (profile value, or the probe's when "probe")
      # @return [Hash]
      def thinking_on(thinking, control)
        case control
        when "reasoning_effort" then { "reasoning_effort" => thinking.effort }
        when "budget" then thinking.budget_tokens ? { "thinking_budget_tokens" => thinking.budget_tokens } : {}
        else {}
        end
      end

      # @param body [Hash] a request body
      # @param control [String]
      # @return [Hash] the body with thinking turned off through control
      def thinking_off(body, control)
        body.except(*THINKING_KEYS).merge(THINKING_OFF.fetch(control, {}))
      end

      # A request that asks the model to go on with a reply it started: the partial reply becomes the last message,
      # as the assistant's, and thinking is off, since the model had finished thinking before it began answering.
      # The response format is dropped: a grammar would start again at its root instead of mid-answer.
      # @param body [Hash] the request that was cut off
      # @param partial [String] the answer so far
      # @param mode [String] a key of CONTINUE other than "none"
      # @param control [String] the thinking control
      # @return [Hash]
      def continuation(body, partial, mode, control)
        messages = [*body["messages"], { "role" => "assistant", "content" => partial }]
        thinking_off(body.except("response_format", "tools", "tool_choice"), control).merge("messages" => messages).merge(CONTINUE.fetch(mode))
      end

      # The answer part of a reply's content, with think blocks removed and its end kept exactly as sent, so a
      # continuation joins it without losing or adding a space.
      # @param content [String, nil]
      # @return [String]
      def raw_answer(content)
        text = strip_closed_thinking(content.to_s).first
        open = text.index(THINK_OPEN_RE)
        (open ? text[0...open] : text).lstrip
      end

      # Separate inline reasoning from the answer. Valid JSON replies are left untouched so literal
      # "<think>"/"</think>" substrings inside JSON strings are preserved.
      # @param content [String, nil]
      # @return [Array(String, String, Boolean)] answer, reasoning text, true if a think block never closed
      def split_thinking(content)
        text = content.to_s
        return [text.strip, "", false] unless text.match?(THINK_OPEN_RE) || text.match?(THINK_CLOSE_RE)
        return [text.strip, "", false] if json_value?(text.strip)

        answer, reasoning = strip_closed_thinking(text)
        open = answer.index(THINK_OPEN_RE)
        if open
          parts = reasoning + [answer[open..]]
          return [answer[0...open].strip, parts.join("\n"), true]
        end

        [answer.strip, reasoning.join("\n"), false]
      end

      # Remove closed <think>...</think> blocks and unmatched </think> pre-opened blocks (case-insensitive).
      # @param text [String]
      # @return [Array(String, Array<String>)] remaining text and removed reasoning segments
      def strip_closed_thinking(text)
        reasoning = text.scan(THINK_BLOCK)
        answer = text.gsub(THINK_BLOCK, "")
        while (close_m = answer.match(THINK_CLOSE_RE))
          open_idx = answer.index(THINK_OPEN_RE)
          break unless open_idx.nil? || close_m.begin(0) < open_idx

          reasoning << answer[0...close_m.end(0)]
          answer = answer[close_m.end(0)..]
        end
        [answer, reasoning]
      end

      # Parse JSON from a reply that may be wrapped in a code fence or surrounded by prose.
      # @param text [String]
      # @return [Object]
      # @raise [JSON::ParserError]
      def extract_json(text)
        orig = text.to_s.strip
        first_err = nil
        begin
          return JSON.parse(orig)
        rescue JSON::ParserError => e
          first_err = e
        end

        fences = orig.scan(CODE_FENCE)
        preferred, others = fences.partition { |lang, _| lang.strip.match?(/\Ajson\b/i) }
        candidates = (preferred + others).map { |_, body| body.strip }.reject(&:empty?)
        candidates.each do |cand|
          return JSON.parse(cand)
        rescue JSON::ParserError
          next
        end
        candidates.each do |cand|
          repaired = repair_json(cand)
          next if repaired == cand

          return JSON.parse(repaired)
        rescue JSON::ParserError
          next
        end

        each_balanced_span(orig) do |span|
          return JSON.parse(span)
        rescue JSON::ParserError
          begin
            repaired = repair_json(span)
            return JSON.parse(repaired) unless repaired == span
          rescue JSON::ParserError
            next
          end
        end

        raise first_err || JSON::ParserError.new("no JSON value found")
      end

      # @return [Boolean]
      def json_value?(text)
        return false if text.empty?

        JSON.parse(text)
        true
      rescue JSON::ParserError
        false
      end

      # Yield each balanced {...} or [...] span in text, respecting JSON strings and escapes.
      # @param text [String]
      # @yieldparam span [String]
      # @return [void]
      def each_balanced_span(text)
        pos = 0
        while (start = text.index(/[{\[]/, pos))
          pos = start + 1
          stack = []
          in_string = false
          escaped = false
          j = start
          while j < text.length
            ch = text[j]
            if in_string
              if escaped then escaped = false
              elsif ch == "\\" then escaped = true
              elsif ch == '"' then in_string = false
              end
            elsif ch == '"'
              in_string = true
            elsif ch == "{"
              stack << "}"
            elsif ch == "["
              stack << "]"
            elsif ch == "}" || ch == "]"
              break unless stack.last == ch

              stack.pop
              if stack.empty?
                yield text[start..j]
                break
              end
            end
            j += 1
          end
        end
      end

      # Repairs that cannot change what a reply means: a comma before a closing bracket, and a doubled comma.
      # Text inside strings is never touched. A cut-off reply is not completed and a missing quote is not
      # guessed, since either could turn half an edit into an accepted one.
      # @param text [String]
      # @return [String]
      def repair_json(text)
        out = +""
        in_string = false
        escaped = false
        pending_comma = false
        text.each_char do |ch|
          if in_string
            out << ch
            if escaped then escaped = false
            elsif ch == "\\" then escaped = true
            elsif ch == '"' then in_string = false
            end
            next
          end
          if ch == ","
            pending_comma = true # held back until the next significant character shows whether it belongs
            next
          end
          if pending_comma && !ch.match?(/\s/)
            out << "," unless "}]".include?(ch)
            pending_comma = false
          end
          in_string = true if ch == '"'
          out << ch
        end
        out << "," if pending_comma
        out
      end

      # Rewrite tool use as plain text (port of REVIEWER flattenToolHistory). A JSON-only request must not
      # invite another tool call, and models without tool support must never see "tool" messages.
      # @param messages [Array<Hash>]
      # @return [Array<Hash>]
      def flatten_tool_history(messages)
        call_names = {}
        messages.map do |m|
          if m["role"] == "assistant" && m["tool_calls"].is_a?(Array) && !m["tool_calls"].empty?
            asked = m["tool_calls"].map do |tc|
              if tc.is_a?(Hash)
                id = tc["id"]
                fn_name = tc.dig("function", "name")
                call_names[id] = fn_name if id.is_a?(String) && !id.empty? && fn_name.is_a?(String) && !fn_name.empty?
              end
              desc = describe_call(tc)
              id = tc.is_a?(Hash) && tc["id"].is_a?(String) && !tc["id"].empty? ? tc["id"] : nil
              id ? "#{desc} [id=#{id}]" : desc
            end
            base = content_text(m["content"])
            content = [base, "I called: #{asked.join(', ')}"].reject(&:empty?).join("\n")
            { "role" => "assistant", "content" => content }
          elsif m["role"] == "tool"
            id = m["tool_call_id"].is_a?(String) && !m["tool_call_id"].empty? ? m["tool_call_id"] : nil
            name = m["name"].is_a?(String) && !m["name"].empty? ? m["name"] : (id && call_names[id])
            meta = [name, id ? "id=#{id}" : nil].compact
            header = meta.empty? ? "Tool result:" : "Tool result (#{meta.join(', ')}):"
            { "role" => "user", "content" => "#{header}\n#{content_text(m['content'])}" }
          else
            m
          end
        end
      end

      # Safely turn message content (String, multimodal Array, or nil) into plain text.
      # @param content [Object]
      # @return [String]
      def content_text(content)
        return "" if content.nil?
        return content if content.is_a?(String)
        return content.to_s unless content.is_a?(Array)

        content.map do |part|
          if part.is_a?(String)
            part
          elsif part.is_a?(Hash) && part["type"] == "text"
            part["text"].to_s
          elsif part.is_a?(Hash) && part["type"] == "image_url"
            "[image]"
          else
            JSON.generate(part)
          end
        end.join("\n")
      end

      # @param call [Hash] an OpenAI tool call
      # @return [String] e.g. read_file({"path":"src/a.ts"})
      def describe_call(call)
        fn = call.is_a?(Hash) && call["function"].is_a?(Hash) ? call["function"] : {}
        "#{fn['name'].to_s[0, 40]}(#{fn['arguments'].to_s[0, 160]})"
      end
    end
  end
end
