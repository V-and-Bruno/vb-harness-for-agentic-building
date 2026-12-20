# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "uri"
require_relative "../ascii"
require_relative "../errors"
require_relative "../exec"
require_relative "../model/http"

module Harness
  module Providers
    # One provider as found on this machine. up: its server answered; models: ids it serves (LM Studio, custom)
    # or has pulled (Ollama); cli: argv prefix of its command-line tool, or nil; error: why it is not usable.
    Provider = Data.define(:kind, :label, :base_url, :up, :models, :cli, :error) do
      # @return [Hash]
      def to_json_hash
        { "kind" => kind, "label" => label, "baseUrl" => base_url, "up" => up, "models" => models, "cli" => !cli.nil?, "error" => error }
      end
    end

    # Provider detection for onboarding (DESIGN.md 11.2): LM Studio, Ollama and a local server on :8080 are looked
    # for in parallel, each with a 2 s timeout; a custom OpenAI-compatible URL is probed on request. Nothing is
    # installed or started here.
    module Detect
      TIMEOUT = 2
      LMSTUDIO_URL = "http://127.0.0.1:1234/v1"
      OLLAMA_URL = "http://127.0.0.1:11434"
      LOCAL_URL = "http://127.0.0.1:8080/v1"

      # @param http [Model::Http]
      # @param env [Hash{String=>String}] PATH, PATHEXT, OLLAMA_HOST and the home folder, to find lms and ollama
      # @param clis [Hash{String=>Array<String>}] argv prefixes to use instead of looking ("lms", "ollama")
      # @param urls [Hash{String=>String}] base URLs to use instead of the defaults ("lmstudio", "ollama", "local")
      # @return [Array<Provider>] LM Studio, Ollama, and local :8080 server when reachable (or explicitly given)
      def self.local(http:, env: ENV, clis: {}, urls: {})
        lms = strip_slash(urls.fetch("lmstudio", LMSTUDIO_URL))
        oll = ollama_url(env, urls)
        ll = strip_slash(urls.fetch("local", LOCAL_URL))
        threads = [
          Thread.new { lmstudio(http, env, clis, lms) },
          Thread.new { ollama(http, env, clis, oll) },
          Thread.new { local_server(http, ll) }
        ]
        lm, ol, local_srv = threads.map(&:value)
        local_srv.up || urls.key?("local") ? [lm, ol, local_srv] : [lm, ol]
      end

      # @param http [Model::Http]
      # @param base_url [String] an OpenAI-compatible base URL
      # @param key [String, nil] the API key, read by the caller from the env var the user named (I12)
      # @return [Provider]
      def self.custom(http:, base_url:, key: nil)
        url = strip_slash(base_url)
        headers = key.nil? || key.empty? ? {} : { "Authorization" => "Bearer #{key}" }
        ids, error = list_models(http, url, headers)
        Provider.new(kind: "custom", label: "Custom", base_url: url, up: error.nil?, models: ids, cli: nil, error: error)
      end

      # @return [Provider]
      def self.lmstudio(http, env, clis, url)
        ids, error = list_models(http, url, {})
        cli = clis["lms"] || find_cli("lms", env, [home_bin(env, ".lmstudio", "lms")].compact)
        up = error.nil?
        error ||= "no model is loaded" if ids.empty?
        Provider.new(kind: "lmstudio", label: "LM Studio", base_url: url, up: up, models: ids, cli: cli, error: error)
      end

      # @return [Provider]
      def self.local_server(http, url)
        ids, error = list_models(http, url, {})
        up = error.nil?
        error ||= "no model is loaded" if ids.empty?
        Provider.new(kind: "local", label: "Local server", base_url: url, up: up, models: ids, cli: nil, error: error)
      end

      # @return [Provider]
      def self.ollama(http, env, clis, url)
        cli = clis["ollama"] || find_cli("ollama", env, ollama_fallbacks(env))
        res = http.get("#{url}/api/tags", timeout: TIMEOUT)
        unless res.ok?
          return Provider.new(kind: "ollama", label: "Ollama", base_url: "#{url}/v1", up: false, models: [], cli: cli,
                              error: "HTTP #{res.status}")
        end
        unless res.json.is_a?(Hash) && res.json["models"].is_a?(Array)
          return Provider.new(kind: "ollama", label: "Ollama", base_url: "#{url}/v1", up: false, models: [], cli: cli,
                              error: "unexpected response (expected JSON model list)")
        end

        names = res.json["models"].filter_map { |m| m["name"] if m.is_a?(Hash) && m["name"].is_a?(String) }
        error = names.empty? ? "no model is pulled" : nil
        Provider.new(kind: "ollama", label: "Ollama", base_url: "#{url}/v1", up: true, models: names, cli: cli, error: error)
      rescue ModelUnavailableError => e
        Provider.new(kind: "ollama", label: "Ollama", base_url: "#{url}/v1", up: false, models: [], cli: cli, error: e.message)
      end

      # @return [Array(Array<String>, String)] model ids, and an error or nil
      def self.list_models(http, base_url, headers)
        res = http.get("#{strip_slash(base_url)}/models", headers: headers, timeout: TIMEOUT)
        return [[], "HTTP #{res.status}: #{res.error_text[0, 200]}"] unless res.ok?
        return [[], "unexpected response (expected JSON model list)"] unless res.json.is_a?(Hash) && res.json["data"].is_a?(Array)

        [res.json["data"].filter_map { |m| m["id"] if m.is_a?(Hash) && m["id"].is_a?(String) }, nil]
      rescue ModelUnavailableError => e
        [[], e.message]
      end

      # @return [String]
      def self.strip_slash(url)
        url.to_s.sub(%r{/+\z}, "")
      end

      # Resolve Ollama's URL, honoring OLLAMA_HOST when urls does not override it.
      # @return [String]
      def self.ollama_url(env, urls)
        return strip_slash(urls["ollama"]) if urls.key?("ollama")

        raw = env_get(env, "OLLAMA_HOST").to_s.strip
        return OLLAMA_URL if raw.empty?

        with_scheme = raw.match?(%r{\Ahttps?://}i) ? raw : "http://#{raw}"
        uri = URI.parse(with_scheme)
        return OLLAMA_URL unless %w[http https].include?(uri.scheme) && uri.host && !uri.host.empty?

        host = case uri.host
               when "0.0.0.0" then "127.0.0.1"
               when "::", "[::]" then "[::1]"
               else uri.host.include?(":") && !uri.host.start_with?("[") ? "[#{uri.host}]" : uri.host
               end
        explicit_port = raw.match?(%r{:\d+(?:/|\z)})
        port = explicit_port ? uri.port : (uri.scheme == "https" ? 443 : 11_434)
        default_port = (uri.scheme == "https" && port == 443) || (uri.scheme == "http" && port == 80)
        path = strip_slash(uri.path)
        "#{uri.scheme}://#{host}#{default_port ? '' : ":#{port}"}#{path}"
      rescue URI::InvalidURIError
        OLLAMA_URL
      end

      # @return [String, nil] case-insensitive lookup (Windows "Path", "USERPROFILE", etc.)
      def self.env_get(env, name)
        return env[name] if env.respond_to?(:key?) && env.key?(name)

        env.find { |k, _| Ascii.same?(k.to_s, name) }&.last
      end

      # @return [Array<String>, nil] the tool as an argv prefix
      def self.find_cli(name, env, fallbacks)
        found = Exec.resolve(name, path: env_get(env, "PATH"), pathext: env_get(env, "PATHEXT"))
        return [found] if found

        hit = Array(fallbacks).find { |f| f && File.file?(f) }
        hit ? [hit] : nil
      end

      # @return [Array<String>] standard Windows/macOS/Unix Ollama binary paths
      def self.ollama_fallbacks(env)
        if Exec.windows?
          local = env_get(env, "LOCALAPPDATA")
          home = env_get(env, "USERPROFILE") || env_get(env, "HOME")
          [
            local && File.join(local, "Programs", "Ollama", "ollama.exe"),
            home && File.join(home, "AppData", "Local", "Programs", "Ollama", "ollama.exe")
          ].compact.uniq
        else
          %w[/Applications/Ollama.app/Contents/Resources/ollama /opt/homebrew/bin/ollama /usr/local/bin/ollama]
        end
      end

      # @return [String, nil] e.g. ~/.lmstudio/bin/lms(.exe)
      def self.home_bin(env, dir, name)
        home = env_get(env, "USERPROFILE") || env_get(env, "HOME")
        return nil unless home

        File.join(home, dir, "bin", Exec.windows? ? "#{name}.exe" : name)
      end
      private_class_method :lmstudio, :local_server, :ollama, :list_models, :strip_slash, :ollama_url, :env_get,
                           :find_cli, :ollama_fallbacks, :home_bin
    end
  end
end
