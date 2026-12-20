# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../sha256"
require "json"
require "uri"
require_relative "../errors"
require_relative "../parse"
require_relative "../state/records"
require_relative "tokens"
require_relative "wire"

module Harness
  module Model
    # Capability probe (DESIGN.md 4.3): what a (baseUrl, model id) pair can do, found with tiny requests and
    # cached in .cache/probe/<sha256>.json. Profile values other than "probe" override the result.
    class Probe
      DEFAULT_CONTEXT = 8192
      # Fields of a model listing that say nothing about the model. Some servers put the current time in "created", so
      # a key with it never matched and every chat message probed the model again.
      IDENTITY_FIELDS = %w[id meta context_length max_model_len loaded_context_length max_context_length owned_by].freeze
      EMBED_ID_RE = %r{(?:^|[-_/:])embed(?:ding)?(?:[-_/:]|\z)}i
      MODELS_TTL = 10

      Result = Data.define(:model_id, :context_tokens, :context_source, :structured_output, :tool_calls,
                           :thinking_control, :reasoning, :prompt_tps, :gen_tps, :continuation, :images)

      # Cache (de)serialisation and the plain-words summary shown after onboarding.
      class Result
        KEYS = %w[modelId contextTokens contextSource structuredOutput toolCalls thinkingControl reasoning
                  promptTps genTps continuation images].freeze

        # @param raw [Hash] cached JSON
        # @return [Result]
        # @raise [ParseError]
        def self.parse(raw)
          h = Parse.hash!(raw, "probe")
          tps = ->(k) { h[k].nil? ? nil : (h[k].is_a?(Numeric) ? h[k] : Parse.fail!("probe.#{k}", "number", h[k])) }
          new(model_id: Parse.str!(h["modelId"], "probe.modelId"),
              context_tokens: Parse.int!(h["contextTokens"], "probe.contextTokens", min: 1),
              context_source: Parse.enum!(h["contextSource"], "probe.contextSource", %w[models overflow default profile]),
              structured_output: Parse.enum!(h["structuredOutput"], "probe.structuredOutput", %w[json_schema json_object prompt]),
              tool_calls: Parse.enum!(h["toolCalls"], "probe.toolCalls", %w[native none]),
              thinking_control: Parse.enum!(h["thinkingControl"], "probe.thinkingControl", Wire::THINKING_OFF.keys),
              reasoning: Parse.enum!(h["reasoning"], "probe.reasoning", %w[separate inline none]),
              prompt_tps: tps.call("promptTps"), gen_tps: tps.call("genTps"),
              # A cache written before one of these fields existed fails here and is probed again.
              continuation: Parse.enum!(h["continuation"], "probe.continuation", Wire::CONTINUE.keys),
              images: Parse.enum!(h["images"], "probe.images", %w[native none]))
        end

        # @return [Hash] JSON form, camelCase keys
        def to_json_hash
          {
            "modelId" => model_id,
            "contextTokens" => context_tokens,
            "contextSource" => context_source,
            "structuredOutput" => structured_output,
            "toolCalls" => tool_calls,
            "thinkingControl" => thinking_control,
            "reasoning" => reasoning,
            "promptTps" => prompt_tps,
            "genTps" => gen_tps,
            "continuation" => continuation,
            "images" => images
          }
        end

        # @return [String] e.g. "16K context, JSON mode: yes, tools: no, thinking can be turned off"
        def describe
          ctx = context_tokens >= 1024 ? "#{(context_tokens / 1024.0).round}K" : context_tokens.to_s
          json = structured_output == "prompt" ? "no (JSON by instruction)" : "yes"
          think = thinking_control == "none" ? "no thinking control found" : "thinking can be turned off"
          more = continuation == "none" ? "" : ", long replies can be continued"
          more += ", can see images" if images == "native"
          "#{ctx} context, JSON mode: #{json}, tools: #{tool_calls == 'native' ? 'yes' : 'no'}, #{think}#{more}"
        end
      end

      CONTEXT_PATTERNS = [
        /maximum context length is (\d{3,8})/i,
        /maximum number of tokens\D{0,20}(\d{3,8})/i,
        /exceeding (?:the )?limit of (\d{3,8})/i,
        /n_ctx\D{0,20}(\d{3,8})/i,
        /context \((\d{3,8})\)/i,
        /context[ _](?:size|length|window)\D{0,30}(\d{3,8})/i
      ].freeze
      JSON_PROMPT = "Is water wet? Answer with the field yes."
      JSON_SCHEMA = { "type" => "object", "properties" => { "yes" => { "type" => "boolean" } },
                      "required" => ["yes"], "additionalProperties" => false }.freeze
      TOOL = { "type" => "function", "function" => {
        "name" => "record_value", "description" => "Record a number.",
        "parameters" => { "type" => "object", "properties" => { "value" => { "type" => "integer" } },
                          "required" => ["value"] }
      } }.freeze
      # Two pictures of one colour each. A server that ignores pictures, or a model that guesses, does not name both.
      IMAGE_PROMPT = "Which one colour fills this picture? Answer with one word: red, orange, yellow, green, blue, purple, black or white."
      IMAGES = {
        "yellow" => "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATklEQVR42u3PQQkAAAgEsOsf1BpeBN/CYAWWnbwWAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB" \
                    "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAYFLAfz8UcNcZvE9AAAAAElFTkSuQmCC",
        "green" => "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATUlEQVR42u3PQQkAAAgEsItjYvNeBN/CYAWW7PwmICAgICAgICAgICAgICAgICAgICAgICAg" \
                   "ICAgICAgICAgICAgICAgICAgICAgIHApelbgphNCpX0AAAAASUVORK5CYII="
      }.freeze
      FILLER = "The quick brown fox jumps over the lazy dog near the quiet river bank. "
      COUNT_PROMPT = "Count from 1 to 30, separated by single spaces. Reply with only the numbers."
      COUNT_START = "1 2 3 4 5 6 7 8 9 10 11 12"

      # @param http [Http]
      # @param cache_dir [String] directory holding probe/<sha256>.json
      # @param env [Hash{String=>String}] where apiKeyEnv is looked up (I12)
      # @param timeout [Numeric] seconds per probe request
      # @param clock [#call] monotonic seconds
      # @param models_ttl [Numeric] seconds to cache GET /models in memory
      def initialize(http:, cache_dir:, env: ENV, timeout: 120,
                     clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }, models_ttl: MODELS_TTL)
        @http = http
        @cache_dir = cache_dir
        @env = env
        @timeout = timeout
        @clock = clock
        @models_ttl = models_ttl
        @models_mutex = Mutex.new
        @models_cache = {}
      end

      # @param profile [Profile]
      # @param refresh [Boolean] ignore the cache
      # @return [Result] probe result with the profile's overrides applied
      # @raise [ModelUnavailableError] when GET /models fails or the configured model is not listed
      def call(profile, refresh: false)
        entry = model_entry(profile, refresh: refresh)
        key_data = [profile.base_url.sub(%r{/+\z}, ""), canonical(entry.slice(*IDENTITY_FIELDS))]
        path = File.join(@cache_dir, "probe", "#{Sha256.hex(JSON.generate(key_data))}.json")
        cached, skipped = refresh ? [nil, []] : read_cache(path)
        result = if cached && !overridden_needed?(profile, skipped)
                   cached
                 else
                   probed, new_skipped = probe(profile, entry)
                   data = probed.to_json_hash
                   data["skipped"] = new_skipped unless new_skipped.empty?
                   State.write_json(path, data)
                   probed
                 end
        apply_profile(profile, result)
      end

      # @param profile [Profile]
      # @return [Hash{String=>String}] Authorization header when the profile names a key variable
      def self.headers(profile, env)
        key = profile.api_key_env && env[profile.api_key_env]
        key.nil? || key.empty? ? {} : { "Authorization" => "Bearer #{key}" }
      end

      private

      # @return [Hash] canonical copy with sorted Hash keys
      def canonical(value)
        case value
        when Hash then value.keys.sort.to_h { |k| [k, canonical(value[k])] }
        when Array then value.map { |v| canonical(v) }
        else value
        end
      end

      # @return [Boolean] true if profile requests probing a field that was skipped when the cache was written
      def overridden_needed?(profile, skipped)
        return false if skipped.empty?

        (skipped.include?("contextTokens") && profile.context_tokens == "probe") ||
          (skipped.include?("structuredOutput") && profile.structured_output == "probe") ||
          (skipped.include?("toolCalls") && profile.tool_calls == "probe") ||
          (skipped.include?("thinkingControl") && profile.thinking.control == "probe") ||
          (skipped.include?("continuation") && profile.continuation == "probe")
      end

      # @return [Hash] the /models entry for the profile's model
      def model_entry(profile, refresh: false)
        headers = Probe.headers(profile, @env)
        base = profile.base_url.sub(%r{/+\z}, "")
        cache_key = [base, Sha256.hex(JSON.generate(headers))]
        data = @models_mutex.synchronize do
          entry = @models_cache[cache_key]
          entry[1] if !refresh && entry && @clock.call < entry[0]
        end
        unless data
          res = @http.get("#{base}/models", headers: headers, timeout: [@timeout, 30].min)
          raw = res.json.is_a?(Hash) ? res.json["data"] : nil
          unless res.ok? && raw.is_a?(Array)
            raise ModelUnavailableError, "GET /models returned HTTP #{res.status} without a model list"
          end
          data = raw.select { |m| m.is_a?(Hash) && m["id"].is_a?(String) }
          raise ModelUnavailableError, "GET /models returned HTTP #{res.status} without a model list" if !raw.empty? && data.empty?

          @models_mutex.synchronize { @models_cache[cache_key] = [@clock.call + @models_ttl, data] }
        end
        raise ModelUnavailableError, "the server lists no models" if data.empty?

        if profile.model == "auto"
          non_embed = data.reject { |m| m["type"] == "embedding" || m["id"].match?(EMBED_ID_RE) }
          return non_embed.first || data.first
        end

        data.find { |m| m["id"] == profile.model } ||
          raise(ModelUnavailableError, "model #{profile.model.inspect} is not listed by the server")
      end

      # @return [Array(Result, Array<String>), Array(nil, Array)]
      def read_cache(path)
        raw = JSON.parse(File.read(path, encoding: "UTF-8"))
        skipped = raw.is_a?(Hash) && raw["skipped"].is_a?(Array) ? raw["skipped"] : []
        [Result.parse(raw), skipped]
      rescue Errno::ENOENT, JSON::ParserError, ParseError
        [nil, []]
      end

      # @return [Array(Result, Array<String>)] probed result and list of fields skipped due to profile overrides
      def probe(profile, entry)
        id = entry["id"]
        stats = { attempted: 0, responded: 0 }
        skipped = []
        if profile.context_tokens == "probe"
          context, source = context_of(profile, id, entry, stats)
        else
          context, source = [DEFAULT_CONTEXT, "default"]
          skipped << "contextTokens"
        end
        if profile.thinking.control == "probe"
          control, reasoning = thinking_of(profile, id, stats)
        else
          control, reasoning = [profile.thinking.control, "none"]
          skipped << "thinkingControl"
        end
        off = Wire::THINKING_OFF.fetch(control)
        prompt_tps, gen_tps = throughput(profile, id, off, stats)
        if profile.structured_output == "probe"
          structured = structured_of(profile, id, off, stats)
        else
          structured = "prompt"
          skipped << "structuredOutput"
        end
        if profile.tool_calls == "probe"
          tools = tools_of(profile, id, off, stats)
        else
          tools = "none"
          skipped << "toolCalls"
        end
        if profile.continuation == "probe"
          continuation = continuation_of(profile, id, off, stats)
        else
          continuation = "none"
          skipped << "continuation"
        end
        images = images_of(profile, id, off, stats)
        if stats[:attempted].positive? && stats[:responded].zero?
          raise ModelUnavailableError, "all chat probes to #{profile.base_url} failed (server unreachable)"
        end

        [Result.new(model_id: id, context_tokens: context, context_source: source,
                    structured_output: structured, tool_calls: tools,
                    thinking_control: control, reasoning: reasoning, prompt_tps: prompt_tps, gen_tps: gen_tps,
                    continuation: continuation, images: images), skipped]
      end

      # @return [Result]
      def apply_profile(profile, r)
        ctx = profile.context_tokens
        r.with(
          context_tokens: ctx == "probe" ? r.context_tokens : ctx,
          context_source: ctx == "probe" ? r.context_source : "profile",
          structured_output: profile.structured_output == "probe" ? r.structured_output : profile.structured_output,
          tool_calls: profile.tool_calls == "probe" ? r.tool_calls : profile.tool_calls,
          thinking_control: profile.thinking.control == "probe" ? r.thinking_control : profile.thinking.control,
          continuation: profile.continuation == "probe" ? r.continuation : profile.continuation
        )
      end

      # One chat request; nil when the server could not be reached.
      # @param prefill [String, nil] the start of the assistant's reply, sent as a final assistant message
      # @return [Http::Response, nil]
      def chat(profile, id, prompt, extra, max_tokens, stats, prefill: nil)
        stats[:attempted] += 1
        messages = [{ "role" => "user", "content" => prompt }]
        messages << { "role" => "assistant", "content" => prefill } if prefill
        body = { "model" => id, "messages" => messages, "max_tokens" => max_tokens, "stream" => false }.merge(extra)
        res = @http.post("#{profile.base_url.sub(%r{/+\z}, '')}/chat/completions", body, headers: Probe.headers(profile, @env), timeout: @timeout)
        stats[:responded] += 1
        res
      rescue ModelUnavailableError
        nil
      end

      # @return [Boolean]
      def loopback?(url)
        uri = URI.parse(url)
        %w[127.0.0.1 localhost ::1].include?(uri.host)
      rescue URI::InvalidURIError
        false
      end

      # @return [Hash, nil] choices[0].message of a successful reply
      def message(res)
        return nil unless res&.ok? && res.json.is_a?(Hash)

        msg = res.json.dig("choices", 0, "message")
        msg.is_a?(Hash) ? msg : nil
      end

      # @return [Array(Integer, String)] context size and where it came from
      def context_of(profile, id, entry, stats)
        meta = entry["meta"].is_a?(Hash) ? entry["meta"]["n_ctx"] : nil
        listed = [meta, entry["context_length"], entry["max_model_len"], entry["loaded_context_length"], entry["max_context_length"]]
                 .find { |v| v.is_a?(Integer) && v.positive? }
        return [listed, "models"] if listed

        return [DEFAULT_CONTEXT, "default"] unless loopback?(profile.base_url)

        found_local = local_context(profile, id)
        return [found_local, "models"] if found_local

        res = chat(profile, id, "x " * 400_000, {}, 1, stats)
        text = res && !res.ok? ? res.error_text : ""
        found = CONTEXT_PATTERNS.lazy.filter_map { |re| text[re, 1]&.to_i }.first
        found ? [found, "overflow"] : [DEFAULT_CONTEXT, "default"]
      end

      # Try lightweight local metadata endpoints (/props, /api/show) before an 800 KB overflow probe.
      # @return [Integer, nil]
      def local_context(profile, id)
        root = profile.base_url.sub(%r{/+\z}, "").sub(%r{/v1\z}, "")
        headers = Probe.headers(profile, @env)
        begin
          props = @http.get("#{root}/props", headers: headers, timeout: [@timeout, 2].min)
          n_ctx = props.ok? && props.json.is_a?(Hash) ? props.json.dig("default_generation_settings", "n_ctx") : nil
          return n_ctx if n_ctx.is_a?(Integer) && n_ctx.positive?
        rescue ModelUnavailableError
          nil
        end
        uri = URI.parse(profile.base_url)
        if uri.port == 11_434
          begin
            show = @http.post("#{root}/api/show", { "name" => id }, headers: headers, timeout: [@timeout, 2].min)
            info = show.ok? && show.json.is_a?(Hash) ? show.json["model_info"] : nil
            if info.is_a?(Hash)
              pair = info.find { |k, v| k.end_with?(".context_length") && v.is_a?(Integer) && v.positive? }
              return pair[1] if pair
            end
          rescue ModelUnavailableError
            nil
          end
        end
        nil
      rescue URI::InvalidURIError
        nil
      end

      # "Reply with OK" once plainly and once per control set to off; the shortest non-empty answer wins.
      # @return [Array(String, String)] thinking control and where reasoning appears
      def thinking_of(profile, id, stats)
        base = chat(profile, id, "Reply with OK", { "temperature" => 0 }, 400, stats)
        base_msg = message(base)
        base_len = answer_length(base)
        reasoning = reasoning_of(base_msg)
        finish = base&.json.is_a?(Hash) ? base.json.dig("choices", 0, "finish_reason") : nil
        return ["none", "none"] if base_msg && reasoning == "none" && finish != "length" && base_len && base_len < 10

        best = Wire::THINKING_OFF.keys.reject { |c| c == "none" }.filter_map do |control|
          len = answer_length(chat(profile, id, "Reply with OK", Wire::THINKING_OFF[control].merge("temperature" => 0), 400, stats))
          [control, len] if len
        end.min_by { |_, len| len }
        meaningful = base_len.nil? || ((base_len >= 10 || reasoning != "none" || finish == "length") && best && best[1] < base_len * 0.8)
        control = best && meaningful ? best[0] : "none"
        [control, reasoning]
      end

      # @return [Integer, nil] completion tokens of a usable answer, nil when there is none
      def answer_length(res)
        msg = message(res)
        return nil unless msg

        answer, = Wire.split_thinking(msg["content"])
        return nil if answer.empty?

        used = res.json.dig("usage", "completion_tokens")
        return used if used.is_a?(Integer)

        separate = [msg["reasoning_content"], msg["reasoning"]].find { |r| r.is_a?(String) && !r.empty? }
        Tokens.estimate("#{msg['content']}#{separate}")
      end

      # @return [String] separate, inline or none
      def reasoning_of(msg)
        return "none" unless msg
        return "separate" if [msg["reasoning_content"], msg["reasoning"]].any? { |r| r.is_a?(String) && !r.empty? }

        msg["content"].to_s.match?(%r{</?think>}i) ? "inline" : "none"
      end

      # @return [String] json_schema, json_object or prompt
      def structured_of(profile, id, off, stats)
        schema = { "type" => "json_schema", "json_schema" => { "name" => "probe", "strict" => true, "schema" => JSON_SCHEMA } }
        return "json_schema" if json_reply?(chat(profile, id, JSON_PROMPT, off.merge("response_format" => schema), 200, stats))

        object_prompt = "#{JSON_PROMPT} Reply in JSON with a boolean field named yes."
        return "json_object" if json_reply?(chat(profile, id, object_prompt, off.merge("response_format" => { "type" => "json_object" }), 200, stats))

        "prompt"
      end

      # @return [Boolean] the reply is exactly a JSON object with a boolean "yes"
      def json_reply?(res)
        msg = message(res)
        return false unless msg

        value = JSON.parse(Wire.split_thinking(msg["content"]).first)
        value.is_a?(Hash) && [true, false].include?(value["yes"])
      rescue JSON::ParserError
        false
      end

      # @return [String] native or none
      def tools_of(profile, id, off, stats)
        msg = message(chat(profile, id, "Call the record_value tool with value 42.", off.merge("tools" => [TOOL]), 200, stats))
        calls = msg && msg["tool_calls"]
        ok = calls.is_a?(Array) && calls.any? do |c|
          next false unless c.is_a?(Hash) && c.dig("function", "name") == "record_value"

          raw_args = c.dig("function", "arguments")
          args = raw_args.is_a?(Hash) ? raw_args : JSON.parse(raw_args.to_s)
          args.is_a?(Hash) && args["value"] == 42
        rescue JSON::ParserError
          false
        end
        ok ? "native" : "none"
      end

      # Whether the server goes on with a started reply: the start of a count is sent as the assistant's message, and
      # the reply must carry on from the next number rather than start again. A server that ignores the started reply,
      # repeats it, or rejects the fields cannot continue a cut-off reply.
      # @return [String] a key of Wire::CONTINUE
      def continuation_of(profile, id, off, stats)
        Wire::CONTINUE.each do |mode, fields|
          next if fields.nil?

          msg = message(chat(profile, id, COUNT_PROMPT, off.merge(fields), 60, stats, prefill: COUNT_START))
          return mode if msg && Wire.split_thinking(msg["content"]).first.match?(/\A13\b/)
        end
        "none"
      end

      # Whether the model sees pictures: it names the colour of both, and no other colour.
      # @return [String] native or none
      def images_of(profile, id, off, stats)
        colours = IMAGE_PROMPT[/: (.*)\./, 1].split(/, | or /)
        sees = IMAGES.all? do |colour, data|
          content = [{ "type" => "text", "text" => IMAGE_PROMPT }, { "type" => "image_url", "image_url" => { "url" => "data:image/png;base64,#{data}" } }]
          msg = message(chat(profile, id, content, off, 60, stats))
          msg && Wire.split_thinking(msg["content"]).first.downcase.scan(/[a-z]+/).select { |w| colours.include?(w) }.uniq == [colour]
        end
        sees ? "native" : "none"
      end

      # @return [Array(Float, Float)] prompt and generation tokens per second (nil when unknown)
      def throughput(profile, id, off, stats)
        started = @clock.call
        res = chat(profile, id, "#{FILLER * 55}\nCount from 1 to 40, separated by spaces.", off, 160, stats)
        secs = @clock.call - started
        return [nil, nil] unless message(res)

        timings = res.json["timings"].is_a?(Hash) ? res.json["timings"] : {}
        out = res.json.dig("usage", "completion_tokens")
        gen = timings["predicted_per_second"] || (out.is_a?(Integer) && secs.positive? ? out / secs : nil)
        finite_round = lambda do |v|
          next nil unless v.is_a?(Numeric)

          f = v.to_f
          f.finite? ? f.round(1) : nil
        end
        [finite_round.call(timings["prompt_per_second"]), finite_round.call(gen)]
      end
    end
  end
end
