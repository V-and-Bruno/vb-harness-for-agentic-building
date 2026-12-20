# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "digest"
require "json"
require_relative "../config"
require_relative "../demo"
require_relative "../doctor"
require_relative "../errors"
require_relative "../gates/env"
require_relative "../project_setup"
require_relative "../repo/git"
require_relative "../repo/mirror"
require_relative "../repo/worktree"
require "fileutils"
require_relative "../model/http"
require_relative "../model/probe"
require_relative "../model/stream"
require_relative "../modes"
require_relative "../projects"
require_relative "../providers/actions"
require_relative "../providers/detect"
require_relative "../providers/setup"
require_relative "../state/reasons"
require_relative "appearance"
require_relative "attachments"
require_relative "builds"
require_relative "chat_tools"
require_relative "chats"
require_relative "conversation"
require_relative "http"
require_relative "previews"

module Harness
  module UI
    # The app's routes (DESIGN.md 11.3). The server has already checked Host, token and Origin (I15). Every action
    # here follows a user's click or keypress in the browser; nothing a model writes can start one. There is no
    # route that runs an arbitrary command: provider actions are the fixed list in Providers::Actions.
    class App
      PUBLIC = File.expand_path("public", __dir__)
      STATIC = { "/app.css" => ["app.css", "text/css; charset=utf-8"], "/app.js" => ["app.js", "text/javascript; charset=utf-8"],
                 "/fonts/InterVariable.woff2" => ["fonts/InterVariable.woff2", "font/woff2"],
                 "/fonts/InterVariable-Italic.woff2" => ["fonts/InterVariable-Italic.woff2", "font/woff2"],
                 "/fonts/NewsreaderVariable.woff2" => ["fonts/NewsreaderVariable.woff2", "font/woff2"],
                 "/fonts/OFL.txt" => ["fonts/OFL.txt", "text/plain; charset=utf-8"],
                 "/favicon.png" => ["favicon.png", "image/png"] }.freeze
      MODES = %w[chat build].freeze

      # @param config_path [String] config.json; chats/, runs/ and .cache/ live next to it
      # @param token [String] embedded in the page for POST requests
      # @param env [Hash{String=>String}, ENV]
      # @param pipeline_for [#call] (config, home[, env]) -> Pipeline; the demo passes its own env (Demo.git_env)
      # @param http [Model::Http]
      # @param clis [Hash{String=>Array<String>}] provider CLIs to use instead of looking (tests)
      # @param urls [Hash{String=>String}] provider URLs to use instead of the defaults (tests)
      def initialize(config_path:, token:, env:, pipeline_for:, http: Model::Http.new, clis: {}, urls: {})
        @config_path = File.expand_path(config_path)
        @home = File.dirname(@config_path)
        @token = token
        # A plain copy: Ruby's ENV is not a Hash, and Exec refuses anything else.
        @env = env.to_h
        @http = http
        @clis = clis
        @urls = urls
        @pipeline_for = pipeline_for
        @chats = Chats.new(File.join(@home, "chats"))
        @previews = Previews.new
        @probe_mutex = Mutex.new
        @probe_state = nil
        @probe_seq = 0
        @config_mutex = Mutex.new
        @static_mutex = Mutex.new
        @static_cache = {}
        @builds = Builds.new(runs_dir: File.join(@home, "runs"), pipeline: -> { @pipeline_for.call(config!, @home) },
                             fixes: ->(run) { run_fixes(run) })
        # Try the demo: its own folder, config and scripted model, so the user's config and runs are never touched.
        @demo_dir = File.join(@home, "demo")
        @demo_builds = Builds.new(runs_dir: File.join(@demo_dir, "runs"), finished: ->(id) { Demo.mark(@demo_dir, id) },
                                  pipeline: -> { @pipeline_for.call(@demo_config, @demo_dir, Demo.git_env(@env)) })
        load_config
      end

      # @param req [Request]
      # @return [Response]
      def call(req)
        route(req)
      rescue ConfigError, ParseError, GitError => e
        Response.error(e.is_a?(ConfigError) && e.message.start_with?("no ") ? 404 : 400, e.message)
      rescue ModelUnavailableError => e
        Response.error(503, e.message)
      end

      # Stop what the app started that outlives a request: the Preview dev servers and the demo model server.
      # @return [void]
      def shutdown
        @previews.stop_all
        @demo_server&.stop
      end

      # @return [String] current appearance mode ("system", "dark" or "light")
      def appearance_mode = Appearance.load(@home).mode

      private

      ROUTES = [
        ["GET", %r{\A/\z}, :index], ["GET", %r{\A/theme\.css\z}, :theme], ["GET", %r{\A/api/state\z}, :state],
        ["GET", %r{\A/api/probe\z}, :probe_status], ["GET", %r{\A/api/context\z}, :context_usage],
        ["GET", %r{\A/api/abilities\z}, :abilities], ["GET", %r{\A/api/chats\z}, :chat_list], ["GET", %r{\A/api/appearance\z}, :appearance],
        ["POST", %r{\A/api/appearance\z}, :appearance_post], ["POST", %r{\A/api/runs/([\w-]+)/resume\z}, :run_resume],
        ["POST", %r{\A/api/runs/([\w-]+)/fix\z}, :run_fix],
        ["GET", %r{\A/api/previews\z}, :previews], ["POST", %r{\A/api/previews/(start|stop)\z}, :preview_post],
        ["POST", %r{\A/api/chats\z}, :chat_create], ["GET", %r{\A/api/chats/([\w-]+)\z}, :chat_get],
        ["POST", %r{\A/api/chats/([\w-]+)/(rename|delete|model|send|compact|clear)\z}, :chat_action],
        ["GET", %r{\A/api/streams/(\h{16})\z}, :stream], ["POST", %r{\A/api/streams/(\h{16})/stop\z}, :stream_stop],
        ["GET", %r{\A/api/runs/([\w-]+)/events\z}, :run_events], ["GET", %r{\A/api/runs/([\w-]+)/report\z}, :run_report],
        ["POST", %r{\A/api/runs/([\w-]+)/answer\z}, :run_answer], ["POST", %r{\A/api/runs/([\w-]+)/stop\z}, :run_stop],
        ["POST", %r{\A/api/runs/([\w-]+)/note\z}, :run_note],
        ["GET", %r{\A/api/providers\z}, :providers], ["GET", %r{\A/api/settings\z}, :settings],
        ["POST", %r{\A/api/settings\z}, :settings_post], ["GET", %r{\A/api/doctor\z}, :doctor],
        ["GET", %r{\A/api/config\z}, :config_get], ["POST", %r{\A/api/config\z}, :config_post],
        ["POST", %r{\A/api/demo\z}, :demo],
        ["POST", %r{\A/api/providers/(custom|action|use)\z}, :provider_post], ["GET", %r{\A/api/projects\z}, :projects],
        ["POST", %r{\A/api/projects/(validate|link|unlink|clone|create|fix|pick|init-git)\z}, :project_post]
      ].freeze

      # @return [Response]
      def route(req)
        return static(req, *STATIC[req.path]) if req.method == "GET" && STATIC.key?(req.path)

        ROUTES.each do |method, pattern, handler|
          next unless req.method == method && (m = pattern.match(req.path))

          return dispatch(handler, req, m.captures)
        end
        Response.error(404, "not found")
      end

      # A fixed table of handlers; no name ever comes from the request.
      # @return [Response]
      def dispatch(handler, req, args)
        case handler
        when :index then index
        when :theme then Response.text(Appearance.css(Appearance.load(@home)), type: "text/css; charset=utf-8")
        when :appearance then Response.json(Appearance.load(@home).to_json_hash)
        when :appearance_post then Response.json(Appearance.save(@home, body(req)).to_json_hash)
        when :state then Response.json(state)
        when :probe_status then Response.json(@probe_mutex.synchronize { @probe_state || {} })
        when :context_usage then Response.json(context_usage(req.query))
        when :chat_list then Response.json(chat_list)
        when :abilities then Response.json(@conversation ? @conversation.abilities(model_choice(req.query.slice("profile", "model"))) : { "images" => false, "tools" => false })
        when :run_resume then Response.json({ "run" => builds_for(args[0]).resume(args[0]) })
        when :previews then Response.json(@previews.list)
        when :preview_post then preview_post(args[0], body(req))
        when :run_fix
          run = builds_for(args[0]).run_info(args[0])
          repo = run["repo"].to_s
          raise ConfigError, "this run has no project folder to fix" unless File.directory?(repo)

          apply_fix(run_setup_fixes(repo, run), repo, body(req))
        when :chat_create then Response.json(@chats.create(model: model_choice(body(req)["model"])))
        when :chat_get then Response.json(@chats.get(args[0]))
        when :chat_action then chat_action(args[0], args[1], body(req))
        when :stream
          Response.sse { |sse| @conversation ? @conversation.run(args[0], sse) : sse.event("error", { "error" => "no model is set up" }) }
        when :stream_stop then Response.json({ "stopped" => @conversation&.stop(args[0]) || false })
        when :run_events
          after = req.query["after"].to_s.match?(/\A\d{1,9}\z/) ? req.query["after"].to_i : 0
          Response.sse { |sse| builds_for(args[0]).events(args[0], after, sse) }
        when :run_report then Response.text(builds_for(args[0]).report(args[0]), type: "text/markdown; charset=utf-8")
        when :run_answer
          builds_for(args[0]).answer(args[0], body(req)["answers"])
          Response.json({ "ok" => true })
        when :run_stop then Response.json({ "stopping" => builds_for(args[0]).stop(args[0]) })
        when :run_note then Response.json({ "note" => builds_for(args[0]).note(args[0], body(req)["text"]) })
        when :demo then demo(body(req))
        when :providers then Response.json(Providers::Detect.local(http: @http, env: @env, clis: @clis, urls: @urls).map(&:to_json_hash))
        when :provider_post then provider_post(args[0], body(req))
        when :settings then Response.json(settings)
        when :settings_post then settings_post(body(req))
        when :config_get then Response.json({ "text" => File.file?(@config_path) ? File.read(@config_path, encoding: "UTF-8") : "" })
        when :config_post
          @config_mutex.synchronize do
            text = body(req)["text"].to_s
            raise ParseError, "the config is too large" if text.bytesize > Providers::Setup::MAX_CONFIG_BYTES

            parsed = begin
              JSON.parse(text)
            rescue JSON::ParserError => e
              raise ParseError, "not valid JSON: #{e.message.lines.first.to_s.strip[0, 200]}"
            end
            raise ParseError, "the config must be a JSON object ({ ... })" unless parsed.is_a?(Hash)

            Config.parse(parsed, env: @env)
            Providers::Setup.replace(path: @config_path, text: text)
            load_config_unlocked
          end
          Response.json(settings)
        when :doctor then Response.json(doctor(req.query["project"]))
        when :projects then Response.json(projects!.list.map { |p| project_json(p) })
        when :project_post then project_post(args[0], body(req))
        end
      end

      # @return [Hash] a project for the picker: its name, a short path and its status, never a raw absolute path
      def project_json(project)
        s = projects!.status(project.path, name: project.name)
        s.to_json_hash.merge("linked" => project.linked)
      end

      # Clone and create download and install code: they run only with "confirm": true, which the page sends after
      # the user accepted a dialog showing the exact command. Without it the answer is that command (409).
      # @return [Response]
      def project_post(what, data)
        case what
        when "validate" then Response.json(projects!.status(data["path"]).to_json_hash)
        when "pick" then Response.json({ "path" => Projects.pick_folder(env: @env) })
        when "init-git"
          plan = projects!.init_git_plan(data["path"])
          return Response.json({ "confirm" => plan.to_h.transform_keys(&:to_s) }, status: 409) unless data["confirm"] == true

          Response.json(projects!.init_git(data["path"]).to_json_hash)
        when "fix"
          project = projects!.find(data["name"].to_s)
          apply_fix(projects!.fixes_for(project.path), project.path, data)
        when "link"
          project = @config_mutex.synchronize do
            p = projects!.link(data["path"], add_checks: data["addChecks"] == true)
            load_config_unlocked
            p
          end
          Response.json(project_json(project))
        when "unlink"
          @config_mutex.synchronize do
            projects!.unlink(data["name"].to_s)
            load_config_unlocked
          end
          Response.json({ "ok" => true })
        when "clone", "create"
          tpl = data["template"].to_s.empty? ? "astro" : data["template"].to_s
          plan = what == "clone" ? projects!.clone_plan(data["url"], data["name"]) : projects!.create_plan(data["name"].to_s, template: tpl)
          return Response.json({ "confirm" => plan.to_h.transform_keys(&:to_s) }, status: 409) unless data["confirm"] == true

          project = what == "clone" ? projects!.clone(data["url"], data["name"]) : projects!.create_project(data["name"].to_s, template: tpl)
          load_config
          Response.json(project_json(project))
        end
      end

      # Preview: {"project": name} serves the project's folder, {"run": id} a build's worktree (what it built);
      # {"key": ...} stops one. The command is the stack's "preview" from config.
      # @return [Response]
      def preview_post(what, data)
        return Response.json({ "stopped" => @previews.stop(data["key"].to_s) }) if what == "stop"

        if data["run"]
          run = builds_for(data["run"].to_s).run_info(data["run"].to_s)
          path = run["worktree"].to_s
          raise ConfigError, "this build's copy was removed: preview the project instead" unless File.directory?(path)

          key = "run:#{data['run']}"
          label = "build #{data['run']}"
          stack = projects!.stack_for(path, project: run["repo"].to_s)
          raise ConfigError, "no preview command for this project: set \"preview\" in its stack in config.json" unless stack&.preview
        else
          project = projects!.find(data["project"].to_s)
          stack = projects!.stack_for(project.path)
          raise ConfigError, "no preview command for this project: set \"preview\" in its stack in config.json" unless stack&.preview

          key = "project:#{project.name}"
          @previews.stop(key)
          path = preview_copy(project, stack)
          label = "#{project.name} (its last commit)"
        end
        Response.json(@previews.start(key, argv: stack.preview, chdir: path, label: label,
                                           env: Gates::Env.build(@env, allow: config!.gate_env_allow)))
      end

      # A fresh detached copy of the project's HEAD in workspaces/preview-<name>, with its dependency folders linked in
      # as runs do: a dev server writes caches (Astro's .astro/), and the user's checkout must stay as it is (I11).
      # @return [String] the copy's folder
      def preview_copy(project, stack)
        git = Repo::Git.new(env: Gates::Env.build(@env, allow: config!.gate_env_allow), cache_dir: File.join(@home, ".cache"))
        top = Repo::Worktree.top_level(project.path, git)
        ws = File.join(@home, "workspaces")
        clean_stale_previews(ws, keep: project.name)
        dir = File.join(ws, "preview-#{project.name}")
        if File.exist?(dir)
          begin
            git.run(["worktree", "remove", "--force", dir], chdir: top)
          rescue GitError
            FileUtils.rm_rf(dir)
          end
        end
        FileUtils.mkdir_p(ws)
        git.run(["worktree", "add", "--detach", dir, "HEAD"], chdir: top)
        stack.dependency_dirs.each { |d| Repo::Mirror.link(File.join(top, d), File.join(dir, d)) }
        dir
      end

      def clean_stale_previews(ws, keep:)
        return unless File.directory?(ws)

        active = @previews.list.filter_map { |p| p["key"].delete_prefix("project:") if p["key"].to_s.start_with?("project:") }
        active << keep
        Dir.glob(File.join(ws, "preview-*")).each do |entry|
          name = File.basename(entry).delete_prefix("preview-")
          next if active.include?(name) || !File.directory?(entry)

          FileUtils.rm_rf(entry)
        rescue SystemCallError
          nil
        end
      end

      # @param path [String] a project folder
      # @param packages [Array<String>, nil] packages a check asked for
      # @return [Array<ProjectSetup::Fix>]
      def setup_fixes(path, packages)
        stack = projects!.stack_for(path)
        stack ? ProjectSetup.fixes(stack, path, packages: Array(packages)) : []
      end

      # The fixes a failed run's card offers. When the project's only uncommitted changes are dependency files (an
      # install made outside the app, or before installs committed their own changes), committing them is the fix,
      # since a build cannot start until the project is clean.
      # @param path [String] the run's project folder
      # @param run [Hash] run.json
      # @return [Array<ProjectSetup::Fix>]
      def run_setup_fixes(path, run)
        project = projects!.fixes_for(path)
        return project if project.any? { |f| ["commit-deps", Projects::CHECKS].include?(f.id) }

        setup_fixes(path, run.dig("setupNeeds", "packages"))
      rescue GitError
        setup_fixes(path, run.dig("setupNeeds", "packages"))
      end

      # One-click setup: without "confirm": true the answer is the exact command (409), as for clone; with it the
      # command runs in the project folder with the gates' scrubbed environment.
      # @return [Response]
      def apply_fix(fixes, path, data)
        fix = fixes.find { |f| f.id == data["fix"] } or raise ParseError, "that fix is not needed any more"
        unless data["confirm"] == true
          plan = { "action" => fix.label, "command" => fix.command, "target" => projects!.display(path) }
          if fix.id == Projects::CHECKS
            plan["command"] = fix.steps.map { |argv| argv.map { |a| ProjectSetup::Fix.shown(a) }.join(" ") }.join("\n")
            plan["note"] = "These commands will decide whether each change is kept. They run in a copy of the project on every build. " \
                           "This only adds them to your config; nothing runs now."
          end
          return Response.json({ "confirm" => plan }, status: 409)
        end

        if fix.id == Projects::CHECKS
          added = @config_mutex.synchronize do
            res = projects!.add_checks(path)
            load_config_unlocked
            res
          end
          return Response.json({ "ok" => true, "label" => fix.label, "output" => added.join("\n") })
        end

        ok, output = ProjectSetup.run(fix, path, Gates::Env.build(@env, allow: config!.gate_env_allow))
        Response.json({ "ok" => ok, "label" => fix.label, "output" => output })
      end

      # What the build card needs beyond run.json: the one-click fixes for a failed run's project, and whether a
      # build's copy can be previewed.
      # @param run [Hash] run.json
      # @return [Hash]
      def run_fixes(run)
        return {} unless @projects

        out = {}
        if run["status"] == "failed" && File.directory?(run["repo"].to_s)
          out["setupFixes"] = run_setup_fixes(run["repo"], run).map(&:to_json_hash)
        end
        tree = run["worktree"].to_s
        out["canPreview"] = !tree.empty? && File.directory?(tree) && !@projects.stack_for(tree, project: run["repo"].to_s)&.preview.nil?
        out
      rescue StandardError
        {}
      end

      # @return [Projects]
      def projects!
        @projects || raise(ConfigError, "set up a model provider first (Settings)")
      end

      # @return [Response]
      def provider_post(what, data)
        case what
        when "custom" then Response.json(custom(data).to_json_hash)
        when "action" then Response.json(provider_action(data))
        else Response.json(use_provider(data))
        end
      end

      # The shell, with the token and the chosen mode (system, dark or light) filled in, so the page opens in its
      # colours without a flash. Both values come from fixed sets, never from a request.
      def index
        html = File.read(File.join(PUBLIC, "index.html"), encoding: "UTF-8")
                   .sub("{{TOKEN}}", @token).sub("{{MODE}}", Appearance.load(@home).mode)
        Response.text(html, type: "text/html; charset=utf-8")
      end

      # The chats for the sidebar, each with the status of its latest build ("runStatus"), so the list can show which
      # chat is building or waiting for an answer.
      # @return [Array<Hash>]
      def chat_list
        @chats.list.map do |c|
          c["run"] ? c.merge("runStatus" => builds_for(c["run"]).status(c["run"])) : c
        end
      end

      # Whether a chat's latest build is still going: deleting the chat then would leave the build with no card.
      # @param id [String] chat id
      # @return [Boolean]
      def building?(id)
        run_id = @chats.summary_of(id)&.fetch("run", nil)
        return false unless run_id

        run = builds_for(run_id).status(run_id)
        !run.nil? && !Builds::FINISHED.include?(run) && !Builds::WAITING.include?(run)
      end

      def static(req, file, type)
        full = File.join(PUBLIC, file)
        mtime = File.stat(full).mtime
        entry = @static_mutex.synchronize do
          cached = @static_cache[file]
          if cached && cached[:mtime] == mtime
            cached
          else
            body = File.binread(full)
            cc = type == "font/woff2" ? "public, max-age=31536000, immutable" : "no-cache"
            etag = %("#{Digest::SHA256.hexdigest(body)[0, 16]}")
            @static_cache[file] = { mtime: mtime, body: body, etag: etag, cache_control: cc }
          end
        end
        inm = req.headers["if-none-match"].to_s
        if !inm.empty? && inm.split(",").any? { |t| t.strip.delete_prefix("W/") == entry[:etag] }
          return Response.new(status: 304, headers: { "ETag" => entry[:etag], "Cache-Control" => entry[:cache_control] },
                              body: "", stream: nil)
        end
        Response.new(status: 200,
                     headers: { "Content-Type" => type, "Cache-Control" => entry[:cache_control], "ETag" => entry[:etag] },
                     body: entry[:body], stream: nil)
      rescue Errno::ENOENT
        Response.error(404, "not found")
      end

      # @return [Hash]
      def state
        mode = @config_mutex.synchronize do
          File.file?(@config_path) ? Modes.current(JSON.parse(File.read(@config_path, encoding: "UTF-8"))) : nil
        rescue JSON::ParserError
          nil
        end
        { "configured" => !@config.nil?, "configPath" => @config_path, "chats" => chat_list,
          "models" => @conversation ? @conversation.models : [], "reasons" => State::Reasons::TEXT,
          "appearance" => Appearance.load(@home).to_json_hash,
          "mode" => mode,
          "efforts" => Modes::ALL.map { |id, (label, text, _)| { "id" => id, "label" => label, "text" => text } },
          "probe" => @probe_mutex.synchronize { @probe_state } }
      end

      # @return [Response]
      def chat_action(id, action, data)
        case action
        when "rename" then Response.json(@chats.rename(id, data["title"]))
        when "delete"
          return Response.error(409, "this chat's build is still going: stop it first, then delete the chat") if building?(id)

          @chats.delete(id)
          Response.json({ "deleted" => id })
        when "model"
          choice = model_choice(data) or raise ParseError, "choose a configured model"
          chat = @chats.update(id) do |c|
            switched = c["model"] && c["model"] != choice && !c["messages"].empty?
            c["model"] = choice
            c["messages"] << { "role" => "note", "content" => "Model switched to #{choice['profile']} · #{choice['model']}" } if switched
          end
          Response.json(chat)
        when "compact"
          config!
          Response.json(@conversation.compact(id))
        when "clear"
          return Response.error(409, "this chat's build is still going: stop it first, then clear the chat") if building?(id)

          Response.json(@chats.clear(id))
        else send_message(id, data)
        end
      end

      # @return [Response]
      def send_message(id, data)
        text = data["text"].to_s
        mode = MODES.include?(data["mode"]) ? data["mode"] : "chat"
        images = Conversation.images(data["images"])
        raw_files = data["files"]
        has_files = raw_files.is_a?(Array) && !raw_files.empty?
        raise ParseError, "pictures go to Chat: ask for a description there, then build from it" if mode == "build" && !images.empty?
        raise ParseError, "files go to Chat (read-only): inspect them there, then build from a summary" if mode == "build" && has_files
        raise ParseError, "the message is empty" if text.strip.empty? && images.empty? && !has_files

        config!
        chat = @chats.get(id)
        if mode == "build"
          project = projects!.find(data["project"].to_s)
          status = projects!.status(project.path, name: project.name)
          raise ParseError, "#{project.name}: #{status.error}" if status.error

          user_idx = @chats.append(id, { "role" => "user", "content" => text, "mode" => "build" })
          begin
            run = @builds.start(request: text, repo: project.path)
            @chats.append(id, { "role" => "build", "runId" => run, "project" => project.name })
          rescue StandardError
            @chats.update(id) do |c|
              msg = c["messages"][user_idx]
              c["messages"].delete_at(user_idx) if msg && msg["role"] == "user" && msg["content"] == text
            end
            raise
          end
          Response.json({ "run" => run })
        else
          reads_raw = data["reads"].to_s.strip
          reads = reads_raw.empty? ? nil : projects!.find(reads_raw).name
          raise ParseError, "this model cannot look things up: it does not call tools" if reads && !@conversation.uses_tools?(chat)
          sees = @conversation.sees_images?(chat)
          raise ParseError, "this model cannot see pictures" unless images.empty? || sees

          parsed = Attachments.parse(raw_files, sees_images: sees, validate_images: Conversation.method(:images))
          all_images = Conversation.images(images + parsed["images"])
          files = parsed["files"]

          @chats.append(id, { "role" => "user", "content" => text, "mode" => "chat",
                              "images" => all_images.empty? ? nil : all_images,
                              "files" => files.empty? ? nil : files,
                              "reads" => reads }
                           .compact.merge(@conversation.design(text)))
          Response.json({ "stream" => @conversation.prepare(id) })
        end
      end

      # @return [Hash, nil] {"profile", "model"} when the profile is configured
      def model_choice(data)
        return nil unless data.is_a?(Hash) && @config&.profiles&.key?(data["profile"]) && data["model"].is_a?(String)
        return nil unless data["model"].match?(Providers::Actions::MODEL)

        { "profile" => data["profile"], "model" => data["model"] }
      end

      # @return [Providers::Provider]
      def custom(data)
        url = data["baseUrl"].to_s.strip.chomp("/")
        raise ParseError, "an http(s) URL such as http://127.0.0.1:8080/v1" unless url.match?(%r{\Ahttps?://[\w.:\[\]-]+(?:/[\w./-]*)?\z})

        key_env = data["keyEnv"].to_s
        raise ParseError, "give the name of an env var, not a key" unless key_env.empty? || key_env.match?(Providers::Setup::KEY_ENV)

        Providers::Detect.custom(http: @http, base_url: url, key: key_env.empty? ? nil : @env[key_env])
      end

      # @return [Hash]
      def provider_action(data)
        provider = Providers::Detect.local(http: @http, env: @env, clis: @clis, urls: @urls).find { |p| p.kind == data["kind"] }
        raise ParseError, "#{data['kind'].to_s[0, 20]} was not found on this machine" unless provider&.cli

        outcome = Providers::Actions.run(cli: provider.cli, kind: provider.kind, action: data["action"].to_s, model: data["model"],
                                         env: @env, chdir: @home)
        result = { "ok" => outcome.ok, "output" => outcome.output }
        result["models"] = Providers::Actions.lms_models(outcome.output) if provider.kind == "lmstudio" && data["action"] == "ls"
        result
      end

      # The mode and the planner's model, for Settings. Nothing secret is in it: apiKeyEnv is only a name (I12),
      # and it is left out anyway.
      # @return [Hash]
      def settings
        cfg = @config_mutex.synchronize do
          return { "configured" => false } unless File.file?(@config_path)

          JSON.parse(File.read(@config_path, encoding: "UTF-8"))
        end
        { "configured" => true, "mode" => Modes.current(cfg), "review" => cfg.fetch("review", "full"),
          "modes" => Modes::ALL.map { |id, (label, text, _)| { "id" => id, "label" => label, "text" => text } },
          "first" => cfg.fetch("roles", {}).fetch("implementer", "default"), "second" => Modes.second(cfg),
          "secondRoles" => Modes::SECOND_ROLES, "runMode" => cfg.fetch("mode", "pipeline"),
          "figma" => { "env" => figma_env = cfg.fetch("figmaTokenEnv", "FIGMA_TOKEN"), "set" => !@env[figma_env].to_s.empty? },
          "profiles" => cfg.fetch("profiles", {}).map { |name, p| { "profile" => name, "model" => p["model"], "baseUrl" => p["baseUrl"] } } }
      rescue JSON::ParserError
        { "configured" => false, "error" => "config.json is not valid JSON" }
      end

      # A demo run's events, report and stop live under demo/; every other run under runs/.
      # @param id [String]
      # @return [Builds]
      def builds_for(id)
        id.to_s.match?(Builds::RUN_ID) && File.directory?(File.join(@demo_dir, "runs", id)) ? @demo_builds : @builds
      end

      # Try the demo: a build of the bundled project by a scripted model, shown in a chat like any build. Needs no
      # model and no config.
      # @return [Response]
      def demo(data)
        chat = @chats.get(data["chat"].to_s)
        @demo_server ||= Demo::Server.new
        site, @demo_config = Demo.prepare(@demo_dir, @demo_server.base_url, @env)
        run = @demo_builds.start(request: Demo::REQUEST, repo: site)
        @chats.append(chat["id"], { "role" => "user", "content" => Demo::REQUEST, "mode" => "build" })
        @chats.append(chat["id"], { "role" => "build", "runId" => run, "project" => "demo (scripted model)" })
        Response.json({ "run" => run })
      end

      # Check setup: harness doctor for the config, and for a project when one is named.
      # @param name [String, nil] a project from the picker
      # @return [Hash]
      def doctor(name)
        repo = name.to_s.empty? || @projects.nil? ? nil : projects!.find(name.to_s).path
        checks = Doctor.new(config_path: @config_path, env: @env, repo: repo, http: @http).checks
        { "ready" => Doctor.ready?(checks), "project" => repo && name, "checks" => checks.map(&:to_json_hash) }
      end

      # {"mode": "quick"}, {"second": "profile"} ({"second": null} for the implementer's own model) and/or
      # {"runMode": "agent"}; Config.parse rejects anything else.
      # @return [Response]
      def settings_post(data)
        mode = data["mode"]&.to_s
        second = data.key?("second") ? data["second"]&.to_s&.then { |v| v.empty? ? nil : v } : false
        @config_mutex.synchronize do
          Providers::Setup.update(path: @config_path, mode: mode, second: second, run_mode: data["runMode"]&.to_s)
          load_config_unlocked
        end
        Response.json(settings)
      end

      # Estimated context used in the open chat vs. the chosen model's context window.
      # @return [Hash] {"used" => Integer, "total" => Integer|nil}
      def context_usage(query)
        return { "used" => 0, "total" => nil } unless @conversation

        choice = model_choice(query.slice("profile", "model"))
        total = @conversation.context_tokens(choice)
        used = 0
        if !query["chat"].to_s.empty?
          chat = begin
            @chats.get(query["chat"].to_s)
          rescue ConfigError
            nil
          end
          used = @conversation.used_tokens(chat) if chat
        end
        { "used" => used, "total" => total }
      end

      # @return [Hash] the probe results, in plain words too
      def use_provider(data)
        kind = data["kind"].to_s
        base = { "lmstudio" => @urls.fetch("lmstudio", Providers::Detect::LMSTUDIO_URL),
                 "ollama" => "#{@urls.fetch('ollama', Providers::Detect::OLLAMA_URL).chomp('/')}/v1" }[kind] || data["baseUrl"].to_s
        name = kind.match?(/\A(?:lmstudio|ollama|custom)\z/) ? kind : "custom"
        model = data["model"].to_s
        raise ParseError, "choose a model" unless model.match?(Providers::Actions::MODEL)

        key_env = data["keyEnv"].to_s.empty? ? nil : data["keyEnv"].to_s
        second = data["as"] == "second"
        profile = nil
        probe = nil
        @config_mutex.synchronize do
          Providers::Setup.use(path: @config_path, name: name, base_url: custom_url(name, base), model: model, key_env: key_env,
                               second: second)
          load_config_unlocked
          name = Modes::SECOND if second
          profile = @config.profiles[name]
          probe = @probe
        end
        if data["async"] == true
          started = { "status" => "probing", "profile" => name, "model" => model, "second" => second }
          seq = @probe_mutex.synchronize do
            @probe_state = started
            @probe_seq += 1
          end
          Thread.new do
            caps = probe.call(profile, refresh: true)
            done = { "status" => "done", "profile" => name, "model" => caps.model_id, "summary" => plain_words(caps), "second" => second }
            @probe_mutex.synchronize { @probe_state = done if @probe_seq == seq }
          rescue StandardError => e
            @probe_mutex.synchronize do
              @probe_state = { "status" => "error", "profile" => name, "model" => model, "error" => e.message[0, 200], "second" => second } if @probe_seq == seq
            end
          end
          return started
        end
        seq = @probe_mutex.synchronize { @probe_seq += 1 }
        caps = probe.call(profile, refresh: true)
        done = { "status" => "done", "profile" => name, "model" => caps.model_id, "summary" => plain_words(caps), "second" => second }
        @probe_mutex.synchronize { @probe_state = done if @probe_seq == seq }
        done
      end

      def custom_url(name, base)
        return base unless name == "custom"
        raise ParseError, "an http(s) URL" unless base.match?(%r{\Ahttps?://})

        base
      end

      # e.g. "16K context, JSON mode: yes, tools: no, thinking can be turned off"
      # @return [String]
      def plain_words(caps)
        ctx = caps.context_tokens >= 1024 ? "#{caps.context_tokens / 1024}K" : caps.context_tokens.to_s
        json = caps.structured_output == "prompt" ? "no" : "yes"
        tools = caps.tool_calls == "native" ? "yes" : "no"
        thinking = caps.thinking_control == "none" ? "thinking cannot be turned off" : "thinking can be turned off"
        "#{ctx} context, JSON mode: #{json}, tools: #{tools}, #{thinking}"
      end

      # @return [void]
      def load_config
        @config_mutex.synchronize { load_config_unlocked }
      end

      # @return [void]
      def load_config_unlocked
        @config = File.file?(@config_path) ? Config.load(@config_path, env: @env) : nil
        @probe = Model::Probe.new(http: @http, cache_dir: File.join(@home, ".cache"), env: @env)
        @projects = @config && Projects.new(home: @home, config_path: @config_path, config: @config, env: @env)
        @conversation = @config && Conversation.new(config: @config, chats: @chats, probe: @probe, stream: Model::Stream.new(env: @env),
                                                    http: @http, env: @env, tools: method(:chat_tools))
      end

      # @param name [String] the project the user picked for Chat to read
      # @param room [Integer] characters of results that fit
      # @return [ChatTools]
      # @raise [ConfigError, GitError]
      def chat_tools(name, room)
        project = projects!.find(name)
        git = Repo::Git.new(env: Gates::Env.build(@env, allow: config!.gate_env_allow), cache_dir: File.join(@home, ".cache"))
        raise ConfigError, "#{name}: not the top folder of a git repository" unless File.identical?(Repo::Worktree.top_level(project.path, git), project.path)

        ChatTools.new(root: File.realpath(project.path), stack: projects!.stack_for(project.path), settings: config!.agent, git: git, room: room)
      end

      # @return [Config]
      # @raise [ConfigError]
      def config!
        @config || raise(ConfigError, "set up a model provider first (Settings)")
      end

      # @return [Hash]
      def body(req)
        data = req.json
        raise ParseError, "expected a JSON object" unless data.is_a?(Hash)

        data
      end
    end
  end
end
