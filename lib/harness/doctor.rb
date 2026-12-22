# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "ascii"
require_relative "config"
require_relative "errors"
require_relative "exec"
require_relative "gates/env"
require_relative "model/http"
require_relative "providers/detect"
require_relative "repo/git"
require_relative "repo/worktree"
require_relative "run"
require_relative "version"

module Harness
  # harness doctor and the app's Check setup: every reason a run would not start, found in one pass, each with
  # what to do. Nothing is written, installed or started, and no model is asked to generate: a server is only
  # asked for its model list. Keys are never read into the output, only whether the named variable is set (I12).
  class Doctor
    # One check. area: what was checked; ok: false for a problem; detail: what was found; fix: what to do, or nil;
    # command: expanded command for a gate check, or nil.
    Check = Data.define(:area, :ok, :detail, :fix, :command) do
      # @param command [String, nil]
      def initialize(command: nil, **rest)
        super
      end

      # @return [Hash]
      def to_json_hash
        h = { "area" => area, "ok" => ok, "detail" => detail, "fix" => fix }
        h["command"] = command if command
        h
      end
    end

    MIN_RUBY = "3.3"
    # First fixed release per series for ruby2shell (GHSA-34m4-m9fh-gqp5). The harness never reaches the bug (see
    # Ascii), so an affected Ruby is reported, not refused: other Ruby software on the machine may still be exposed.
    RUBY2SHELL_FIXED = { "3.3" => "3.3.14", "3.4" => "3.4.13", "4.0" => "4.0.10" }.freeze

    # @param config_path [String]
    # @param env [Hash{String=>String}]
    # @param repo [String, nil] the repository to check, or nil to skip the repository checks
    # @param http [Model::Http]
    def initialize(config_path:, env:, repo: nil, http: Model::Http.new)
      @config_path = config_path
      @env = env.to_h
      @repo = repo
      @http = http
    end

    # @return [Array<Check>] in a stable order: tools, config, models, repository, gates
    def checks
      out = [ruby, git]
      config = load_config(out)
      return out unless config

      models(config, out)
      repository(config, out) if @repo
      out
    end

    # @param checks [Array<Check>]
    # @return [Boolean] no problem found
    def self.ready?(checks) = checks.all?(&:ok)

    # @param version [String] a Ruby version, RUBY_VERSION by default
    # @return [String, nil] the fixed release to upgrade to when version has the ruby2shell bug, else nil
    #   (also nil below 3.3, which the minimum-version check already refuses)
    def self.ruby2shell_upgrade(version = RUBY_VERSION)
      v = Gem::Version.new(version)
      fixed = RUBY2SHELL_FIXED[v.segments.first(2).join(".")]
      fixed && v < Gem::Version.new(fixed) ? fixed : nil
    end

    private

    # @return [Check]
    def ruby
      ok = Gem::Version.new(RUBY_VERSION) >= Gem::Version.new(MIN_RUBY)
      return Check.new(area: "ruby", ok: false, detail: "Ruby #{RUBY_VERSION}", fix: "install Ruby #{MIN_RUBY} or newer") unless ok

      upgrade = self.class.ruby2shell_upgrade
      return Check.new(area: "ruby", ok: true, detail: "Ruby #{RUBY_VERSION}", fix: nil) unless upgrade

      Check.new(area: "ruby", ok: true,
                detail: "Ruby #{RUBY_VERSION} has the ruby2shell bug (GHSA-34m4-m9fh-gqp5). The harness does not reach it, " \
                        "but upgrade to #{upgrade} or newer for other Ruby software on this machine",
                fix: "upgrade Ruby to #{upgrade} or newer")
    end

    # Found on PATH only: doctor starts no process (I4 keeps those to known places).
    # @return [Check]
    def git
      path = Exec.resolve("git", path: env_get(@env, "PATH"), pathext: env_get(@env, "PATHEXT"))
      return Check.new(area: "git", ok: false, detail: "git was not found on PATH", fix: "install git") unless path

      Check.new(area: "git", ok: true, detail: "git found (#{path})", fix: nil)
    end

    # @return [Config, nil]
    def load_config(out)
      config = Config.load(@config_path, env: @env)
      out << Check.new(area: "config", ok: true, detail: File.basename(@config_path), fix: nil)
      config
    rescue ParseError, ConfigError => e
      out << Check.new(area: "config", ok: false, detail: e.message, fix: "run `harness init`, or fix the file")
      nil
    end

    # Each profile a role uses (and any fallback profile): its server answers, the model is there, the key's variable is set.
    # Multiple profiles are probed in parallel threads, preserving deterministic order.
    # @return [void]
    def models(config, out)
      used = config.roles.group_by { |_, name| name }.transform_values { |pairs| pairs.map(&:first) }
      targets = used.map { |name, roles| [name, "#{name} (#{roles.join(', ')})"] }
      seen = targets.to_h { |name, _| [name, true] }
      fallbacks = Hash.new { |h, k| h[k] = [] }
      queue = targets.map(&:first)
      until queue.empty?
        name = queue.shift
        fb = config.profiles.fetch(name).fallback
        next unless fb

        fallbacks[fb] << name
        next if seen.key?(fb)

        seen[fb] = true
        queue << fb
        targets << [fb, nil]
      end
      checks = targets.map do |name, label|
        who = label || "#{name} (fallback for #{fallbacks[name].join(', ')})"
        profile = config.profiles.fetch(name)
        Thread.new do
          key = profile.api_key_env && env_get(@env, profile.api_key_env)
          if profile.api_key_env && key.to_s.empty?
            Check.new(area: "model", ok: false, detail: "#{who}: #{profile.api_key_env} is not set",
                      fix: "set the environment variable #{profile.api_key_env} to the server's key")
          else
            model_check(profile, who, key)
          end
        end
      end.map(&:value)
      out.concat(checks)
    end

    # @return [Check]
    def model_check(profile, who, key)
      found = Providers::Detect.custom(http: @http, base_url: profile.base_url, key: key)
      unless found.up
        err = found.error.to_s
        fix = if err.match?(/HTTP 404|unexpected response|without a model list/i) && !profile.base_url.end_with?("/v1")
                "try #{profile.base_url}/v1 (OpenAI-compatible endpoints usually end in /v1), or fix baseUrl in #{File.basename(@config_path)}"
              else
                "start the model server, or fix baseUrl in #{File.basename(@config_path)}"
              end
        return Check.new(area: "model", ok: false, detail: "#{who}: #{profile.base_url} did not answer (#{err[0, 160]})", fix: fix)
      end
      if found.models.empty?
        return Check.new(area: "model", ok: false, detail: "#{who}: #{profile.base_url} lists no model",
                         fix: "load a model on the server")
      end
      if profile.model != "auto" && !found.models.include?(profile.model)
        return Check.new(area: "model", ok: false, detail: "#{who}: #{profile.model} is not among the server's models (#{found.models.first(5).join(', ')})",
                         fix: "load #{profile.model} on the server, or choose one it lists")
      end

      detail_model = if profile.model == "auto"
                       selected = found.models.reject { |id| id.match?(Model::Probe::EMBED_ID_RE) }.first || found.models.first
                       "auto, #{found.models.size} model(s) listed (selects #{selected})"
                     else
                       profile.model
                     end
      Check.new(area: "model", ok: true, detail: "#{who}: #{detail_model} at #{profile.base_url}", fix: nil)
    end

    # The checks intake runs, then whether each gate's tool is there.
    # @return [void]
    def repository(config, out)
      env = Gates::Env.build(@env, allow: config.gate_env_allow)
      git = Repo::Git.new(env: env)
      top = Repo::Worktree.top_level(@repo, git)
      problems = Run.problems(config, top, git)
      problems.each { |_, message| out << Check.new(area: "repository", ok: false, detail: message, fix: repo_fix_hint(message)) }
      stack = begin
        Run.detect_stack(config, top)
      rescue ConfigError
        nil
      end
      out << Check.new(area: "repository", ok: true, detail: "#{top}: git, clean, stack #{stack&.name}", fix: nil) if problems.empty?
      stack&.gates&.each_value { |gate| out << gate_check(gate, top, env) }
    rescue GitError => e
      out << Check.new(area: "repository", ok: false, detail: e.message, fix: "give the folder of a git repository")
    end

    # @return [String, nil]
    def repo_fix_hint(message)
      if message.match?(/uncommitted changes/i) then "commit or stash your changes before running"
      elsif message.match?(/is missing/i) then "install the project's dependencies"
      elsif message.match?(/detached|branch/i) then "check out a branch before running"
      end
    end

    # A gate's command is on PATH (or a relative/absolute path); for `npx -- tool`, the tool is in node_modules/.bin.
    # @return [Check]
    def gate_check(gate, top, env)
      cmd = gate.argv.first
      expanded = gate.baseline_argv.join(" ")
      has_sep = cmd.include?("/") || cmd.include?("\\")
      exists = Exec.resolve(cmd, path: env_get(env, "PATH"), pathext: env_get(env, "PATHEXT")) ||
               (has_sep && File.file?(File.expand_path(cmd, top))) ||
               File.file?(File.join(top, cmd))
      unless exists
        return Check.new(area: "gate", ok: false, detail: "#{gate.name}: #{cmd} was not found",
                         fix: "install #{cmd}, or change the gate's argv", command: expanded)
      end

      sep = gate.argv.index("--")
      tool = sep && Ascii.same?(File.basename(cmd, ".*"), "npx") ? gate.argv[sep + 1] : nil
      # Without node_modules the dependency check above already says what to run.
      if tool && File.directory?(File.join(top, "node_modules"))
        bins = [tool, "#{tool}.cmd"].map { |name| File.join(top, "node_modules", ".bin", name) }
        unless bins.any? { |b| File.file?(b) }
          optional = gate.blocking == false
          return Check.new(area: "gate", ok: optional, detail: "#{gate.name}: #{tool} is not installed in the project",
                           fix: "add #{tool} to the project's dependencies and install them#{optional ? ' (this gate does not block)' : ''}",
                           command: expanded)
        end
      end

      if (opt = gate.dangling_tests_option)
        return Check.new(area: "gate", ok: false,
                         detail: "#{gate.name}: option #{opt} before {tests} has no value when {tests} is empty (baseline/integration)",
                         fix: "add suiteArgv for baseline and integration, or remove #{opt} before {tests}",
                         command: expanded)
      end

      Check.new(area: "gate", ok: true, detail: "#{gate.name}: #{tool || File.basename(cmd)} found", fix: nil, command: expanded)
    end

    # @return [String, nil] case-insensitive env lookup
    def env_get(env, name)
      return env[name] if env.key?(name)

      env.find { |k, _| Ascii.same?(k.to_s, name) }&.last
    end
  end
end
