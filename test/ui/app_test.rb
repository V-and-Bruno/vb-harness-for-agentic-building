# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

# The app's API: chats, model switching, streamed Chat replies, Build runs with SSE replay from a seq, answers,
# the report, and provider onboarding against fake servers and fake lms and ollama tools.

require_relative "../test_helper"
require_relative "../support/review_run"
require_relative "../support/ui_client"
require "json"
require "timeout"
require "tmpdir"

class UIAppTest < Minitest::Test
  C = TestSupport::UIClient
  F = TestSupport::RunFixture
  RR = TestSupport::ReviewRun
  Fake = TestSupport::FakeLlmServer
  # Stands in for lms and ollama: answers the fixed subcommands.
  FAKE_CLI = <<~RUBY
    case ARGV.join(" ")
    when "ls --json" then puts '[{"type":"llm","modelKey":"local/coder-7b"},{"type":"embedding","modelKey":"local/embed-v1"},{"modelKey":"bad key"}]'
    when /\\Aload -y / then puts "loaded \#{ARGV.last}"
    when "unload --all" then puts "unloaded all"
    when /\\Apull / then puts "pulled \#{ARGV.last}"
    when "server start" then puts "server started"
    when "list" then puts "key=\#{ENV.key?('HARNESS_TEST_API_KEY')} host=\#{ENV['OLLAMA_HOST']}"
    else puts "ran \#{ARGV.join(' ')}"
    end
  RUBY

  def setup
    @tmp = Dir.mktmpdir("harness-ui-app-")
    @home = File.join(@tmp, "home")
    FileUtils.mkdir_p(@home)
    @token = "a" * 64
  end

  def teardown
    @server&.stop
    [@model, @lms, @ollama].compact.each(&:stop)
    FileUtils.rm_rf(@tmp)
  end

  def start(config: nil, env: ENV.to_h, clis: {}, urls: { "lmstudio" => "http://127.0.0.1:9/v1", "ollama" => "http://127.0.0.1:9" })
    File.write(File.join(@home, "config.json"), JSON.generate(config)) if config
    factory = lambda do |cfg, home, run_env = env|
      Harness::Pipeline.new(config: cfg, home: home, env: run_env, client_factory: ->(store) { F.client(cfg, store) })
    end
    app = Harness::UI::App.new(config_path: File.join(@home, "config.json"), token: @token, env: env, pipeline_for: factory,
                               clis: clis, urls: urls)
    @server = Harness::UI::Server.new(app: app, port: 0, token: @token)
    @server.start
    @port = @server.port
  end

  def post(path, body = {}) = C.post(@port, @token, path, body)
  def get(path) = C.request(@port, "GET", path)

  def sse_reply(*pieces)
    lines = pieces.map { |delta| "data: #{JSON.generate({ 'choices' => [{ 'delta' => delta }] })}\n\n" }
    [200, "#{lines.join}data: #{JSON.generate({ 'choices' => [{ 'delta' => {}, 'finish_reason' => 'stop' }] })}\n\ndata: [DONE]\n\n"]
  end

  def test_chats_rename_delete_and_model_switch
    @model = Fake.new(models: [{ "id" => "model-a" }, { "id" => "model-b" }])
    start(config: RR.raw_config(@model.base_url))
    state = get("/api/state").json
    assert_equal ["default · model-a", "default · model-b"], state["models"].map { |m| m["label"] }
    assert_equal "claim refuted by code", state["reasons"]["verify.refuted_by_code"]
    chat = post("/api/chats", { "model" => { "profile" => "default", "model" => "model-a" } }).json
    id = chat["id"]
    assert_equal({ "profile" => "default", "model" => "model-a" }, chat["model"])
    assert_equal "Pricing", post("/api/chats/#{id}/rename", { "title" => " Pricing " }).json["title"]
    post("/api/chats/#{id}/send", { "text" => "hello", "mode" => "chat" })
    switched = post("/api/chats/#{id}/model", { "profile" => "default", "model" => "model-b" }).json
    assert_equal "Model switched to default · model-b", switched["messages"].last["content"]
    cleared = post("/api/chats/#{id}/clear").json
    assert_empty cleared["messages"]
    assert_nil cleared["summary"]
    assert_equal "Pricing", cleared["title"]
    assert_equal 0, get("/api/context?profile=default&model=model-b&chat=#{id}").json["used"]
    assert_equal 400, post("/api/chats/#{id}/model", { "profile" => "nope", "model" => "x" }).status
    assert_equal [id], get("/api/chats").json.map { |c| c["id"] }
    assert_equal 200, post("/api/chats/#{id}/delete").status
    assert_empty get("/api/chats").json
    assert_equal 404, get("/api/chats/#{id}").status
    assert_equal 404, get("/api/chats/..%2Fconfig").status
  end

  def test_chat_probes_the_switched_model_not_an_unloaded_default
    @model = Fake.new(models: [{ "id" => "model-b" }]) { |body, _n| body["stream"] ? sse_reply({ "content" => "From B." }) : Fake.ok("OK") }
    cfg = RR.raw_config(@model.base_url)
    cfg["profiles"]["default"]["model"] = "unloaded-a"
    start(config: cfg)
    id = post("/api/chats", { "model" => { "profile" => "default", "model" => "model-b" } }).json["id"]
    stream = post("/api/chats/#{id}/send", { "text" => "Hello", "mode" => "chat" }).json["stream"]
    events = get("/api/streams/#{stream}").events
    assert_equal "From B.", events.select { |e, _| e == "text" }.map { |_, d| d["text"] }.join
    assert_equal "done", events.last.first
  end

  # Settings → How runs work → Advanced configuration: the whole config.json, written only when it is valid.
  def test_the_advanced_configuration_is_saved_only_when_valid
    @model = Fake.new(models: [{ "id" => "model-a" }])
    start(config: RR.raw_config(@model.base_url))
    path = File.join(@home, "config.json")
    before = File.read(path)
    assert_equal before, get("/api/config").json["text"]

    bad_json = post("/api/config", { "text" => "{ not json" })
    assert_equal 400, bad_json.status
    assert_match(/not valid JSON/, bad_json.json["error"])
    unknown = post("/api/config", { "text" => JSON.generate(JSON.parse(before).merge("colour" => "blue")) })
    assert_equal 400, unknown.status
    assert_match(/colour/, unknown.json["error"])
    assert_equal 400, post("/api/config", { "text" => "[1, 2]" }).status
    assert_equal before, File.read(path), "nothing invalid was written"

    edited = JSON.parse(before).merge("requireGreenBaseline" => true)
    assert_equal 200, post("/api/config", { "text" => JSON.pretty_generate(edited) }).status
    assert_equal true, JSON.parse(File.read(path))["requireGreenBaseline"]
  end

  # Deleting a chat whose build is still going would leave the build with no card: refused until it stops.
  def test_a_chat_with_a_build_still_going_is_not_deleted
    @model = Fake.new(models: [{ "id" => "model-a" }])
    start(config: RR.raw_config(@model.base_url))
    id = post("/api/chats", { "model" => { "profile" => "default", "model" => "model-a" } }).json["id"]
    run = "r20260101-000000-abcd"
    Harness::UI::Chats.new(File.join(@home, "chats")).append(id, { "role" => "build", "runId" => run, "project" => "p" })
    store = Harness::State::RunStore.new(runs_dir: File.join(@home, "runs"), run_id: run)
    FileUtils.mkdir_p(store.dir)
    store.update_run({ "status" => "running" })
    File.write(store.lock_path, JSON.generate({ "pid" => Process.pid }))

    refused = post("/api/chats/#{id}/delete")
    assert_equal 409, refused.status
    assert_match(/stop it first/, refused.json["error"])
    store.update_run({ "status" => "failed" })
    assert_equal 200, post("/api/chats/#{id}/delete").status
    assert_empty get("/api/chats").json
  end

  JPEG = "data:image/jpeg;base64,#{["\xFF\xD8\xFF\xE0picture".b].pack('m0')}".freeze

  # Pictures go to a model that was measured to see them, and to no other; what was sent is checked first.
  def test_pictures_reach_only_a_model_that_sees_them
    sees = true
    colours = Harness::Model::Probe::IMAGES
    @model = Fake.new do |body, _n|
      last = body["messages"].last["content"]
      colour = last.is_a?(Array) && colours.find { |_, data| last.last.dig("image_url", "url").to_s.end_with?(data) }
      if body["stream"] then sse_reply({ "content" => "A blue button." })
      elsif colour then sees ? Fake.ok(colour.first) : Fake.error(400, "no pictures here")
      else Fake.ok("OK")
      end
    end
    start(config: { "profiles" => { "default" => { "baseUrl" => @model.base_url, "model" => "test-model" } } })
    assert_equal({ "images" => true, "tools" => false }, get("/api/abilities?profile=default&model=test-model").json)
    chat = post("/api/chats").json["id"]
    ["data:text/html;base64,PGI+", "https://example.com/x.png", "data:image/png;base64,#{["<svg/>"].pack('m0')}", "data:image/svg+xml;base64,PHN2Zz4="].each do |bad|
      assert_equal 400, post("/api/chats/#{chat}/send", { "text" => "look", "mode" => "chat", "images" => [bad] }).status, bad
    end
    assert_equal 400, post("/api/chats/#{chat}/send", { "text" => "look", "mode" => "chat", "images" => [JPEG] * 4 }).status, "at most 3"
    assert_equal 400, post("/api/chats/#{chat}/send", { "text" => "look", "mode" => "build", "images" => [JPEG] }).status, "Build takes words"

    out = post("/api/chats/#{chat}/send", { "text" => "What is this?", "mode" => "chat", "images" => [JPEG] }).json
    get("/api/streams/#{out['stream']}")
    asked = @model.chat_bodies.reverse.find { |b| b["stream"] }["messages"].last["content"]
    assert_equal [{ "type" => "text", "text" => "What is this?" }, { "type" => "image_url", "image_url" => { "url" => JPEG } }], asked
    assert_equal [JPEG], get("/api/chats/#{chat}").json["messages"].first["images"]
    only = post("/api/chats/#{chat}/send", { "text" => "", "mode" => "chat", "images" => [JPEG] })
    assert_equal 200, only.status, "a picture alone is a message"

    sees = false
    FileUtils.rm_rf(File.join(@home, ".cache"))
    assert_equal({ "images" => false, "tools" => false }, get("/api/abilities?profile=default&model=test-model").json)
    refused = post("/api/chats/#{chat}/send", { "text" => "and this?", "mode" => "chat", "images" => [JPEG] })
    assert_equal [400, "this model cannot see pictures"], [refused.status, refused.json["error"]]
    text = post("/api/chats/#{chat}/send", { "text" => "So?", "mode" => "chat" }).json
    get("/api/streams/#{text['stream']}")
    first = @model.chat_bodies.reverse.find { |b| b["stream"] }["messages"].find { |m| m["content"].to_s.include?("What is this?") }
    assert_equal "What is this?\n\n#{Harness::UI::Conversation::UNSEEN}", first["content"], "a chat moved to a model that cannot see them says so"
  end

  def test_a_chat_reply_streams_text_and_thinking_and_is_saved
    @model = Fake.new { |_body, _n| sse_reply({ "reasoning_content" => "Let me think." }, { "content" => "Hel" }, { "content" => "lo <thi" }, { "content" => "nk>inline</think>!" }) }
    start(config: RR.raw_config(@model.base_url))
    id = post("/api/chats", {}).json["id"]
    stream = post("/api/chats/#{id}/send", { "text" => "Say hello", "mode" => "chat" }).json["stream"]
    events = get("/api/streams/#{stream}").events
    assert_equal "Hello !", events.select { |e, _| e == "text" }.map { |_, d| d["text"] }.join
    assert_equal "Let me think.inline", events.select { |e, _| e == "thinking" }.map { |_, d| d["text"] }.join
    assert_equal ["done", "stop"], [events.last[0], events.last[1]["finish"]]
    took = events.last[1]["thinkingMs"]
    assert_kind_of Integer, took, "the page shows \"Thought for 12s\""
    chat = get("/api/chats/#{id}").json
    assert_equal "Say hello", chat["title"]
    assert_equal [%w[user Say\ hello], ["assistant", "Hello !"]], chat["messages"].map { |m| [m["role"], m["content"]] }
    assert_equal "Let me think.inline", chat["messages"].last["thinking"]
    assert_equal took, chat["messages"].last["thinkingMs"], "kept, so an old reply still says how long it thought"
    body = @model.chat_bodies.last
    assert body["stream"]
    assert_equal %w[system user], body["messages"].map { |m| m["role"] }
  end

  def test_the_thinking_timer_runs_from_the_first_thought_to_the_first_answer
    now = 10.0
    timer = Harness::UI::Conversation::ThinkingTimer.new(-> { now })
    timer.piece("text")
    assert_nil timer.ms, "an answer before any thinking: the reply did not think"
    timer.piece("thinking")
    now = 14.2
    timer.piece("thinking")
    now = 15.0
    timer.piece("text")
    now = 30.0
    timer.piece("thinking")
    timer.piece("text")
    assert_equal 5000, timer.ms, "inline <think> after the answer started does not stretch it"
    only = Harness::UI::Conversation::ThinkingTimer.new(-> { now })
    only.piece("thinking")
    now = 33.5
    only.piece("thinking")
    assert_equal 3500, only.ms, "no answer came: up to the last thought"
  end

  def length_reply(*pieces)
    lines = pieces.map { |delta| "data: #{JSON.generate({ 'choices' => [{ 'delta' => delta }] })}

" }
    [200, "#{lines.join}data: #{JSON.generate({ 'choices' => [{ 'delta' => {}, 'finish_reason' => 'length' }] })}

data: [DONE]

"]
  end

  def thinking_config(control)
    cfg = RR.raw_config(@model.base_url)
    cfg["profiles"]["default"]["thinking"] = { "control" => control, "effort" => "low", "budgetTokens" => nil }
    cfg
  end

  def test_a_reply_that_only_thought_is_asked_again_with_thinking_off
    @model = Fake.new do |body, _n|
      if body["chat_template_kwargs"] then sse_reply({ "content" => "Plan: three tasks." })
      else length_reply({ "reasoning_content" => "Let me think at length..." })
      end
    end
    start(config: thinking_config("chat_template_kwargs"))
    id = post("/api/chats", {}).json["id"]
    stream = post("/api/chats/#{id}/send", { "text" => "Plan it", "mode" => "chat" }).json["stream"]
    events = get("/api/streams/#{stream}").events
    assert_includes events.map(&:first), "notice"
    assert_equal ["done", "stop"], [events.last[0], events.last[1]["finish"]]
    first, second = @model.chat_bodies.select { |b| b["stream"] }.last(2)
    assert_nil first["chat_template_kwargs"]
    assert_equal({ "enable_thinking" => false }, second["chat_template_kwargs"])
    saved = get("/api/chats/#{id}").json["messages"].last
    assert_equal ["Plan: three tasks.", true], saved.values_at("content", "retried")
    assert_equal "Let me think at length...", saved["thinking"]
  end

  def test_a_reply_that_never_answers_is_an_error_not_an_empty_message
    @model = Fake.new { |_body, _n| length_reply({ "reasoning_content" => "Still thinking..." }) }
    start(config: thinking_config("none"))
    id = post("/api/chats", {}).json["id"]
    stream = post("/api/chats/#{id}/send", { "text" => "Plan it", "mode" => "chat" }).json["stream"]
    events = get("/api/streams/#{stream}").events
    refute_includes events.map(&:first), "notice", "with no way to turn thinking off there is nothing to retry"
    assert_equal "error", events.last.first
    assert_match(/whole output allowance .* on thinking and gave no answer/, events.last.last["error"])
    assert_equal %w[user], get("/api/chats/#{id}").json["messages"].map { |m| m["role"] }, "no empty reply is saved"
  end

  def test_old_messages_become_a_summary_when_the_context_is_small
    @model = Fake.new do |body, _n|
      if body["messages"].first["content"].start_with?("You summarize")
        sse_reply({ "content" => "Earlier: they talked about prices." })
      else
        sse_reply({ "content" => "ok" })
      end
    end
    cfg = RR.raw_config(@model.base_url)
    cfg["profiles"]["default"].merge!("contextTokens" => 2048, "maxOutputTokens" => 500)
    start(config: cfg)
    id = post("/api/chats", {}).json["id"]
    3.times do |i|
      stream = post("/api/chats/#{id}/send", { "text" => "message #{i} #{'x' * 900}", "mode" => "chat" }).json["stream"]
      get("/api/streams/#{stream}")
    end
    last = @model.chat_bodies.reverse.find { |b| !b["messages"].first["content"].start_with?("You summarize") }
    assert_includes last["messages"][1]["content"], "Summary of the earlier conversation:\nEarlier: they talked about prices."
    assert_includes last["messages"].last["content"], "message 2"
    refute(last["messages"].any? { |m| m["content"].include?("message 0") }, "the oldest message is summarised, not sent")
    assert_equal "Earlier: they talked about prices.", get("/api/chats/#{id}").json.dig("summary", "text")
  end

  def test_manual_compact_summarizes_the_chat_and_reduces_context_usage
    @model = Fake.new do |body, _n|
      if body["messages"].first["content"].start_with?("You summarize")
        sse_reply({ "content" => "Short recap." })
      else
        sse_reply({ "content" => "ok" })
      end
    end
    start(config: RR.raw_config(@model.base_url))
    id = post("/api/chats", {}).json["id"]
    stream = post("/api/chats/#{id}/send", { "text" => "Long discussion #{'word ' * 200}", "mode" => "chat" }).json["stream"]
    get("/api/streams/#{stream}")
    before = get("/api/context?profile=default&model=test-model&chat=#{id}").json["used"]
    compacted = post("/api/chats/#{id}/compact", {})
    assert_equal 200, compacted.status, compacted.body
    assert_equal "Short recap.", compacted.json.dig("summary", "text")
    after = get("/api/context?profile=default&model=test-model&chat=#{id}").json["used"]
    assert_operator after, :<, before, "compacting frees estimated context"
    assert_equal 0, get("/api/context?profile=default&model=test-model&chat=missing").json["used"], "unknown chat does not 500"
    assert_equal 400, post("/api/chats/#{id}/compact", {}).status, "nothing new to compact"
    s = get("/api/settings").json
    assert_equal({ "env" => "FIGMA_TOKEN", "set" => false }, s["figma"])
    assert_equal "quick", post("/api/settings", { "mode" => "quick" }).json["mode"]
    assert_equal "quick", get("/api/state").json["mode"]
  end

  def test_a_build_streams_its_events_replays_from_a_seq_and_shows_the_report
    task = F.task("T1", "Double the price", modify: ["src/lib/price.ts"])
    @model = F.server({ "plan" => [F.plan_reply([task], questions: [{ "text" => "Which currency?", "blocking" => true }]),
                                   F.plan_reply([task])],
                        "T1 implement" => F.replace("src/lib/price.ts", "  return n;", "  return n * 2;") })
    repo, git_env = TestSupport.repo(@tmp, RR::FILES)
    start(config: RR.raw_config(@model.base_url), env: ENV.to_h.merge(git_env))
    id = post("/api/chats", {}).json["id"]
    assert_equal 404, post("/api/chats/#{id}/send", { "text" => "Double it", "mode" => "build", "project" => "nope" }).status
    linked = post("/api/projects/link", { "path" => repo }).json
    assert_equal ["repo", true, true, "main", "astro"], linked.values_at("name", "linked", "clean", "branch", "stack")
    sent = post("/api/chats/#{id}/send", { "text" => "Double the price.", "mode" => "build", "project" => "repo" })
    run = sent.json["run"]
    assert run, sent.body
    assert_match(/\Ar\d{8}-\d{6}-\h{4}\z/, run)
    first = get("/api/runs/#{run}/events?after=0").events
    waiting = first.select { |e, _| e == "run" }.last[1]
    assert_equal ["waiting", ["Which currency?"]], waiting.values_at("status", "questions")
    assert_equal ["end", { "status" => "waiting" }], first.last
    seqs = first.select { |e, _| e == "event" }.map { |_, d| d["seq"] }
    assert_equal (1..seqs.size).to_a, seqs
    assert_equal 403, C.request(@port, "POST", "/api/runs/#{run}/answer", body: { "answers" => ["USD"] }).status, "answers need the token"
    assert_equal 400, post("/api/runs/#{run}/answer", { "answers" => %w[USD EUR] }).status
    assert_equal 200, post("/api/runs/#{run}/answer", { "answers" => ["USD"] }).status
    rest = get("/api/runs/#{run}/events?after=#{seqs.last}").events
    assert(rest.select { |e, _| e == "event" }.all? { |_, d| d["seq"] > seqs.last }, "replay starts after the given seq")
    assert_equal ["end", { "status" => "done" }], rest.last
    run_event = rest.select { |e, _| e == "run" }.last[1]
    assert_equal [{ "id" => "T1", "title" => "Double the price", "dependsOn" => [] }], run_event["tasks"]
    done = rest.find { |e, d| e == "event" && d["kind"] == "done" && d["subject"] == "task" }
    assert done, "the task's done event streams"
    with_reason = (first + rest).select { |e, d| e == "event" && d["reason"] }
    assert(with_reason.all? { |_, d| d["reasonText"].is_a?(String) && !d["reasonText"].empty? }, "every reason comes with its human text")
    report = get("/api/runs/#{run}/report")
    assert_match(%r{\Atext/markdown}, report.headers["content-type"])
    assert_includes report.body, "## Findings"
    chat = get("/api/chats/#{id}").json
    assert_equal [["user", "build"], ["build", nil]], chat["messages"].map { |m| [m["role"], m["mode"]] }
    assert_equal "repo", chat["messages"].last["project"]
    refute(chat["messages"].any? { |m| m.key?("repo") }, "chats name the project, never its absolute path")
    assert_equal 404, get("/api/runs/..%2F..%2Fsecret/report").status
  end

  def test_a_running_build_is_stopped_from_the_app_and_resume_continues_it
    t1 = F.task("T1", "Double the price", modify: ["src/lib/price.ts"])
    t2 = F.task("T2", "Raise the tax", modify: ["src/lib/tax.ts"])
    reached = Queue.new
    go = Queue.new
    held = false
    # T1's first model call waits until the test has asked the run to stop, so the stop lands mid-task.
    @model = Fake.new do |body, _n|
      system = body["messages"].first["content"]
      user = body["messages"].last["content"]
      if system.start_with?("You plan") then F.plan_reply([t1, t2])
      elsif system.start_with?("You summarize") then Fake.ok("A source file.")
      elsif F::REVIEW_ROLES.any? { |opening, _| system.start_with?(opening) } then F::NO_FINDINGS
      elsif user[/^(T\d+): /, 1] == "T1"
        unless held
          held = true
          reached << true
          go.pop
        end
        F.replace("src/lib/price.ts", "  return n;", "  return n * 2;")
      else F.replace("src/lib/tax.ts", "0.2", "0.25")
      end
    end
    repo, git_env = TestSupport.repo(@tmp, RR::FILES)
    env = ENV.to_h.merge(git_env)
    start(config: RR.raw_config(@model.base_url), env: env)
    id = post("/api/chats", {}).json["id"]
    post("/api/projects/link", { "path" => repo })
    run = post("/api/chats/#{id}/send", { "text" => "Double the price, raise the tax.", "mode" => "build", "project" => "repo" }).json["run"]
    assert run
    Timeout.timeout(20) { reached.pop }

    assert_equal 403, C.request(@port, "POST", "/api/runs/#{run}/stop", body: {}).status, "a stop needs the token"
    assert_equal 404, post("/api/runs/r20260101-000000-abcd/stop").status
    assert_equal({ "stopping" => true }, post("/api/runs/#{run}/stop").json)
    go << true
    events = get("/api/runs/#{run}/events?after=0").events
    assert_equal ["end", { "status" => "stopped" }], events.last
    assert(events.any? { |e, d| e == "run" && d["stopping"] == true }, "the page learns a stop is pending")
    skipped = events.find { |e, d| e == "event" && d["task"] == "T2" && d["kind"] == "skipped" }
    assert_match(/stopped by the user/, skipped[1]["detail"])
    store = Harness::State::RunStore.new(runs_dir: File.join(@home, "runs"), run_id: run)
    assert_equal ["stopped", 2], store.read_run.values_at("status", "exitCode")
    assert_equal "done", store.read_task_state("T1")["state"], "the task in progress finished and was committed"
    assert_equal({ "stopping" => false }, post("/api/runs/#{run}/stop").json, "a stopped build has nothing to stop")
    listed = get("/api/chats").json.find { |c| c["id"] == id }
    assert_equal [run, "stopped"], listed.values_at("run", "runStatus"), "the sidebar learns the chat's build stopped"

    assert_equal 403, C.request(@port, "POST", "/api/runs/#{run}/resume", body: {}).status, "a resume needs the token"
    assert_equal({ "run" => run }, post("/api/runs/#{run}/resume").json)
    events = get("/api/runs/#{run}/events?after=0").events
    assert_equal ["end", { "status" => "done" }], events.last
    assert_equal [0, "done"], store.read_run.values_at("exitCode", "status")
    assert_equal 404, post("/api/runs/r20260101-000000-abcd/resume").status
    assert_match(/cannot be resumed/, post("/api/runs/#{run}/resume").json["error"], "a finished run is not resumed again")
    assert_equal "export const rate = 0.25;
", File.read(File.join(store.read_run["worktree"], "src/lib/tax.ts"))
  end

# A field run: every provider button answered 500 ("env: expected hash, got Object"), because the app was
# given Ruby's ENV, which is not a Hash. The tool also gets only a filtered environment, never a key.
def test_provider_actions_work_with_the_real_env_and_never_get_a_key
  script = File.join(@tmp, "fake_cli.rb")
  File.write(script, FAKE_CLI)
  ENV["HARNESS_TEST_API_KEY"] = "not-a-real-key"
  ENV["OLLAMA_HOST"] = "127.0.0.1:9"
  @ollama = Fake.new(routes: { "/api/tags" => [200, { "models" => [] }] }, models: [])
  start(env: ENV, clis: { "ollama" => [RbConfig.ruby, script] }, urls: { "lmstudio" => "http://127.0.0.1:9/v1", "ollama" => @ollama.base_url.delete_suffix("/v1") })
  r = post("/api/providers/action", { "kind" => "ollama", "action" => "list" })
  assert_equal 200, r.status, r.body
  assert_equal "key=false host=127.0.0.1:9", r.json["output"]
ensure
  ENV.delete("HARNESS_TEST_API_KEY")
  ENV.delete("OLLAMA_HOST")
end

  def test_provider_onboarding_with_fake_servers_and_tools
    @lms = Fake.new(models: [])
    @ollama = Fake.new(routes: { "/api/tags" => [200, { "models" => [{ "name" => "coder:7b" }] }] }, models: [{ "id" => "coder:7b" }])
    script = File.join(@tmp, "fake_cli.rb")
    File.write(script, FAKE_CLI)
    clis = { "lms" => [RbConfig.ruby, script], "ollama" => [RbConfig.ruby, script] }
    start(clis: clis, urls: { "lmstudio" => @lms.base_url, "ollama" => @ollama.base_url.delete_suffix("/v1") })
    refute get("/api/state").json["configured"]
    found = get("/api/providers").json
    assert_equal [["lmstudio", true, [], "no model is loaded", true], ["ollama", true, ["coder:7b"], nil, true]],
                 found.map { |p| p.values_at("kind", "up", "models", "error", "cli") }
    ls = post("/api/providers/action", { "kind" => "lmstudio", "action" => "ls" }).json
    assert_equal ["local/coder-7b"], ls["models"], "names that fail the check never reach a button"
    assert_equal "loaded local/coder-7b", post("/api/providers/action", { "kind" => "lmstudio", "action" => "load", "model" => "local/coder-7b" }).json["output"]
    assert_equal "unloaded all", post("/api/providers/action", { "kind" => "lmstudio", "action" => "unload_all" }).json["output"]
    assert_equal "pulled coder:7b", post("/api/providers/action", { "kind" => "ollama", "action" => "pull", "model" => "coder:7b" }).json["output"]
    assert_equal 400, post("/api/providers/action", { "kind" => "ollama", "action" => "pull", "model" => "x; rm -rf ~" }).status
    used = post("/api/providers/use", { "kind" => "ollama", "model" => "coder:7b" }).json
    assert_equal ["ollama", "coder:7b"], used.values_at("profile", "model")
    assert_match(/\A\d+K context, JSON mode: (?:yes|no), tools: (?:yes|no), thinking can(?:not)? be turned off\z/, used["summary"])
    cfg = JSON.parse(File.read(File.join(@home, "config.json")))
    assert_equal({ "baseUrl" => "#{@ollama.base_url}", "model" => "coder:7b" }, cfg["profiles"]["ollama"].slice("baseUrl", "model"))
    assert(cfg["roles"].values.all?("ollama"), "the first provider takes every role")
    assert get("/api/state").json["configured"]
    custom = post("/api/providers/custom", { "baseUrl" => @lms.base_url, "keyEnv" => "sk-123" })
    assert_equal 400, custom.status, "a key typed where the env var name goes is refused"
    assert_equal 400, post("/api/providers/use", { "kind" => "custom", "baseUrl" => "file:///etc", "model" => "m" }).status
    async_use = post("/api/providers/use", { "kind" => "ollama", "model" => "coder:7b", "async" => true }).json
    assert_equal ["probing", "ollama", "coder:7b"], async_use.values_at("status", "profile", "model")
    probed = nil
    Timeout.timeout(10) do
      loop do
        probed = get("/api/probe").json
        break if probed["status"] != "probing"

        sleep 0.05
      end
    end
    assert_equal "done", probed["status"]
    assert_match(/context/, probed["summary"])
  end

  # Try the demo: a whole build by a scripted model, in a chat like any build, with no config of the user's.
  def test_try_the_demo_builds_the_sample_project_without_a_config
    start
    chat = post("/api/chats", {}).json["id"]
    run = post("/api/demo", { "chat" => chat }).json["run"]
    assert_match(/\Ar\d{8}-\d{6}-\h{4}\z/, run)
    events = get("/api/runs/#{run}/events?after=0").events
    assert_equal ["end", { "status" => "done" }], events.last
    tasks = events.select { |e, _| e == "run" }.last[1]["tasks"].map { |t| t["id"] }
    assert_equal %w[T1 T2], tasks
    report = get("/api/runs/#{run}/report").body
    assert_includes report, "- **Demo:** a scripted model answered, not a real one."
    assert_match(/\| T1 \| Double the price \| done \| `\h{7}` \| 1 \|/, report, "the scripted first edit fails and is fixed")
    messages = get("/api/chats/#{chat}").json["messages"]
    assert_equal [["user", Harness::Demo::REQUEST], ["build", run]], messages.map { |m| [m["role"], m["content"] || m["runId"]] }
    refute File.exist?(File.join(@home, "config.json")), "the user's config is never written"
    assert_empty Dir.glob(File.join(@home, "runs", "*")), "nor their runs"
  end

  # Agent mode in the app: Settings switches the way of working, and a note reaches a run's notes.jsonl.
  def test_settings_switch_to_agent_mode_and_notes_reach_a_run
    @model = Fake.new(models: [{ "id" => "m" }])
    start(config: { "profiles" => { "default" => { "baseUrl" => @model.base_url } } })
    assert_equal "pipeline", get("/api/settings").json["runMode"]
    assert_equal "agent", post("/api/settings", { "runMode" => "agent" }).json["runMode"]
    assert_equal "agent", JSON.parse(File.read(File.join(@home, "config.json")))["mode"]
    assert_equal 400, post("/api/settings", { "runMode" => "yolo" }).status, "the config rejects an unknown way of working"
    assert_equal "agent", JSON.parse(File.read(File.join(@home, "config.json")))["mode"], "and nothing is written"

    run = "r20261103-120000-abcd"
    s = Harness::State::RunStore.new(runs_dir: File.join(@home, "runs"), run_id: run)
    s.write_run({ "status" => "running", "mode" => "agent" })
    assert_equal({ "note" => 1 }, post("/api/runs/#{run}/note", { "text" => "Use the existing Button component." }).json)
    assert_equal ["Use the existing Button component."], Harness::State::Notes.new(s.dir).read.map { |n| n["text"] }
    assert_equal 400, post("/api/runs/#{run}/note", { "text" => " " }).status
    assert_equal 403, C.request(@port, "POST", "/api/runs/#{run}/note", body: { "text" => "x" }).status, "notes need the token (I15)"
    assert_equal 404, post("/api/runs/r20261103-120000-ffff/note", { "text" => "x" }).status
  end

  # Check setup: harness doctor in the app, for the config and a picked project.
  def test_check_setup_runs_the_doctor
    @model = Fake.new(models: [{ "id" => "m" }])
    start
    r = get("/api/doctor").json
    assert_equal [false, %w[ruby git config]], [r["ready"], r["checks"].map { |c| c["area"] }]
    assert_equal "run `harness init`, or fix the file", r["checks"].last["fix"]
    @server.stop
    start(config: { "profiles" => { "default" => { "baseUrl" => @model.base_url } } })
    r = get("/api/doctor").json
    assert r["ready"], r.inspect
    assert_equal "model", r["checks"].last["area"]
    assert_equal 404, get("/api/doctor?project=nope").status, "an unknown project is refused"
  end

  # Settings: the mode and the planner's model, as `harness init` sets them, changeable from the app.
  def test_settings_change_the_mode_and_the_planning_model
    @ollama = Fake.new(routes: { "/api/tags" => [200, { "models" => [{ "name" => "small:7b" }, { "name" => "large:32b" }] }] },
                       models: [{ "id" => "small:7b" }, { "id" => "large:32b" }])
    start(urls: { "lmstudio" => "http://127.0.0.1:9/v1", "ollama" => @ollama.base_url.delete_suffix("/v1") })
    assert_equal({ "configured" => false }, get("/api/settings").json)
    assert_equal 400, post("/api/providers/use", { "kind" => "ollama", "model" => "small:7b", "as" => "second" }).status,
                 "a second model needs a first"
    assert_equal 400, post("/api/settings", { "mode" => "quick" }).status, "no config yet"

    post("/api/providers/use", { "kind" => "ollama", "model" => "small:7b" })
    s = get("/api/settings").json
    assert_equal ["balanced", "light", "ollama", nil], s.values_at("mode", "review", "first", "second"), "a new config starts Balanced"
    assert_equal %w[careful balanced quick], s["modes"].map { |m| m["id"] }
    refute_includes JSON.generate(s), "apiKeyEnv"

    s = post("/api/settings", { "mode" => "careful" }).json
    assert_equal ["careful", "full"], s.values_at("mode", "review")
    cfg = JSON.parse(File.read(File.join(@home, "config.json")))
    assert_equal ["full", true, 3], cfg.values_at("review", "requireGreenBaseline", "maxFixRounds")
    assert_equal 400, post("/api/settings", { "mode" => "reckless" }).status

    used = post("/api/providers/use", { "kind" => "ollama", "model" => "large:32b", "as" => "second" }).json
    assert_equal ["planning", "large:32b", true], used.values_at("profile", "model", "second")
    s = get("/api/settings").json
    assert_equal "planning", s["second"]
    assert_equal({ "profile" => "planning", "model" => "large:32b", "baseUrl" => @ollama.base_url }, s["profiles"].find { |p| p["profile"] == "planning" })
    roles = JSON.parse(File.read(File.join(@home, "config.json")))["roles"]
    assert_equal %w[planning planning planning], roles.values_at("planner", "reviewer", "verifier")
    assert_equal %w[ollama ollama ollama], roles.values_at("implementer", "fixer", "summarizer")
    assert_equal "small:7b", JSON.parse(File.read(File.join(@home, "config.json")))["profiles"]["ollama"]["model"],
                 "the first model is unchanged on the same server"

    assert_nil post("/api/settings", { "second" => nil }).json["second"], "back to the same model"
    assert_equal ["ollama"], JSON.parse(File.read(File.join(@home, "config.json")))["roles"].values.uniq
    assert_equal "planning", post("/api/settings", { "second" => "planning" }).json["second"]
    assert_equal 400, post("/api/settings", { "second" => "nope" }).status
    assert_equal "careful", get("/api/settings").json["mode"], "changing models leaves the mode alone"
  end

  def test_chat_accepts_read_only_csv_and_xlsx_and_gates_pdf_to_vision_models
    seen = []
    @model = Fake.new(models: [{ "id" => "text-only" }]) do |body, _n|
      seen << body
      if body["stream"]
        sse_reply({ "content" => "Parsed!" })
      elsif Array(body["messages"]&.last&.fetch("content", nil)).any? { |p| p.is_a?(Hash) && p["type"] == "image_url" }
        Fake.error(400, "images not supported")
      else
        Fake.ok("OK")
      end
    end
    start(config: RR.raw_config(@model.base_url))
    id = post("/api/chats", { "model" => { "profile" => "default", "model" => "text-only" } }).json["id"]

    # CSV and XLSX work on a text-only model and reach the model as read-only fenced tables.
    csv = { "kind" => "csv", "name" => "menu.csv", "text" => "Item,Price\nBread,5\n" }
    xlsx = { "kind" => "xlsx", "name" => "hours.xlsx", "sheets" => [{ "name" => "Main", "rows" => [["Day", "Open"], ["Mon", "07:00"]] }] }
    res = post("/api/chats/#{id}/send", { "text" => "Summarize these", "mode" => "chat", "files" => [csv, xlsx] })
    assert_equal 200, res.status
    events = get("/api/streams/#{res.json['stream']}").events
    assert_equal "done", events.last.first
    sent = seen.reverse.find { |b| b["stream"] }["messages"].last["content"]
    assert_includes sent, "| Item | Price |"
    assert_includes sent, "### Sheet: Main"
    assert_includes sent, "Read-only parsed attachment"

    # PDF is rejected on a text-only model.
    png = "data:image/png;base64,#{["\x89PNG\r\n\x1A\n\x00\x00\x00\x0DIHDR"].pack('m0')}"
    pdf = { "kind" => "pdf", "name" => "brochure.pdf", "pages" => 1, "text" => "Bakery spec", "images" => [png] }
    rejected = post("/api/chats/#{id}/send", { "text" => "Read this", "mode" => "chat", "files" => [pdf] })
    assert_equal 400, rejected.status
    assert_match(/vision-capable model/i, rejected.json["error"])

    # Files are rejected in Build mode.
    in_build = post("/api/chats/#{id}/send", { "text" => "Build", "mode" => "build", "files" => [csv] })
    assert_equal 400, in_build.status
    assert_match(/read-only/i, in_build.json["error"])
  end

  def test_static_etag_304_efforts_blank_reads_and_settings_recovery
    @model = Fake.new(models: [{ "id" => "m" }]) { |body, _n| body["stream"] ? sse_reply({ "content" => "ok" }) : Fake.ok("OK") }
    start(config: RR.raw_config(@model.base_url))

    css = get("/app.css")
    assert_equal 200, css.status
    assert_equal "no-cache", css.headers["cache-control"]
    etag = css.headers["etag"]
    assert etag
    not_mod = C.request(@port, "GET", "/app.css", headers: { "If-None-Match" => etag })
    assert_equal 304, not_mod.status
    font = get("/fonts/InterVariable.woff2")
    assert_includes font.headers["cache-control"], "immutable"

    state = get("/api/state").json
    assert_equal %w[careful balanced quick], state["efforts"].map { |e| e["id"] }

    id = post("/api/chats").json["id"]
    sent = post("/api/chats/#{id}/send", { "text" => "hi", "mode" => "chat", "reads" => "" })
    assert_equal 200, sent.status, "blank reads is treated as nil"
    get("/api/streams/#{sent.json['stream']}")

    File.write(File.join(@home, "config.json"), "{broken json")
    broken = get("/api/settings").json
    assert_equal false, broken["configured"]
    assert_match(/not valid JSON/, broken["error"])
  end

  def test_conversation_probes_once_preserves_summary_markers_and_skips_empty_stop
    seen_prompts = []
    @model = Fake.new(models: [{ "id" => "m" }]) do |body, _n|
      sys = body["messages"].first["content"]
      if sys.start_with?("You summarize")
        seen_prompts << body["messages"].last["content"]
        sse_reply({ "content" => "Updated recap." })
      elsif body["stream"]
        sse_reply({ "content" => "ok" })
      else
        Fake.ok("OK")
      end
    end
    start(config: RR.raw_config(@model.base_url))
    chats = Harness::UI::Chats.new(File.join(@home, "chats"))
    chat = chats.create(model: { "profile" => "default", "model" => "m" })
    chats.append(chat["id"], { "role" => "user", "content" => "Check report",
                               "files" => [{ "name" => "data.csv", "content" => "rows" }],
                               "design" => "frame", "images" => [JPEG] })
    chats.append(chat["id"], { "role" => "assistant", "content" => "Done." })

    cfg = Harness::Config.load(File.join(@home, "config.json"), env: ENV.to_h)
    probe_calls = 0
    fake_probe = lambda do |_p|
      probe_calls += 1
      Harness::Model::Probe::Result.new(model_id: "m", context_tokens: 16_384, context_source: "profile",
                                        structured_output: "prompt", tool_calls: "none", thinking_control: "none",
                                        reasoning: "none", prompt_tps: nil, gen_tps: nil, continuation: "none", images: "none")
    end
    conv = Harness::UI::Conversation.new(config: cfg, chats: chats, probe: fake_probe,
                                         stream: Harness::Model::Stream.new(env: ENV.to_h),
                                         http: Harness::Model::Http.new, env: ENV.to_h)
    conv.compact(chat["id"])
    assert_includes seen_prompts.last, "files: data.csv"
    assert_includes seen_prompts.last, "figma design attached"
    assert_includes seen_prompts.last, "1 image"

    # Follow-up compact keeps previous summary outside the truncated tail.
    chats.append(chat["id"], { "role" => "user", "content" => "x" * 20_000 })
    conv.compact(chat["id"])
    assert_includes seen_prompts.last, "Previous summary:\nUpdated recap."

    # run resolves probe once.
    sid = conv.prepare(chat["id"])
    sse = Struct.new(:events) do
      def event(name, data, id: nil) = events << [name, data]
      def closed? = false
    end.new([])
    conv.run(sid, sse)
    assert_equal 1, probe_calls

    # Empty stopped reply is not saved.
    before_count = chats.get(chat["id"])["messages"].size
    stop_stream = ->(profile:, model:, messages:, max_tokens:, calls: [], tools: nil, tool_choice: nil, thinking_off: nil, stop: nil) { "stopped" }
    conv2 = Harness::UI::Conversation.new(config: cfg, chats: chats, probe: fake_probe, stream: stop_stream,
                                          http: Harness::Model::Http.new, env: ENV.to_h)
    sid2 = conv2.prepare(chat["id"])
    sse2 = Struct.new(:events) do
      def event(name, data, id: nil) = events << [name, data]
      def closed? = false
    end.new([])
    conv2.run(sid2, sse2)
    assert_equal before_count, chats.get(chat["id"])["messages"].size
    assert_equal ["done", { "finish" => "stopped" }], sse2.events.last
  end
end
