# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require_relative "../ascii"
require_relative "../errors"
require_relative "../exec"
require_relative "../gates/env"

module Harness
  module Providers
    # The provider CLI actions onboarding may run after a click (DESIGN.md 11.2): a fixed list of subcommands, argv
    # arrays through Harness::Exec (I3), model names checked before they reach argv. There is no other way to run a
    # command from the app.
    module Actions
      MODEL = %r{\A[\w.:/@-]{1,200}\z}
      # kind => action => [argv after the tool, takes a model name?, timeout in seconds]
      # Variables the provider tools read for their own settings, plus proxy/TLS/home env vars.
      TOOL_ENV = /\A(?:OLLAMA|LMS|LMSTUDIO|LM_STUDIO)_/i
      PASS_ENV = %w[HTTP_PROXY HTTPS_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR HOMEDRIVE HOMEPATH].freeze
      LIST = {
        "lmstudio" => { "server_start" => [%w[server start], false, 60], "ls" => [%w[ls --json], false, 30],
                        "load" => [%w[load -y], true, 600], "unload_all" => [%w[unload --all], false, 30],
                        "ps" => [%w[ps], false, 30] },
        "ollama" => { "list" => [%w[list], false, 30], "pull" => [%w[pull], true, 3600], "ps" => [%w[ps], false, 30] }
      }.freeze

      # What an action did. output is the tool's stdout and stderr, trimmed (full stdout for lms ls --json).
      Outcome = Data.define(:ok, :output)

      # @param kind [String] "lmstudio" or "ollama"
      # @param action [String] a key of LIST[kind]
      # @param model [String, nil] for load and pull
      # @return [Array<String>] the argv after the tool
      # @raise [ParseError] for anything not on the list
      def self.argv(kind, action, model = nil)
        spec = LIST.dig(kind, action) or raise ParseError, "no provider action #{kind}/#{action}"
        args, takes_model, = spec
        return args unless takes_model
        raise ParseError, "model name #{model.to_s[0, 60].inspect} is not allowed" unless model.is_a?(String) && model.match?(MODEL)

        args + [model]
      end

      # @param cli [Array<String>] the tool's argv prefix, from Detect
      # @param kind [String]
      # @param action [String]
      # @param model [String, nil]
      # @param env [Hash{String=>String}, ENV] the harness's environment; the tool gets a filtered copy (child_env)
      # @param chdir [String]
      # @return [Outcome]
      # @raise [ParseError]
      def self.run(cli:, kind:, action:, env:, chdir:, model: nil)
        args = argv(kind, action, model)
        r = Exec.run(cli + args, chdir: chdir, env: child_env(env), timeout: LIST.dig(kind, action)[2], max_output: 262_144)
        return Outcome.new(ok: true, output: r.stdout) if kind == "lmstudio" && action == "ls" && r.success?

        text = "#{r.stdout}\n#{r.stderr}".strip
        Outcome.new(ok: r.success?, output: text.size > 4000 ? text[-4000..] : text)
      rescue CommandNotFoundError, UnsafeArgumentError => e
        Outcome.new(ok: false, output: e.message)
      end

      # The tool's own settings (OLLAMA_HOST, OLLAMA_MODELS, ...) and proxy/TLS vars on top of the gates' base
      # environment; anything that looks like a key or token stays behind, as it does for gates (I5, I12).
      # @param env [Hash{String=>String}, ENV]
      # @return [Hash{String=>String}]
      def self.child_env(env)
        source = env.to_h
        own = source.keys.select do |k|
          (k.match?(TOOL_ENV) || PASS_ENV.any? { |p| Ascii.same?(p, k) }) && !k.match?(Gates::Env::SECRET)
        end
        Gates::Env.build(source, allow: own)
      end

      # Models LM Studio has downloaded, from `lms ls --json` (excluding embedding models).
      # @param output [String]
      # @return [Array<String>] model keys
      def self.lms_models(output)
        list = parse_json_array(output.to_s)
        Array(list).filter_map do |m|
          next unless m.is_a?(Hash) && m["type"] != "embedding"

          raw = m["modelKey"] || m["path"]
          raw.tr("\\", "/") if raw.is_a?(String)
        end.select { |k| k.match?(MODEL) }
      end

      # Parse the first JSON array in output, ignoring non-JSON lines such as [WARN] prefixes.
      # @return [Array, nil]
      def self.parse_json_array(output)
        parsed = begin
          JSON.parse(output)
        rescue JSON::ParserError
          nil
        end
        return parsed if parsed.is_a?(Array)

        pos = 0
        while (start = output.index("[", pos))
          pos = start + 1
          depth = 0
          in_string = false
          escaped = false
          j = start
          while j < output.length
            ch = output[j]
            if in_string
              if escaped then escaped = false
              elsif ch == "\\" then escaped = true
              elsif ch == '"' then in_string = false
              end
            elsif ch == '"'
              in_string = true
            elsif ch == "["
              depth += 1
            elsif ch == "]"
              depth -= 1
              if depth.zero?
                cand = begin
                  JSON.parse(output[start..j])
                rescue JSON::ParserError
                  nil
                end
                return cand if cand.is_a?(Array)

                break
              end
            end
            j += 1
          end
        end
        nil
      end
      private_class_method :parse_json_array
    end
  end
end
