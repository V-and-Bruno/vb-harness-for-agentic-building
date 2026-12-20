# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "uri"
require_relative "../config"
require_relative "../errors"
require_relative "../model/http"
require_relative "../modes"
require_relative "../providers/detect"
require_relative "../state/records"

module Harness
  module CLI
    # harness init: write config.json from config.example.json, asking a few questions. The questions are ported
    # from REVIEWER src/setup/wizard.js (endpoint, model, docs); the target repository is given per run, so it is
    # not asked. LM Studio and Ollama found on this machine are offered first. Keys are never typed in: only the name of the
    # env var that holds one (I12). Then a mode (Careful, Balanced or Quick, see Modes) and whether a second model
    # takes the planner and reviewers.
    class Init
      # Raised when input ends before the questions are answered.
      class Cancelled < StandardError; end

      ENV_NAME = Model::ENV_NAME
      CONTEXT = /\A(?:probe|\d{3,7})\z/
      EXAMPLE = File.expand_path("../../../config.example.json", __dir__)

      # @param input [#gets]
      # @param out [IO] where questions and the summary go
      # @param http [Model::Http]
      # @param path [String] the config.json to write
      # @param env [Hash{String=>String}] read only for the key named by apiKeyEnv, to list the server's models
      # @param detect [#call, nil] -> Array<Providers::Provider>; nil looks for LM Studio and Ollama
      def initialize(input:, out:, path:, http: Model::Http.new, env: ENV, detect: nil)
        @input = input
        @out = out
        @http = http
        @path = path
        @env = env
        @detect = detect || -> { Providers::Detect.local(http: @http, env: @env) }
      end

      # @return [Integer] exit code: 0 written, 1 not written
      # @raise [Cancelled] when input ends
      # @raise [ParseError] when the result would not be a valid config
      def call
        template = JSON.parse(File.read(EXAMPLE, encoding: "UTF-8"))
        base = template
        if File.file?(@path)
          current = read_existing(@path)
          base = current if yes?("#{File.basename(@path)} already exists. Use its values as the defaults", true)
        end
        cfg = JSON.parse(JSON.generate(base))
        cfg["profiles"] = {} unless cfg["profiles"].is_a?(Hash)
        primary = Modes.primary(cfg)
        profile = cfg["profiles"][primary] ||= JSON.parse(JSON.generate(template["profiles"]["default"]))

        say "\nModel server (any OpenAI-compatible endpoint, such as LM Studio or Ollama)"
        detected = @detect.call
        found = detected.select(&:up)
        found.each { |p| say "  Found #{p.label} at #{p.base_url} (#{p.models.empty? ? p.error : "#{p.models.size} models"})" }
        detected.select { |p| !p.up && p.cli }.each { |p| say "  #{p.label} CLI found, server is not running (#{p.base_url})" }
        prefetched = found.to_h { |p| [strip_slash(p.base_url), p.models] }
        preferred = found.find { |p| p.models.any? } || found.first
        default_url = base.equal?(template) && preferred ? preferred.base_url : profile["baseUrl"]
        profile["baseUrl"] = strip_slash(ask("Server URL", default_url) { |s| url_problem(s) })
        profile["apiKeyEnv"] = ask_key_env(profile["apiKeyEnv"])
        profile["model"] = pick_model(profile["baseUrl"], profile["model"], profile["apiKeyEnv"], prefetched: prefetched)
        context = ask("Context length in tokens, or \"probe\" to measure it", profile["contextTokens"].to_s) { |s| s.match?(CONTEXT) ? nil : "a number, or probe" }
        profile["contextTokens"] = context == "probe" ? "probe" : context.to_i
        mode = pick_mode(cfg, base.equal?(template))
        second = pick_models(cfg, profile, primary, prefetched: prefetched)

        say "\nDocumentation (optional). Without a local docs checkout, framework claims in reviews abstain instead of"
        say "being confirmed, because nothing can check them."
        docs_stack, docs = find_docs_stack(cfg)
        if docs
          local = ask("Path to a checkout of the framework docs (empty to skip)", docs["local"].to_s) do |s|
            if s.empty?
              nil
            elsif docs_stack == "astro"
              File.directory?(File.join(s, "src", "content", "docs", "en")) ? nil : "no src/content/docs/en there; check the path"
            else
              File.directory?(s) ? nil : "directory not found; check the path"
            end
          end
          docs["local"] = local.empty? ? nil : local
        end

        Config.parse(cfg) # raises on anything invalid, before writing
        summary(cfg, profile, docs, mode, second)
        return 1 unless yes?("Write #{File.basename(@path)}", true)

        State.write_json(@path, cfg)
        say "Wrote #{@path}"
        0
      end

      private

      # @return [Hash]
      def read_existing(path)
        parsed = JSON.parse(File.read(path, encoding: "UTF-8"))
        raise ParseError, "#{File.basename(path)} must be a JSON object ({ ... })" unless parsed.is_a?(Hash)

        parsed
      rescue JSON::ParserError => e
        raise ParseError, "#{File.basename(path)} is not valid JSON (#{e.message.lines.first.to_s.strip[0, 200]})"
      end

      # @return [Array(String, Hash), Array(nil, nil)]
      def find_docs_stack(cfg)
        stacks = cfg["stacks"]
        return [nil, nil] unless stacks.is_a?(Hash)

        return ["astro", stacks["astro"]["docs"]] if stacks.dig("astro", "docs").is_a?(Hash)

        pair = stacks.find { |_, s| s.is_a?(Hash) && s["docs"].is_a?(Hash) }
        pair ? [pair[0], pair[1]["docs"]] : [nil, nil]
      end

      # @return [String]
      def strip_slash(url)
        url.to_s.sub(%r{/+\z}, "")
      end

      # @param current [String, nil]
      # @return [String, nil] the name of the env var that holds the key, never the key (I12)
      def ask_key_env(current)
        key = ask("Name of the env var holding an API key (empty if the server needs none)", current.to_s) do |s|
          s.empty? || s.match?(ENV_NAME) ? nil : "an env var name such as MY_SERVER_KEY, not the key itself"
        end
        key.empty? ? nil : key
      end

      # Writes a preset's settings into cfg. An existing config whose settings match no preset can keep them.
      # @param cfg [Hash]
      # @param fresh [Boolean] cfg comes from the example, not an existing config.json
      # @return [String, nil] the preset chosen, nil when the current settings were kept
      def pick_mode(cfg, fresh)
        keys = Modes::ALL.keys
        current = Modes.current(cfg) unless fresh
        options = Modes::ALL.values.map { |name, text, _| "#{name}: #{text}" }
        keep = !fresh && current.nil?
        options << "Keep the current settings (review #{cfg['review'] || 'full'})" if keep
        default = keep ? options.size : keys.index(current || Modes::DEFAULT) + 1
        say "\nHow careful should runs be?"
        options.each_with_index { |o, i| say "  #{i + 1}) #{o}" }
        n = ask("Mode", default.to_s) { |s| s.match?(/\A\d+\z/) && s.to_i.between?(1, options.size) ? nil : "pick 1-#{options.size}" }.to_i
        return nil if n > keys.size

        Modes.apply(cfg, keys[n - 1])
        keys[n - 1]
      end

      # One model for every role, or a second one (often larger) for the planner and reviewers.
      # @param cfg [Hash]
      # @param profile [Hash] the first model's profile, already answered
      # @param primary [String] the first model's profile name
      # @param prefetched [Hash{String=>Array<String>}] already-fetched model lists keyed by base URL
      # @return [String, nil] the second profile's name, nil for one model
      def pick_models(cfg, profile, primary, prefetched: {})
        roles = cfg["roles"] ||= {}
        now = roles["planner"] if roles["planner"] && roles["planner"] != primary && cfg["profiles"][roles["planner"]]
        say "\nOne model for everything, or a second model for planning and review?"
        say "  1) One model for every role"
        say "  2) Two models: the planner and reviewers use the second (often a larger one), the implementer and fixer the first"
        n = ask("Models", now ? "2" : "1") { |s| %w[1 2].include?(s) ? nil : "pick 1-2" }
        return one_model(cfg, roles, primary) if n == "1"

        name = now || Modes::SECOND
        second = cfg["profiles"][name] ||= JSON.parse(JSON.generate(profile)).merge("contextTokens" => "probe")
        say "\nThe second model (planner, reviewer, verifier and tester)"
        second["baseUrl"] = strip_slash(ask("Server URL", second["baseUrl"]) { |s| url_problem(s) })
        second["apiKeyEnv"] = ask_key_env(second["apiKeyEnv"])
        second["model"] = pick_model(second["baseUrl"], second["model"], second["apiKeyEnv"], prefetched: prefetched)
        ctx = ask("Context length in tokens for the second model, or \"probe\" to measure it", second["contextTokens"].to_s) { |s| s.match?(CONTEXT) ? nil : "a number, or probe" }
        second["contextTokens"] = ctx == "probe" ? "probe" : ctx.to_i
        if second.values_at("baseUrl", "model") == profile.values_at("baseUrl", "model")
          say "  That is the first model again, so every role uses it."
          return one_model(cfg, roles, primary)
        end
        Modes.assign_second(cfg, name)
        name
      end

      # @return [nil]
      def one_model(cfg, roles, primary)
        Modes.assign_second(cfg, nil)
        cfg["profiles"].delete(Modes::SECOND) unless Modes::SECOND == primary || roles.value?(Modes::SECOND)
        nil
      end

      # @return [String]
      def pick_model(base_url, current, key_env, prefetched: {})
        key = key_env && @env[key_env]
        has_key = !key.nil? && !key.empty?
        ids = if !has_key && prefetched.key?(base_url) && !prefetched[base_url].empty?
                prefetched[base_url]
              else
                headers = has_key ? { "Authorization" => "Bearer #{key}" } : {}
                res = @http.get("#{base_url}/models", headers: headers, timeout: 5)
                if res.ok? && res.json.is_a?(Hash) && res.json["data"].is_a?(Array)
                  res.json["data"].filter_map { |m| m["id"] if m.is_a?(Hash) && m["id"].is_a?(String) }
                else
                  reason = res.ok? ? "unexpected response (not an OpenAI JSON model list; does the URL need /v1?)" : res.error_text
                  say "  Could not list models (#{reason}). Type the model id the server uses, or auto."
                  return ask("Model id", current.to_s.empty? ? "auto" : current) { |s| s.empty? ? "required" : nil }
                end
              end
        if ids.empty?
          say "  Could not list models (none found). Type the model id the server uses, or auto."
          return ask("Model id", current.to_s.empty? ? "auto" : current) { |s| s.empty? ? "required" : nil }
        end

        options = ids + ["auto (whichever model the server has loaded at run time)"]
        default = current == "auto" || !ids.include?(current) ? options.size : ids.index(current) + 1
        say "Models the server has:"
        options.each_with_index { |o, i| say "  #{i + 1}) #{o}" }
        n = ask("Model", default.to_s) { |s| s.match?(/\A\d+\z/) && s.to_i.between?(1, options.size) ? nil : "pick 1-#{options.size}" }.to_i
        n == options.size ? "auto" : ids[n - 1]
      rescue ModelUnavailableError, SystemCallError => e
        say "  Could not reach the server (#{e.message[0, 120]}). Type the model id, or auto."
        ask("Model id", current.to_s.empty? ? "auto" : current) { |s| s.empty? ? "required" : nil }
      end

      # @return [String, nil]
      def url_problem(s)
        return "an http(s) URL without spaces" if s.match?(/\s/)

        uri = URI.parse(s)
        valid_port = uri.port.nil? || uri.port.between?(1, 65_535)
        %w[http https].include?(uri.scheme) && uri.host && !uri.host.empty? && valid_port ? nil : "an http(s) URL such as http://127.0.0.1:8080/v1"
      rescue URI::InvalidURIError
        "not a URL"
      end

      # @return [void]
      def summary(cfg, profile, docs, mode, second)
        say "\nSummary"
        say "  server       #{profile['baseUrl']}"
        say "  model        #{profile['model']}"
        say "  context      #{profile['contextTokens']}"
        say "  api key env  #{profile['apiKeyEnv'] || 'none'}"
        if second
          p = cfg["profiles"][second]
          say "  second model #{p['model']} at #{p['baseUrl']} (#{Modes::SECOND_ROLES.join(', ')})"
        end
        say "  mode         #{mode ? Modes::ALL[mode][0] : 'current settings'} (review #{cfg['review'] || 'full'})"
        say "  docs         #{docs && docs['local'] ? docs['local'] : 'none (framework claims will abstain)'}"
      end

      # Asks until the block returns nil (no problem) for the answer.
      # @return [String]
      # @raise [Cancelled]
      def ask(question, default)
        loop do
          shown = default.to_s.empty? ? "" : " [#{default}]"
          @out.print("#{question}#{shown}: ")
          line = @input.gets
          raise Cancelled, "init cancelled (input ended)" if line.nil?

          answer = line.strip
          answer = default.to_s if answer.empty?
          problem = block_given? ? yield(answer) : nil
          return answer unless problem

          say "  #{problem}"
        end
      end

      # @return [Boolean]
      def yes?(question, default)
        ask("#{question} (y/n)", default ? "y" : "n") { |s| s.match?(/\A(?:y|yes|n|no)\z/i) ? nil : "answer y or n" }.match?(/\Ay/i)
      end

      # @return [void]
      def say(text)
        @out.puts(text)
      end
    end
  end
end
