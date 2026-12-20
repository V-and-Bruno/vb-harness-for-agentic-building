# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "test_helper"
require "fileutils"
require "json"
require "tmpdir"

class ConfigTest < Minitest::Test
  BASE = { "baseUrl" => "http://127.0.0.1:8080/v1" }.freeze

  def parse(raw, env: {})
    Harness::Config.parse(raw, env: env)
  end

  def error(raw)
    assert_raises(Harness::ParseError) { parse(raw) }.message
  end

  def test_defaults_from_the_spec
    c = parse({ "profiles" => { "default" => BASE } })
    p = c.profiles["default"]
    assert_equal ["auto", "probe", 4000, 900, nil], [p.model, p.context_tokens, p.max_output_tokens, p.timeout_sec, p.api_key_env]
    assert_equal %w[probe low], [p.thinking.control, p.thinking.effort]
    assert_equal [3, 3, 2, 20, 6, 2, 4096, 204_800, 60, 3], c.limits.to_h.values
    assert_equal "full", c.review
    assert_equal false, c.dry_run
    assert(Harness::Model::ROLES.all? { |r| c.roles[r] == "default" })
  end

  def test_config_example_parses_and_uses_only_placeholders
    raw = JSON.parse(File.read(File.join(TestSupport::ROOT, "config.example.json")))
    c = parse(raw)
    assert_equal "http://127.0.0.1:8080/v1", c.profiles["default"].base_url
    assert_nil c.profiles["default"].api_key_env
  end

  def test_config_example_ships_the_astro_stack
    c = parse(JSON.parse(File.read(File.join(TestSupport::ROOT, "config.example.json"))))
    astro = c.stacks.fetch("astro")
    assert_equal %w[build e2e format lint typecheck unit], astro.gates.keys.sort
    assert_equal %w[lint typecheck], astro.always_gates
    assert_equal %w[integration integration], %w[build e2e].map { |g| astro.gates[g].phase }
    assert_includes astro.protected_paths, ".husky/**"
    assert_includes astro.protected_paths, ".git/**"
  end

  def test_role_defaults_follow_the_named_roles
    c = parse({ "profiles" => { "small" => BASE, "big" => BASE },
                "roles" => { "planner" => "big", "implementer" => "small", "reviewer" => "big" } })
    assert_equal %w[small big small], %i[fixer verifier summarizer].map { |r| c.roles[r] }
    assert_equal "small", c.profile_for(:fixer).name
  end

  def test_precise_errors
    assert_equal "profiles.default.baseUrl: expected http(s) URL, got nil", error({ "profiles" => { "default" => {} } })
    assert_equal "profiles.default.thinking.control: expected one of probe, chat_template_kwargs, reasoning_effort, " \
                 "budget, none, got \"on\"",
                 error({ "profiles" => { "default" => BASE.merge("thinking" => { "control" => "on" }) } })
    assert_match(/\Aroles.planner: no profile named "big"/, error({ "profiles" => { "default" => BASE }, "roles" => { "planner" => "big" } }))
    assert_match(/\AmaxFixRounds: expected integer >= 1/, error({ "profiles" => { "default" => BASE }, "maxFixRounds" => 0 }))
    assert_match(/\Amaxfixrounds: unknown key/, error({ "profiles" => { "default" => BASE }, "maxfixrounds" => 2 }))
    assert_equal "profiles: at least one profile is required", error({ "profiles" => {} })
  end

  def test_api_key_env_must_be_a_variable_name_not_a_key
    msg = error({ "profiles" => { "default" => BASE.merge("apiKeyEnv" => "abc-123 secret") } })
    assert_includes msg, "not the key itself"
    refute_includes msg, "abc-123", "the error never echoes what may be a key (I12)"
    assert_equal "MY_KEY", parse({ "profiles" => { "default" => BASE.merge("apiKeyEnv" => "MY_KEY") } }).profiles["default"].api_key_env
  end

  def test_fallback_must_name_another_profile
    assert_match(/cannot name itself/, error({ "profiles" => { "default" => BASE.merge("fallback" => "default") } }))
    assert_match(/no profile named "gone"/, error({ "profiles" => { "default" => BASE.merge("fallback" => "gone") } }))
  end

  def test_swap_commands_are_argv_arrays
    c = parse({ "profiles" => { "default" => BASE.merge("swap" => { "start" => %w[server start] }) } })
    assert_equal %w[server start], c.profiles["default"].swap.start
    assert_match(/swap.start: expected array of strings/, error({ "profiles" => { "default" => BASE.merge("swap" => { "start" => "server start" }) } }))
  end

  def test_env_overrides_base_url_and_model
    env = { "HARNESS_LOCAL_GPU_BASE_URL" => "http://127.0.0.1:9000/v1", "HARNESS_LOCAL_GPU_MODEL" => "picked" }
    p = parse({ "profiles" => { "local-gpu" => BASE } , "roles" => { "planner" => "local-gpu", "implementer" => "local-gpu", "reviewer" => "local-gpu" } }, env: env).profiles["local-gpu"]
    assert_equal ["http://127.0.0.1:9000/v1", "picked"], [p.base_url, p.model]
  end

  def test_load_reports_missing_and_invalid_files
    Dir.mktmpdir do |dir|
      path = File.join(dir, "config.json")
      assert_match(/config.json not found/, assert_raises(Harness::ParseError) { Harness::Config.load(path) }.message)
      File.write(path, "{ nope")
      assert_match(/not valid JSON/, assert_raises(Harness::ParseError) { Harness::Config.load(path) }.message)
      File.write(path, JSON.generate({ "profiles" => { "default" => BASE } }))
      assert_equal "default", Harness::Config.load(path, env: {}).profile_for(:planner).name
    end
  end

  def test_stacks_are_parsed_into_gates
    c = parse({ "profiles" => { "default" => BASE },
                "stacks" => { "astro" => { "gates" => { "typecheck" => { "argv" => %w[npx astro check], "parser" => "astro_check" } },
                                           "alwaysGates" => ["typecheck"] } } })
    assert_equal %w[npx astro check], c.stacks["astro"].gates["typecheck"].argv
    assert_match(/\Astacks.astro.gates.lint.parser: expected one of/,
                 error({ "profiles" => { "default" => BASE },
                         "stacks" => { "astro" => { "gates" => { "lint" => { "argv" => ["x"], "parser" => "pylint" } } } } }))
  end

  def test_url_thinking_effort_empty_env_figma_token_cycles_and_projects
    assert_match(/baseUrl/, error({ "profiles" => { "default" => { "baseUrl" => "http://127.0.0.1:8080/v1 bad" } } }))
    assert_match(/baseUrl/, error({ "profiles" => { "default" => { "baseUrl" => "http://127.0.0.1:99999/v1" } } }))
    assert_match(/thinking.effort/, error({ "profiles" => { "default" => BASE.merge("thinking" => { "effort" => "ultra" }) } }))

    env = { "HARNESS_DEFAULT_BASE_URL" => "", "HARNESS_DEFAULT_MODEL" => "" }
    p = parse({ "profiles" => { "default" => BASE.merge("model" => "kept") } }, env: env).profiles["default"]
    assert_equal ["http://127.0.0.1:8080/v1", "kept"], [p.base_url, p.model]

    msg = error({ "profiles" => { "default" => BASE }, "figmaTokenEnv" => "figd-secret-value" })
    refute_includes msg, "figd-secret-value"
    assert_includes msg, "not the token itself"

    assert_match(/fallback cycle/, error({ "profiles" => { "a" => BASE.merge("fallback" => "b"), "b" => BASE.merge("fallback" => "a") } }))

    abs = File.expand_path("repo")
    assert_match(/duplicate project name/, error({ "profiles" => { "default" => BASE },
                                                   "projects" => [{ "name" => "p1", "path" => abs }, { "name" => "p1", "path" => abs }] }))
    assert_match(/absolute path/, error({ "profiles" => { "default" => BASE },
                                          "projects" => [{ "name" => "p1", "path" => "relative/path" }] }))
  end

  def test_modes_defaults_and_primary_profile
    assert_equal "balanced", Harness::Modes.current({ "review" => "light" })
    assert_equal "quick", Harness::Modes.current({ "review" => "off", "maxFixRounds" => 2 })
    assert_nil Harness::Modes.current({})
    cfg = { "profiles" => { "main" => BASE, "big" => BASE }, "roles" => { "implementer" => "main" } }
    Harness::Modes.assign_second(cfg, "big")
    assert_equal "big", Harness::Modes.second(cfg)
    assert_equal "big", cfg["roles"]["tester"]
    Harness::Modes.assign_second(cfg, nil)
    assert_nil Harness::Modes.second(cfg)
    assert_equal "main", cfg["roles"]["tester"]
  end

  def test_providers_detect_setup_and_actions_fixes
    # Detect strips trailing slashes, rejects HTML 200, respects OLLAMA_HOST.
    fake_http = Object.new
    seen_urls = []
    fake_http.define_singleton_method(:get) do |url, **_kw|
      seen_urls << url
      if url.include?("/api/tags")
        Harness::Model::Http::Response.new(status: 200, body: "<html>hi</html>", json: nil)
      else
        Harness::Model::Http::Response.new(status: 200, body: "<html>nope</html>", json: nil)
      end
    end
    found = Harness::Providers::Detect.local(http: fake_http, env: { "OLLAMA_HOST" => "127.0.0.1:11435/" }, clis: { "lms" => ["lms"], "ollama" => ["ollama"] },
                                             urls: { "lmstudio" => "http://127.0.0.1:1234/v1///", "local" => "http://127.0.0.1:8080/v1/" })
    refute found[0].up
    refute found[1].up
    refute found[2].up
    assert_includes seen_urls, "http://127.0.0.1:1234/v1/models"
    assert_includes seen_urls, "http://127.0.0.1:11435/api/tags"
    assert_includes seen_urls, "http://127.0.0.1:8080/v1/models"

    # Setup resets probe fields on model/URL change, guards second overwriting implementer, rejects corrupt JSON.
    Dir.mktmpdir do |dir|
      path = File.join(dir, "config.json")
      Harness::Providers::Setup.use(path: path, name: "my_local", base_url: "http://127.0.0.1:8080/v1///", model: "m1")
      cfg = JSON.parse(File.read(path))
      assert_equal "http://127.0.0.1:8080/v1", cfg["profiles"]["my_local"]["baseUrl"]
      cfg["profiles"]["my_local"]["contextTokens"] = 32_768
      cfg["profiles"]["my_local"]["thinking"]["control"] = "reasoning_effort"
      File.write(path, JSON.generate(cfg))
      Harness::Providers::Setup.use(path: path, name: "my_local", base_url: "http://127.0.0.1:8080/v1", model: "m2")
      updated = JSON.parse(File.read(path))["profiles"]["my_local"]
      assert_equal "probe", updated["contextTokens"]
      assert_equal "probe", updated["thinking"]["control"]

      planning_path = File.join(dir, "planning.json")
      Harness::Providers::Setup.use(path: planning_path, name: "planning", base_url: "http://127.0.0.1:8080/v1", model: "m1")
      assert_raises(Harness::ParseError) do
        Harness::Providers::Setup.use(path: planning_path, name: "planning", base_url: "http://127.0.0.1:8080/v1", model: "m2", second: true)
      end

      corrupt = File.join(dir, "bad.json")
      File.write(corrupt, "{bad")
      assert_raises(Harness::ParseError) { Harness::Providers::Setup.update(path: corrupt, mode: "quick") }
    end

    # Actions.lms_models handles [WARN] prefix and Windows backslashes; child_env preserves proxy/TLS/home vars.
    assert_equal ["vendor/model"], Harness::Providers::Actions.lms_models("[WARN] notice\n[{\"type\":\"llm\",\"path\":\"vendor\\\\model\"}]")
    env = Harness::Providers::Actions.child_env({ "PATH" => "/bin", "HTTPS_PROXY" => "http://proxy", "SSL_CERT_FILE" => "/cert",
                                                  "HOMEDRIVE" => "C:", "HOMEPATH" => "\\Users\\x", "OPENAI_API_KEY" => "secret" })
    assert_equal "http://proxy", env["HTTPS_PROXY"]
    assert_equal "/cert", env["SSL_CERT_FILE"]
    assert_equal "C:", env["HOMEDRIVE"]
    assert_equal "\\Users\\x", env["HOMEPATH"]
    refute env.key?("OPENAI_API_KEY")
  end
end
