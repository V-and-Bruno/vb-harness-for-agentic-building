# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../sha256"
require "json"
require "time"
require_relative "../errors"
require_relative "../log"
require_relative "../parse"
require_relative "probe"
require_relative "tokens"
require_relative "wire"

module Harness
  module Model
    # system and user are strings; history is an Array of chat message hashes (may be empty).
    Messages = Data.define(:system, :user, :history) do
      # @param system [String]
      # @param user [String]
      # @param history [Array<Hash>]
      def initialize(system:, user:, history: [])
        super
      end
    end

    # usage is {in: Integer, out: Integer} summed over every request this call made; value is the parser's
    # result, or nil when no parser was given; tool_calls are present only when tools were offered.
    Completion = Data.define(:text, :value, :usage, :ms, :retried_without_thinking, :model, :profile, :tool_calls)

    # The robust caller (DESIGN.md 4.4), a port of REVIEWER src/llm/lmstudio.js: fit the request, send,
    # classify, retry once with thinking off, and record every request.
    class Client
      # A server answers with an HTTP error for these, but the model's reply is at fault, not the server: a tool call
      # cut off by the output limit cannot be parsed. Treated as an outage, that stopped a whole eval run.
      BAD_OUTPUT_RE = /structured output was incomplete|did not return valid JSON|could not validate structured output|failed to parse tool call/i
      OVERFLOW_RE = /context (?:size|length|window)[^.]{0,40}exceed|exceed[^.]{0,40}context|too many tokens|n_ctx/i
      AT_MOST_RE = /(?:max[_ ]?tokens|completion|output|tokens?)[^.\n]{0,40}?\bat most (\d+)\b|\bat most (\d+)\s*(?:completion|output)?\s*tokens\b/i
      CONTEXT_DETAIL_RE = /maximum context length is (\d+) tokens?.*?\((\d+) in the messages,\s*(\d+) in the completion\)/im
      STRICT_SCHEMA_RE = /\bstrict\b|additionalProperties/i
      SCHEMA_UNSUPPORTED_RE = /(?:json_schema|response_format)[^.\n]{0,40}(?:not supported|unsupported|invalid)/i
      BUSY_STATUSES = [429, 503].freeze
      TRIES = 3
      MAX_RETRY_AFTER = 60
      MIN_CONTINUE_TOKENS = 16

      Good = Data.define(:text, :value, :tool_calls)
      # A reply that cannot be used. answer is the start of an answer that was cut off at the output limit (kept to
      # continue it); reasoning is what the model thought before the reply ended (kept for the retry).
      Bad = Data.define(:reason, :message, :answer, :reasoning) do
        # @param reason [String]
        # @param message [String]
        # @param answer [String, nil]
        # @param reasoning [String, nil]
        def initialize(reason:, message:, answer: nil, reasoning: nil)
          super
        end
      end
      Call = Data.define(:role, :label, :profile, :caps)
      # A label that starts with a task id ("T1.implement", "T1R1.fix2") names that task in log lines.
      TASK_LABEL = /\A(T\d+(?:R\d+)?)\./
      # Replies that ran out of output room. After THINKING_STRIKES of them with thinking on, a role asks with
      # thinking off from the start: each one had cost a whole output allowance of thinking before the retry.
      OUT_OF_ROOM = %w[model.thinking_exhausted model.truncated].freeze
      THINKING_STRIKES = 2
      # A cut-off answer is continued at most this many times (each one a whole output allowance) before the
      # client falls back to asking again.
      MAX_CONTINUATIONS = 3
      # Reasoning shorter than this is not worth carrying into the retry.
      MIN_CARRIED_BYTES = 600
      CARRY_NOTE = "Your previous reply ran out of output room while you were still thinking, so it was not used. " \
                   "Your reasoning from it is below (its start may be left out). Do not start over: build on it and " \
                   "give your answer now."
      CARRY_NOTE_OTHER = "Your previous reply could not be used. Your reasoning from it is below (its start may be " \
                         "left out). Do not start over: build on it and give your answer now."

      # @param config [Config]
      # @param probe [Probe, #call] returns a Probe::Result for a profile
      # @param http [Http]
      # @param records [State::Records, nil]
      # @param log [Log, nil]
      # @param env [Hash{String=>String}] where apiKeyEnv is looked up (I12)
      # @param sleeper [#call] waits n seconds between retries
      # @param backoff [Array<Numeric>] seconds before the 2nd, 3rd... try
      # @param clock [#call] monotonic seconds
      # @param run_id [String, nil] written into log lines
      def initialize(config:, probe:, http:, records: nil, log: nil, env: ENV, sleeper: ->(s) { sleep(s) },
                     backoff: [1, 2], clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }, run_id: nil)
        @run_id = run_id
        @config = config
        @probe = probe
        @http = http
        @records = records
        @log = log
        @env = env
        @sleeper = sleeper
        @backoff = backoff
        @clock = clock
        @mutex = Mutex.new
        @caps = {}
        @strikes = Hash.new(0)
        @calls = Hash.new(0)
      end

      # @return [Hash{Symbol=>Integer}] snapshot of completions asked for so far, per role
      def calls
        @mutex.synchronize { @calls.dup }
      end

      # Called with (role:, label:, reason:, message:) for every reply the client throws away and retries, so the
      # run's event log counts it (DESIGN.md 10.3). Final failures are raised and the caller records them.
      # @return [#call, nil]
      attr_accessor :on_discard

      # @param role [Symbol] one of ROLES
      # @return [Probe::Result] the probed capabilities of the role's profile (probed once per client)
      # @raise [ModelUnavailableError]
      def capabilities(role)
        profile = @config.profile_for(role)
        @mutex.synchronize { @caps[profile.name] ||= @probe.call(profile) }
      end

      # @param role [Symbol] one of ROLES
      # @return [Integer] tokens a request may hold once the room for the answer is set aside (clamped to >= 0)
      # @raise [ModelUnavailableError]
      def prompt_room(role)
        ctx = capabilities(role).context_tokens
        max_out = @config.profile_for(role).max_output_tokens
        room = ctx - max_out
        return room if room.positive?

        @log&.write(action: "model.prompt_room", outcome: "clamped", run: @run_id || "-", task: "-",
                    detail: "role=#{role} context=#{ctx} max_output=#{max_out} clamped to 0")
        0
      end

      # @param role [Symbol] one of ROLES
      # @param messages [Messages]
      # @param label [String] step name, used in records and logs
      # @param parser [#call, nil] e.g. Plan.method(:parse); required when a JSON reply is expected
      # @param schema [Hash, nil] JSON schema sent to the server, or put into the prompt
      # @param tools [Array<Hash>, nil] sent only when the profile has native tool calls
      # @param max_output_tokens [Integer, nil]
      # @return [Completion]
      # @raise [ModelOutputError, ModelUnavailableError, ContextOverflowError]
      def complete(role, messages, label:, parser: nil, schema: nil, tools: nil, max_output_tokens: nil)
        profile = @config.profile_for(role)
        caps = capabilities(role)
        @mutex.synchronize { @calls[role] += 1 }
        call = Call.new(role: role, label: label, profile: profile, caps: caps)
        json = !parser.nil? || !schema.nil?
        native = !tools.nil? && !tools.empty? && caps.tool_calls == "native"
        body = build_body(call, messages, schema, json, native ? tools : nil, max_output_tokens || profile.max_output_tokens)
        thinking = caps.thinking_control != "none" &&
                   profile.thinking.effort != "none" &&
                   profile.thinking.budget_tokens != 0 &&
                   @mutex.synchronize { @strikes[role] < THINKING_STRIKES }
        body = Wire.thinking_off(body, caps.thinking_control) unless thinking
        started = @clock.call
        usage = { in: 0, out: 0, thinking: 0 }
        outcome, body = attempt(call, body, usage, json, parser, native)
        outcome = continue_answer(call, body, usage, parser, outcome) if continuable?(caps, outcome)
        retried = outcome.is_a?(Bad)
        did_retry = false
        first = outcome
        if retried
          plain = Wire.thinking_off(body, caps.thinking_control)
          retry_body = with_reasoning(call, plain, first.reasoning, reason: first.reason)
          carried = !retry_body.equal?(plain)
          deterministic_dup = !thinking && !carried && retry_body["temperature"] == 0 && retry_body == body
          unless deterministic_dup
            did_retry = true
            how = thinking ? "retried with thinking off" : "retried"
            @on_discard&.call(role: role, label: label, reason: first.reason,
                              message: "#{first.message[0, 200]}; #{how}#{carried ? ', keeping its reasoning' : ''}")
            outcome, = attempt(call, retry_body, usage, json, parser, native)
            # Thinking that ran out of room cost nothing extra when the retry built on it and answered.
            strike(call, first.reason) if thinking && !(carried && outcome.is_a?(Good))
          end
        end
        if outcome.is_a?(Bad) && OUT_OF_ROOM.include?(first.reason)
          raise did_retry ? out_of_room(label, first, outcome) :
            ModelOutputError.new("#{label}: the answer did not fit in maxOutputTokens: #{first.message}", reason: first.reason)
        end
        raise ModelOutputError.new("#{label}: #{outcome.message}", reason: outcome.reason) if outcome.is_a?(Bad)

        Completion.new(text: outcome.text, value: outcome.value, usage: usage, ms: ms_since(started),
                       retried_without_thinking: did_retry && thinking, model: caps.model_id, profile: profile.name,
                       tool_calls: outcome.tool_calls)
      end

      # Split-and-retry over a batch: one call for all items, and on ModelOutputError (or a context
      # overflow) one call per item.
      # @param role [Symbol]
      # @param items [Array<Object>]
      # @param label [String]
      # @param parser [#call] parses one item's reply
      # @param schema [Hash, nil] schema of one item's reply
      # @yieldparam batch [Array<Object>] the items to put in one prompt
      # @yieldreturn [Messages]
      # @return [Array<Completion, ModelOutputError>] in item order
      # @raise [ModelUnavailableError, ContextOverflowError] when a single item cannot be sent
      def complete_each(role, items, label:, parser:, schema:, &build_messages)
        raise ArgumentError, "complete_each needs a block that builds Messages" unless build_messages

        if items.size > 1
          begin
            batch = complete(role, build_messages.call(items), label: "#{label}.batch",
                                                               parser: batch_parser(parser, items.size), schema: batch_schema(schema, items.size))
            return batch.value.each_with_index.map do |v, i|
              batch.with(value: v, usage: i.zero? ? batch.usage : { in: 0, out: 0, thinking: 0 })
            end
          rescue ModelOutputError, ContextOverflowError
            nil # fall through to one call per item
          end
        end
        items.each_with_index.map do |item, i|
          complete(role, build_messages.call([item]), label: "#{label}.#{i + 1}", parser: parser, schema: schema)
        rescue ModelOutputError => e
          e
        end
      end

      private

      # Fit the request (step 1) and build it for the probed modes (step 2).
      # @return [Hash]
      # @raise [ContextOverflowError]
      def build_body(call, messages, schema, json, tools, reserved)
        caps = call.caps
        wire = wire_messages(messages, call.profile, caps, schema, json, flatten: tools.nil?)
        prompt = Tokens.estimate_messages(wire) + Tokens.estimate(tools ? JSON.generate(tools) : nil) +
                 (caps.structured_output == "json_schema" && schema ? Tokens.estimate(JSON.generate(schema)) : 0)
        if Tokens.budget(context: caps.context_tokens, prompt: prompt, reserved: reserved).negative?
          raise ContextOverflowError, "#{call.label}: needs ~#{prompt} prompt tokens + #{reserved} output tokens, " \
                                      "the context is #{caps.context_tokens}"
        end
        body = { "model" => caps.model_id, "messages" => wire, "max_tokens" => reserved, "stream" => false }
        body["temperature"] = call.profile.temperature unless call.profile.temperature.nil?
        body["tools"] = tools if tools
        format = response_format(caps.structured_output, schema, json)
        body["response_format"] = format if format
        body.merge(Wire.thinking_on(call.profile.thinking, caps.thinking_control))
      end

      # Static prompt notes go before dynamic per-call schema instructions for better prefix caching;
      # omit empty system messages.
      # @return [Array<Hash>]
      def wire_messages(messages, profile, caps, schema, json, flatten:)
        sys = messages.system.to_s
        if profile.prompt_notes && !profile.prompt_notes.empty?
          sys = sys.empty? ? profile.prompt_notes : "#{sys}\n\n#{profile.prompt_notes}"
        end
        if json && caps.structured_output != "json_schema"
          instr = schema ? "Reply with only JSON matching this schema:\n#{JSON.generate(schema)}" : "Reply with only JSON."
          sys = sys.empty? ? instr : "#{sys}\n\n#{instr}"
        end
        history = messages.history.map { |m| m.transform_keys(&:to_s) }
        history = Wire.flatten_tool_history(history) if flatten || caps.tool_calls != "native"
        out = []
        out << { "role" => "system", "content" => sys } unless sys.empty?
        out.concat(history)
        out << { "role" => "user", "content" => messages.user.to_s }
      end

      # @return [Hash, nil]
      def response_format(mode, schema, json)
        return nil unless json
        return { "type" => "json_schema", "json_schema" => { "name" => "output", "strict" => true, "schema" => schema } } if mode == "json_schema" && schema
        return { "type" => "json_object" } if mode == "json_object"

        nil
      end

      # Send one request (step 3) and classify the reply. Returns [outcome, effective_body] so any
      # computed max_tokens shrink or schema relaxation carries into continuation/retry.
      # @return [Array(Good | Bad, Hash)]
      # @raise [ModelUnavailableError, ContextOverflowError]
      def attempt(call, body, usage, json, parser, tools_offered)
        res, started = post_with_retry(call, body, usage)
        room = res.ok? ? nil : available_output_room(res.error_text)
        if room&.positive? && room < body["max_tokens"]
          record(call, body, res, started, "shrink:#{room}", nil)
          body = body.merge("max_tokens" => room)
          res, started = post_with_retry(call, body, usage)
        end
        if !res.ok? && res.status == 400 && (relaxed = relax_schema(body, res.error_text))
          note, body = relaxed
          record(call, body, res, started, note, nil)
          res, started = post_with_retry(call, body, usage)
        end
        if !res.ok? && res.error_text.match?(OVERFLOW_RE)
          record(call, body, res, started, "overflow", "ContextOverflowError")
          raise ContextOverflowError, "#{call.label}: the prompt exceeds the model's context window"
        end
        outcome = classify(call, res, json, parser, tools_offered)
        record(call, body, res, started, outcome.is_a?(Bad) ? outcome.reason : "ok",
               outcome.is_a?(Bad) ? "ModelOutputError" : nil)
        [outcome, body]
      end

      # @return [Integer, nil]
      def available_output_room(error_text)
        if (m = error_text.match(AT_MOST_RE))
          return (m[1] || m[2]).to_i
        end
        if (m = error_text.match(CONTEXT_DETAIL_RE))
          room = m[1].to_i - m[2].to_i
          return room if room.positive?
        end
        nil
      end

      # Relax strict json_schema on HTTP 400 rejections so servers that reject strict mode or json_schema still answer.
      # @return [Array(String, Hash), nil]
      def relax_schema(body, error_text)
        fmt = body["response_format"]
        return nil unless fmt.is_a?(Hash) && fmt["type"] == "json_schema"
        return nil if error_text.match?(BAD_OUTPUT_RE) || error_text.match?(OVERFLOW_RE)

        schema_obj = fmt["json_schema"]
        if error_text.match?(STRICT_SCHEMA_RE) && schema_obj.is_a?(Hash) && schema_obj["strict"]
          ["schema:relaxed", body.merge("response_format" => fmt.merge("json_schema" => schema_obj.except("strict")))]
        elsif error_text.match?(SCHEMA_UNSUPPORTED_RE)
          ["schema:json_object", body.merge("response_format" => { "type" => "json_object" })]
        end
      end

      # Connection refused, timeout, HTTP 429/503: retry with backoff, then ModelUnavailableError.
      # Read timeouts are not stacked because one call has already waited timeout_sec.
      # @return [Array(Http::Response, Float)] the response and when its request started
      def post_with_retry(call, body, usage)
        url = "#{call.profile.base_url}/chat/completions"
        headers = Probe.headers(call.profile, @env)
        (1..TRIES).each do |try|
          started = @clock.call
          wait = nil
          begin
            res = @http.post(url, body, headers: headers, timeout: call.profile.timeout_sec)
          rescue ModelUnavailableError => e
            record(call, body, nil, started, "unavailable", "ModelUnavailableError")
            read_timeout = e.message.include?("timed out after") && !e.message.include?("connection timed out after")
            raise ModelUnavailableError, "#{call.label}: #{e.message}" if try == TRIES || read_timeout
          else
            add_usage(usage, body, res)
            return [res, started] unless BUSY_STATUSES.include?(res.status)

            record(call, body, res, started, "busy:#{res.status}", "ModelUnavailableError")
            raise ModelUnavailableError, "#{call.label}: server busy (HTTP #{res.status})" if try == TRIES

            wait = retry_after_seconds(res.retry_after)
          end
          @sleeper.call(wait || @backoff[try - 1] || @backoff.last || 1)
        end
      end

      # @param header [String, nil] Retry-After header (seconds or HTTP date)
      # @return [Numeric, nil]
      def retry_after_seconds(header)
        return nil if header.nil? || header.strip.empty?

        text = header.strip
        if text.match?(/\A\d+(?:\.\d+)?\z/)
          [text.to_f, MAX_RETRY_AFTER].min
        else
          secs = (Time.httpdate(text) - Time.now).ceil
          [[secs, 0].max, MAX_RETRY_AFTER].min
        end
      rescue ArgumentError
        nil
      end

      # @return [Good, Bad]
      # @raise [ModelUnavailableError] on an HTTP error that is not about the output
      def classify(call, res, json, parser, tools_offered)
        unless res.ok?
          text = res.error_text
          unless text.match?(BAD_OUTPUT_RE)
            raise ModelUnavailableError, "#{call.label}: HTTP #{res.status}: #{Log.redact(text)[0, 200]}"
          end

          return Bad.new(reason: text.match?(/incomplete/i) ? "model.truncated" : "model.invalid_json",
                         message: "the server rejected the output: #{Log.redact(text)[0, 200]}")
        end
        if res.json.is_a?(Hash) && res.json["error"] && !res.json.key?("choices")
          raise ModelUnavailableError, "#{call.label}: HTTP #{res.status}: #{Log.redact(res.error_text)[0, 200]}"
        end
        choice = res.json.is_a?(Hash) ? res.json.dig("choices", 0) : nil
        msg = choice.is_a?(Hash) ? choice["message"] : nil
        return Bad.new(reason: "model.empty", message: "no message in the reply") unless msg.is_a?(Hash)

        classify_message(msg, choice["finish_reason"], json, parser, tools_offered)
      end

      # @return [Good, Bad]
      def classify_message(msg, finish, json, parser, tools_offered)
        calls = msg["tool_calls"].is_a?(Array) ? msg["tool_calls"] : []
        answer, inline, open = Wire.split_thinking(msg["content"])
        separate = [msg["reasoning_content"], msg["reasoning"]].find { |r| r.is_a?(String) && !r.empty? }
        reasoning = separate || inline.gsub(%r{</?think>}i, "").strip
        reasoning = nil if reasoning.empty?
        unless calls.empty?
          if finish == "length"
            return Bad.new(reason: "model.truncated", message: "tool call cut off at the output limit (finish_reason=\"length\")",
                           reasoning: reasoning)
          end
          return Good.new(text: answer, value: nil, tool_calls: calls) if tools_offered

          return Bad.new(reason: "model.schema_mismatch", message: "a tool call where an answer was required")
        end
        if answer.empty?
          thought = open || !inline.empty? || !separate.nil?
          reason = if finish == "length" then thought ? "model.thinking_exhausted" : "model.truncated"
                   else "model.empty"
                   end
          return Bad.new(reason: reason, message: "no answer (finish_reason=#{finish.inspect})",
                         reasoning: finish == "length" ? reasoning : nil)
        end
        return Good.new(text: answer, value: nil, tool_calls: []) unless json

        outcome = parse_answer(answer, finish, parser)
        return outcome unless outcome.is_a?(Bad) && finish == "length"

        outcome.with(answer: Wire.raw_answer(msg["content"]), reasoning: reasoning)
      end

      # @return [Good, Bad]
      def parse_answer(answer, finish, parser)
        value = Wire.extract_json(answer)
        value = parser.call(value) if parser
        Good.new(text: answer, value: value, tool_calls: [])
      rescue JSON::ParserError
        Bad.new(reason: finish == "length" ? "model.truncated" : "model.invalid_json", message: "the reply is not valid JSON")
      rescue ParseError => e
        Bad.new(reason: "model.schema_mismatch", message: e.message)
      end

      # @return [Boolean] the reply was cut off mid-answer and the server can continue it
      def continuable?(caps, outcome)
        outcome.is_a?(Bad) && !outcome.answer.to_s.strip.empty? && !Wire::CONTINUE[caps.continuation].nil?
      end

      # Ask the model to go on with an answer cut off at the output limit, up to MAX_CONTINUATIONS times, and parse
      # the joined answer. The model finishes its own reply, so nothing it wrote is lost or rewritten. Stops early
      # when the joined reply would not fit the context or the server refuses; the caller then asks again.
      # @return [Good, Bad] the parsed answer, or the cut-off reply when it could not be finished
      # @raise [ModelUnavailableError]
      def continue_answer(call, body, usage, parser, cut)
        text = cut.answer
        tools = body["tools"] ? Tokens.estimate(JSON.generate(body["tools"])) : 0
        MAX_CONTINUATIONS.times do
          cbody = Wire.continuation(body, text, call.caps.continuation, call.caps.thinking_control)
          prompt = Tokens.estimate_messages(cbody["messages"]) + tools
          remaining = call.caps.context_tokens - prompt
          break if remaining < MIN_CONTINUE_TOKENS

          cbody = cbody.merge("max_tokens" => [cbody["max_tokens"], remaining].min)
          res, started = post_with_retry(call, cbody, usage)
          piece, finish = continued_piece(res)
          if piece.nil?
            record(call, cbody, res, started, "continue:refused", nil)
            break
          end
          text = piece.start_with?(text) ? piece : text + piece
          if finish == "length"
            record(call, cbody, res, started, "continue:cut", nil)
            next
          end
          outcome = parse_answer(text.strip, finish, parser)
          record(call, cbody, res, started, outcome.is_a?(Bad) ? "continue:#{outcome.reason}" : "continue:ok", nil)
          return outcome.is_a?(Bad) ? outcome.with(reasoning: cut.reasoning) : outcome
        end
        cut.with(answer: nil, message: "#{cut.message}; continuing it did not finish the answer")
      end

      # @return [Array(String, String), nil] the new text of a continuation and its finish reason; nil when the
      #   server refused, returned only thinking, or started thinking again
      def continued_piece(res)
        return nil unless res.ok? && res.json.is_a?(Hash)

        choice = res.json.dig("choices", 0)
        msg = choice.is_a?(Hash) ? choice["message"] : nil
        return nil unless msg.is_a?(Hash) && msg["content"].is_a?(String)
        return nil if Wire.split_thinking(msg["content"])[2]

        cleaned = Wire.strip_closed_thinking(msg["content"]).first
        return nil if cleaned.strip.empty?

        [cleaned, choice["finish_reason"]]
      end

      # The retry's request with the reasoning of the cut-off reply added to the last message, cut from the start to
      # fit the context. The same object when there is no reasoning or too little room for it.
      # @return [Hash]
      def with_reasoning(call, body, reasoning, reason: "model.thinking_exhausted")
        return body if reasoning.nil? || reasoning.bytesize < MIN_CARRIED_BYTES

        note = reason == "model.thinking_exhausted" ? CARRY_NOTE : CARRY_NOTE_OTHER
        schema_tokens = body["response_format"].is_a?(Hash) ? Tokens.estimate(JSON.generate(body["response_format"])) : 0
        prompt = Tokens.estimate_messages(body["messages"]) + Tokens.estimate(note) + 16 +
                 (body["tools"] ? Tokens.estimate(JSON.generate(body["tools"])) : 0) + schema_tokens
        room = Tokens.budget(context: call.caps.context_tokens, prompt: prompt, reserved: body["max_tokens"])
        keep = (room * Tokens::BYTES_PER_TOKEN).floor
        return body if keep < MIN_CARRIED_BYTES

        notes = reasoning.bytesize > keep ? "...#{reasoning.byteslice(-(keep - 3)..).scrub('')}" : reasoning
        messages = body["messages"].dup
        last = messages.last
        messages[-1] = last.merge("content" => "#{last['content']}\n\n#{note}\n<reasoning>\n#{notes}\n</reasoning>")
        body.merge("messages" => messages)
      end

      # @return [#call] parses {"items": [...]} with exactly n entries, each through parser
      def batch_parser(parser, n)
        lambda do |value|
          list = value.is_a?(Hash) ? value["items"] : value
          Parse.fail!("items", "array of #{n} entries", list) unless list.is_a?(Array) && list.size == n
          list.each_with_index.map do |item, i|
            parser.call(item)
          rescue ParseError => e
            raise ParseError, "items[#{i}]: #{e.message}"
          end
        end
      end

      # @return [Hash]
      def batch_schema(schema, n)
        { "type" => "object", "additionalProperties" => false, "required" => ["items"],
          "properties" => { "items" => { "type" => "array", "items" => schema || {}, "minItems" => n, "maxItems" => n } } }
      end

      # Skip estimated usage on rejected 429/503/400 retries unless the server reported usage or generated a cut reply.
      # @return [void]
      def add_usage(usage, body, res)
        json = res.json.is_a?(Hash) ? res.json : {}
        has_usage = json["usage"].is_a?(Hash) && !json["usage"].empty?
        cut_error = !res.ok? && res.error_text.to_s.match?(/incomplete|finish_reason=length/i)
        return unless res.ok? || has_usage || cut_error

        u = usage_of(body, res)
        usage[:in] += u[:in]
        usage[:out] += u[:out]
        usage[:thinking] += u[:thinking].to_i
      end

      # What one request cost. The server's own counts when it sends them; otherwise estimates. A reply cut off at
      # the length limit generated its whole output allowance, so that is what it costs, even when the server sent
      # no usage (a field report showed 59 tokens out for two cut-off replies that took nearly five minutes).
      # Thinking tokens are counted when the server reports them (reasoning_tokens) or returns the reasoning text.
      # @return [Hash] :in, :out, :thinking (nil when unknown)
      def usage_of(body, res)
        json = res.json.is_a?(Hash) ? res.json : {}
        u = json["usage"].is_a?(Hash) ? json["usage"] : {}
        msg = json.dig("choices", 0, "message").is_a?(Hash) ? json.dig("choices", 0, "message") : {}
        reasoning = [msg["reasoning_content"], msg["reasoning"]].find { |r| r.is_a?(String) && !r.empty? }
        calls_text = msg["tool_calls"].is_a?(Array) && !msg["tool_calls"].empty? ? JSON.generate(msg["tool_calls"]) : nil
        cut = json.dig("choices", 0, "finish_reason") == "length" || (!res.ok? && res.error_text.to_s.match?(/incomplete|finish_reason=length/i))
        out = if u["completion_tokens"].is_a?(Integer) then u["completion_tokens"]
              elsif cut then body["max_tokens"].to_i
              else Tokens.estimate(msg["content"].to_s) + Tokens.estimate(reasoning) + Tokens.estimate(calls_text)
              end
        thinking = u.dig("completion_tokens_details", "reasoning_tokens")
        thinking = Tokens.estimate(reasoning) if !thinking.is_a?(Integer) && reasoning
        { in: u["prompt_tokens"].is_a?(Integer) ? u["prompt_tokens"] : Tokens.estimate_messages(body["messages"]),
          out: out, thinking: thinking.is_a?(Integer) ? thinking : nil }
      end

      # One record and one log line per request (step 6). Never includes headers or keys (I12).
      # @return [void]
      def record(call, body, res, started, outcome, error_class)
        ms = ms_since(started)
        u = res ? usage_of(body, res) : {}
        finish = res&.json.is_a?(Hash) ? res.json.dig("choices", 0, "finish_reason") : nil
        error = res && !res.ok? ? Log.redact(res.error_text).gsub(/\s+/, " ")[0, 300] : nil
        @records&.write(role: call.role.to_s, label: call.label, profile: call.profile.name, model: call.caps.model_id,
                        prompt_hash: Sha256.hex(JSON.generate(body["messages"])),
                        usage: { "in" => u[:in], "out" => u[:out], "thinking" => u[:thinking] }, ms: ms,
                        finish_reason: finish, outcome: outcome, error_class: error_class, status: res&.status, error: error)
        @log&.write(action: "model.#{call.label}", outcome: outcome, run: @run_id || "-", task: call.label[TASK_LABEL, 1] || "-",
                    detail: "role=#{call.role} profile=#{call.profile.name} model=#{call.caps.model_id} " \
                            "status=#{res&.status || '-'} ms=#{ms}#{error ? " error=#{error[0, 120]}" : ''}")
      end

      # @return [Integer]
      def ms_since(started)
        ((@clock.call - started) * 1000).round
      end

      # The first reply ran out of output room and the retry failed too. A field run's retry returned "no edits",
      # which read as a shape problem; the cause is the size of the answer, so the error keeps that reason.
      # @return [ModelOutputError]
      def out_of_room(label, first, second)
        ModelOutputError.new("#{label}: the answer did not fit in maxOutputTokens: #{first.message}; " \
                             "the retry with thinking off then failed: #{second.message}", reason: first.reason)
      end

      # Count a reply that ran out of room thinking; at THINKING_STRIKES the role stops thinking.
      # @return [void]
      def strike(call, reason)
        return unless reason == "model.thinking_exhausted"

        count = @mutex.synchronize { @strikes[call.role] += 1 }
        return unless count == THINKING_STRIKES

        @log&.write(action: "model.thinking", outcome: "off", run: @run_id || "-", task: call.label[TASK_LABEL, 1] || "-",
                    detail: "role=#{call.role} asks with thinking off from now on: #{THINKING_STRIKES} replies ran out of room thinking")
      end
    end
  end
end
