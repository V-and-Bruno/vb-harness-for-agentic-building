# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "fileutils"
require "json"
require_relative "config"
require_relative "errors"
require_relative "project_setup"
require_relative "evidence/version"
require_relative "exec"
require_relative "gates/env"
require_relative "gates/suggest"
require_relative "repo/git"
require_relative "state/records"

module Harness
  # The projects the app builds in (DESIGN.md 11.3): folders under <home>/projects/ (git-ignored), and folders the
  # user linked once, stored by name in config.json. The app never browses the disk: a folder is pasted and
  # validated. Labels are project names; paths are shown short (projects/<name>, or ~ for the home folder).
  class Projects
    NAME = Config::PROJECT_NAME
    # A project. linked: it lives outside projects/ and is remembered in config.json.
    Project = Data.define(:name, :path, :linked)
    # What the picker shows under the selected project. error is set when it cannot be built in.
    # fixes: ProjectSetup fixes for what stops a build (as JSON hashes), offered as one click in the app; preview:
    # whether its stack has a dev server command for Preview.
    Status = Data.define(:name, :display, :git, :branch, :clean, :stack, :version, :error, :fixes, :preview) do
      # @return [Hash]
      def to_json_hash = to_h.transform_keys(&:to_s)
    end
    # What a download or install would do, shown in the confirm dialog before it runs.
    Plan = Data.define(:action, :command, :target)

    CREATE_ASTRO = ->(name) { ["npm", "create", "astro@latest", name, "--", "--template", "minimal", "--install", "--no-git", "--yes"] }
    CREATE_NEXT = ->(name) { ["npx", "--yes", "create-next-app@latest", name, "--ts", "--eslint", "--app", "--no-tailwind", "--src-dir", "--import-alias", "@/*", "--use-npm", "--yes"] }
    CREATE_VITE = ->(name) { ["npm", "create", "vite@latest", name, "--", "--template", "react-ts"] }
    TEMPLATES = %w[astro nextjs vite blank].freeze
    DEFAULT_GITIGNORE = <<~GITIGNORE
      node_modules/
      dist/
      .next/
      .astro/
      .env
      .env.*
      !.env.example
      *.pem
      *.key
      .DS_Store
      Thumbs.db
    GITIGNORE

    # Open the OS's native folder picker dialog (user-initiated, I3). Never browses the disk from the web app.
    # @param env [Hash{String=>String}]
    # @return [String, nil] the chosen folder path, or nil when cancelled
    # @raise [ConfigError] when no native folder picker is available on this platform
    def self.pick_folder(env:)
      candidates = if Exec.windows?
                     [["powershell", "-NoProfile", "-STA", "-Command",
                       "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " \
                       "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::EnableVisualStyles(); " \
                       "$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; Opacity = 0; ShowInTaskbar = $true; Width = 1; Height = 1; StartPosition = 'CenterScreen' }; " \
                       "$o.Show(); $o.Activate(); " \
                       "$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose a project folder'; " \
                       "try { if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } } finally { $o.Dispose() }"]]
                   elsif RUBY_PLATFORM.include?("darwin")
                     [["osascript", "-e", 'POSIX path of (choose folder with prompt "Choose a project folder")']]
                   else
                     [["zenity", "--file-selection", "--directory", "--title=Choose a project folder"],
                      ["kdialog", "--getexistingdirectory", Dir.pwd, "--title", "Choose a project folder"]]
                   end
      candidates.each do |argv|
        r = run_fixed(argv, chdir: Dir.pwd, env: env.to_h, timeout: 120, max_output: 4096)
        picked = r.stdout.dup.force_encoding(Encoding::UTF_8).scrub.strip
        return picked.empty? ? nil : picked
      rescue CommandNotFoundError
        next
      end
      raise ConfigError, "no native folder picker found on this computer; paste the folder's full path instead"
    end

    # Single Exec.run call site for fixed project commands (starter templates and native OS folder picker, I3/I4).
    # @param argv [Array<String>]
    # @return [Exec::Result]
    def self.run_fixed(argv, chdir:, env:, timeout: 900, max_output: 65_536)
      Exec.run(argv, chdir: chdir, env: env, timeout: timeout, max_output: max_output)
    end

    # @param home [String] the harness folder (next to config.json)
    # @param config_path [String]
    # @param config [Config, nil]
    # @param env [Hash{String=>String}]
    def initialize(home:, config_path:, config:, env:)
      @home = File.expand_path(home)
      @dir = File.join(@home, "projects")
      @config_path = config_path
      @config = config
      @env = env
      @linked_sig = nil
      @linked_cache = nil
    end

    # @return [Array<Project>] by name
    def list
      own = Dir.exist?(@dir) ? Dir.children(@dir).select { |d| d.match?(NAME) && File.directory?(File.join(@dir, d)) } : []
      found = own.map { |d| Project.new(name: d, path: File.join(@dir, d), linked: false) }
      linked = linked_projects.map { |n, p| Project.new(name: n, path: p, linked: true) }
      (found + linked.reject { |l| own.include?(l.name) }).sort_by(&:name)
    end

    # @param path [String] a project folder
    # @param project [String] the project's own folder, when path is a copy of it
    # @return [Gates::Stack, nil] the stack set up for it, or the configured one whose detect files it has
    def stack_for(path, project: path) = @config&.stack_for(path, project: project)

    # @param name [String]
    # @return [Project]
    # @raise [ConfigError]
    def find(name)
      list.find { |p| p.name == name } || raise(ConfigError, "no project named #{name.to_s[0, 64]}")
    end

    # Check a folder for building: a git repository at its top level, its branch, clean or not, and its stack.
    # @param path [String]
    # @return [Status]
    def status(path, name: nil)
      base = { name: name || File.basename(path.to_s), display: display(path.to_s), git: false, branch: nil, clean: nil,
               stack: nil, version: nil, fixes: [], preview: false }
      problem = path_problem(path)
      return Status.new(**base, error: problem) if problem

      top = git.run(%w[rev-parse --show-toplevel], chdir: path).strip
      unless same_dir?(top, path)
        return Status.new(**base, git: true, error: "this folder is inside the repository #{display(top)}; use its top folder")
      end

      branch = git.run(%w[rev-parse --abbrev-ref HEAD], chdir: path).strip
      porcelain = git.run(%w[status --porcelain --untracked-files=all], chdir: path)
      clean = porcelain.strip.empty?
      deps = clean ? nil : ProjectSetup.dependency_changes(porcelain)
      stack = stack_for(path)
      version = stack && Evidence::Version.detect(path, name: stack.framework["name"] || stack.name,
                                                          package: stack.framework["lockfilePackage"] || stack.name)
      fixes = fixes_for(path, stack, porcelain)
      setup = if stack then ProjectSetup.problem(stack, path)
              elsif fixes.any? { |f| f.id == CHECKS } then "no checks are set up for this project yet, so nothing could prove a change"
              else "no checks found here: add a test, type check or build command first, so there is something to prove a change with"
              end
      error = if clean then setup
              elsif deps then "uncommitted dependency changes (#{deps.join(', ')}): commit them before a build"
              else "uncommitted changes: commit or stash them before a build"
              end
      Status.new(**base, git: true, branch: branch, clean: clean, stack: stack&.name,
                         version: version&.known ? (version.installed || "#{version.major}.x") : nil,
                         error: error, fixes: fixes.map(&:to_json_hash), preview: !stack&.preview.nil?)
    rescue GitError => e
      Status.new(**base, error: e.message.include?("not a git repository") ? "not a git repository (run git init and commit first)" : e.message[0, 200])
    end

    # The one-click fixes the picker offers for a project, as #status reports them: committing dependency files when
    # they are the only uncommitted changes, else the setup fixes for what is missing.
    # @param path [String]
    # @param stack [Gates::Stack, nil] detected when not given
    # @param porcelain [String, nil] git status, read when not given
    # @return [Array<ProjectSetup::Fix>]
    def fixes_for(path, stack = stack_for(path), porcelain = nil)
      porcelain ||= git.run(%w[status --porcelain --untracked-files=all], chdir: path)
      deps = porcelain.strip.empty? ? nil : ProjectSetup.dependency_changes(porcelain)
      return [ProjectSetup.commit_fix(deps)] if deps
      return [checks_fix(path)].compact if stack.nil? && porcelain.strip.empty?
      return [] unless porcelain.strip.empty? && stack && ProjectSetup.problem(stack, path)

      ProjectSetup.fixes(stack, path)
    end

    # The id of the fix that sets up a project's checks. It runs nothing: it writes a stack into config.json.
    CHECKS = "checks"

    # @param path [String]
    # @return [ProjectSetup::Fix, nil] its steps are the checks themselves, to show before they are added; nil when
    #   the project has none that are known
    def checks_fix(path)
      found = Gates::Suggest.for(path) or return nil
      ProjectSetup::Fix.new(id: CHECKS, label: "Set up checks (#{found.label})", steps: found.stack["gates"].values.map { |g| g["argv"] })
    end

    # Write the suggested checks for one project into config.json. Only after the user saw them and confirmed.
    # @param path [String]
    # @return [Array<String>] the checks added, one line each
    # @raise [ParseError] when there is nothing to suggest, or the project already has checks
    def add_checks(path)
      raise ParseError, "this project already has checks" if stack_for(path)

      found = Gates::Suggest.for(path) or raise ParseError, "no checks found in this project"
      real = File.realpath(path)
      base = File.basename(real).downcase.gsub(/[^a-z0-9]+/, "-").gsub(/\A-+|-+\z/, "")
      base = "project" if base.empty?
      update_config do |cfg|
        stacks = (cfg["stacks"] ||= {})
        name = base
        n = 1
        name = "#{base}-#{n += 1}" while stacks.key?(name)
        stacks[name] = found.stack.merge("project" => real)
      end
      Gates::Suggest.lines(found.stack)
    end

    # Remember a folder outside projects/ by name. When add_checks is true and no built-in stack matches yet,
    # also add the suggested checks so non-Astro projects are ready to build right away.
    # @param path [String] absolute
    # @param add_checks [Boolean]
    # @return [Project]
    # @raise [ParseError] when the folder cannot be used
    def link(path, add_checks: false)
      problem = path_problem(path)
      raise ParseError, problem if problem

      real = File.realpath(path)
      raise ParseError, "that folder is part of the harness itself; link a project folder" if inside?(real, @home)

      existing = list.find { |p| p.linked && same_dir?(p.path, real) }
      if existing
        add_checks(real) if add_checks && stack_for(real).nil? && Gates::Suggest.for(real)
        return existing
      end

      name = unique(File.basename(real).gsub(/[^A-Za-z0-9._-]/, "-").sub(/\A[^A-Za-z0-9]+/, "")[0, 64])
      update_config { |cfg| (cfg["projects"] ||= []) << { "name" => name, "path" => real } }
      add_checks(real) if add_checks && stack_for(real).nil? && Gates::Suggest.for(real)
      Project.new(name: name, path: real, linked: true)
    end

    # @param path [String] a local folder that is not yet a git repository
    # @return [Plan]
    # @raise [ParseError]
    def init_git_plan(path)
      problem = path_problem(path)
      raise ParseError, problem if problem

      real = File.realpath(path)
      raise ParseError, "that folder is part of the harness itself" if inside?(real, @home)

      gi = File.exist?(File.join(real, ".gitignore")) ? "" : "create default .gitignore && "
      Plan.new(action: "Initialize Git repository", command: "#{gi}git init -b main && git add -A && git commit -m \"Initial commit\"",
               target: display(real))
    end

    # Turn a plain folder into a git repository with an initial commit so builds can branch safely (I11).
    # @param path [String]
    # @return [Status]
    # @raise [ParseError, GitError]
    def init_git(path)
      init_git_plan(path)
      real = File.realpath(path)
      gitignore = File.join(real, ".gitignore")
      File.write(gitignore, DEFAULT_GITIGNORE) unless File.exist?(gitignore)
      g = git(with_identity: true)
      g.run(%w[init -q -b main], chdir: real)
      g.run(%w[add -A], chdir: real)
      g.run(["commit", "--no-verify", "-m", "Initial commit"], chdir: real)
      status(real)
    end

    # @param name [String]
    # @return [void]
    def unlink(name)
      update_config { |cfg| cfg["projects"] = Array(cfg["projects"]).reject { |p| p["name"] == name } }
    end

    # @param url [String]
    # @param name [String, nil] defaults to the repository's name
    # @return [Plan]
    # @raise [ParseError]
    def clone_plan(url, name = nil)
      url = url.to_s.strip
      raise ParseError, "only https URLs can be cloned, such as https://github.com/owner/repo.git" unless url.match?(Repo::Git::CLONE_URL)

      name = new_name(name.to_s.empty? ? File.basename(url, ".git") : name)
      Plan.new(action: "clone", command: "git clone --depth 1 -- #{url} projects/#{name}", target: "projects/#{name}")
    end

    # Download a repository into projects/<name>. Only after the user confirmed the plan in the app.
    # @return [Project]
    # @raise [ParseError, GitError]
    def clone(url, name = nil)
      plan = clone_plan(url, name)
      FileUtils.mkdir_p(@dir)
      git.run(["clone", "--depth", "1", "--", url.to_s.strip, plan.target], chdir: @home)
      find(File.basename(plan.target))
    end

    # @param name [String]
    # @param template [String] "astro", "nextjs", "vite", or "blank"
    # @return [Plan]
    # @raise [ParseError]
    def create_plan(name, template: "astro")
      name = new_name(name)
      raise ParseError, "unknown template #{template.inspect}" unless TEMPLATES.include?(template)

      cmd = case template
            when "astro"
              "#{CREATE_ASTRO.call(name).join(' ')}   (in projects/), then " \
                "#{ProjectSetup.astro_check_fix.command}, git init and a first commit"
            when "nextjs"
              "#{CREATE_NEXT.call(name).join(' ')}   (in projects/), then git init and a first commit"
            when "vite"
              "#{CREATE_VITE.call(name).join(' ')}   (in projects/), then npm install --ignore-scripts, git init and a first commit"
            when "blank"
              "create index.html, style.css, app.js and package.json (no downloads), git init and a first commit"
            end
      Plan.new(action: "create", command: cmd, target: "projects/#{name}")
    end

    # Create a new project in projects/<name> from a starter template. Only after the user confirmed the plan.
    # @param name [String]
    # @param template [String] "astro", "nextjs", "vite", or "blank"
    # @return [Project]
    # @raise [ParseError, GitError, ConfigError]
    def create_project(name, template: "astro")
      plan = create_plan(name, template: template)
      name = File.basename(plan.target)
      FileUtils.mkdir_p(@dir)
      path = File.join(@dir, name)
      case template
      when "astro"
        r = Projects.run_fixed(CREATE_ASTRO.call(name), chdir: @dir, env: @env.to_h)
        raise ConfigError, "npm create astro failed: #{"#{r.stdout}\n#{r.stderr}".strip.lines.last(5).join.strip[0, 400]}" unless r.success?

        ok, output = ProjectSetup.run(ProjectSetup.astro_check_fix, path, @env.to_h)
        raise ConfigError, "installing #{ProjectSetup::ASTRO_CHECK_PACKAGES.join(', ')} failed: #{output.strip.lines.last(5).join.strip[0, 400]}" unless ok
      when "nextjs"
        r = Projects.run_fixed(CREATE_NEXT.call(name), chdir: @dir, env: @env.to_h)
        raise ConfigError, "create-next-app failed: #{"#{r.stdout}\n#{r.stderr}".strip.lines.last(5).join.strip[0, 400]}" unless r.success?
      when "vite"
        r = Projects.run_fixed(CREATE_VITE.call(name), chdir: @dir, env: @env.to_h)
        raise ConfigError, "npm create vite failed: #{"#{r.stdout}\n#{r.stderr}".strip.lines.last(5).join.strip[0, 400]}" unless r.success?

        ins = Projects.run_fixed(%w[npm install --ignore-scripts], chdir: path, env: @env.to_h)
        raise ConfigError, "npm install failed: #{"#{ins.stdout}\n#{ins.stderr}".strip.lines.last(5).join.strip[0, 400]}" unless ins.success?
      when "blank"
        FileUtils.mkdir_p(path)
        File.write(File.join(path, "index.html"), "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>#{name}</title>\n  <link rel=\"stylesheet\" href=\"style.css\">\n</head>\n<body>\n  <main><h1>#{name}</h1><p>Edit this page with VB Harness.</p></main>\n  <script src=\"app.js\"></script>\n</body>\n</html>\n")
        File.write(File.join(path, "style.css"), "body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 680px; line-height: 1.6; }\n")
        File.write(File.join(path, "app.js"), "// Ready for your changes.\n")
        File.write(File.join(path, "package.json"), JSON.pretty_generate({ "name" => name, "private" => true, "scripts" => { "check" => "node --check app.js" } }) + "\n")
      end
      File.write(File.join(path, ".gitignore"), DEFAULT_GITIGNORE) unless File.exist?(File.join(path, ".gitignore"))
      unless Dir.exist?(File.join(path, ".git"))
        g = git(with_identity: true)
        g.run(%w[init -q -b main], chdir: path)
        g.run(%w[add -A], chdir: path)
        g.run(["commit", "--no-verify", "-m", "New #{template} project"], chdir: path)
      end
      add_checks(path) if stack_for(path).nil? && Gates::Suggest.for(path)
      find(name)
    rescue CommandNotFoundError
      raise ConfigError, "npm was not found: install Node.js first"
    end

    # @param name [String]
    # @return [Project]
    def create_astro(name) = create_project(name, template: "astro")

    # A path for people: projects/<name>, ~/... for the home folder, the middle cut when long.
    # @param path [String]
    # @return [String]
    def display(path)
      p = path.to_s.tr("\\", "/").chomp("/")
      home = (@env["USERPROFILE"] || @env["HOME"]).to_s
      if (rest = below(p, @home))
        p = rest
      elsif !home.empty? && (rest = below(p, home))
        p = "~/#{rest}"
      end
      p.size > 48 ? "#{p[0, 18]}…#{p[-27..]}" : p
    end

    private

    # @return [String, nil] why a pasted path cannot be a project
    def path_problem(path)
      return "paste the folder's full path" unless path.is_a?(String) && !path.strip.empty?
      return "use a full path, starting at the drive or /" unless absolute?(path)
      return "no folder at that path" unless File.directory?(path)

      nil
    end

    def absolute?(path) = path.start_with?("/") || path.match?(%r{\A[A-Za-z]:[\\/]})

    # The part of path below base, found by walking up path's folders and comparing each with base on disk, so
    # different spellings of one folder (Windows short names, case) match. nil when path is not below base.
    def below(path, base)
      return nil unless File.directory?(base)

      parts = path.split("/")
      (parts.size - 1).downto(1) do |n|
        anc = parts.first(n).join("/")
        anc = "/" if anc.empty?
        anc = "#{anc}/" if anc.match?(/\A[A-Za-z]:\z/)
        return parts.drop(n).join("/") if File.directory?(anc) && File.identical?(anc, base)
      end
      nil
    end

    def same_dir?(a, b)
      File.identical?(a, b)
    rescue SystemCallError
      false
    end

    def inside?(real, root)
      root_real = File.realpath(root)
      real.downcase == root_real.downcase || real.downcase.start_with?("#{root_real.downcase}/") || real.downcase.start_with?("#{root_real.downcase}\\")
    rescue SystemCallError
      false
    end

    # @raise [ParseError]
    def new_name(name)
      n = name.to_s.strip
      raise ParseError, "a project name of letters, digits, . _ - (up to 64)" unless n.match?(NAME)
      raise ParseError, "a project named #{n} already exists" if list.any? { |p| p.name == n } || File.exist?(File.join(@dir, n))

      n
    end

    def unique(base)
      base = "project" if base.empty?
      base = base[0, 64]
      names = list.map(&:name)
      return base unless names.include?(base)

      (2..).each do |i|
        suffix = "-#{i}"
        candidate = "#{base[0, 64 - suffix.size]}#{suffix}"
        return candidate unless names.include?(candidate)
      end
    end

    # Linked projects as config.json has them now (cached by mtime and size).
    # @return [Hash{String=>String}]
    def linked_projects
      return @config&.projects || {} unless File.file?(@config_path)

      st = File.stat(@config_path)
      sig = [st.mtime, st.size]
      return @linked_cache if @linked_sig == sig && @linked_cache

      parsed = Config.parse(JSON.parse(File.read(@config_path, encoding: "UTF-8")), env: @env).projects
      @linked_sig = sig
      @linked_cache = parsed
    rescue Errno::ENOENT
      @linked_sig = nil
      @linked_cache = {}
    rescue JSON::ParserError
      {}
    end

    def update_config
      cfg = JSON.parse(File.read(@config_path, encoding: "UTF-8"))
      yield cfg
      Config.parse(cfg)
      State.write_json(@config_path, cfg)
      @linked_sig = nil
      @linked_cache = nil
    rescue Errno::ENOENT
      raise ParseError, "set up a model provider first (Settings), then link projects"
    end

    def git(with_identity: false)
      env = Gates::Env.build(@env, allow: @config&.gate_env_allow || []).merge("GIT_TERMINAL_PROMPT" => "0")
      if with_identity
        name = @env["GIT_AUTHOR_NAME"] || "VB Harness"
        email = @env["GIT_AUTHOR_EMAIL"] || "harness@localhost"
        env = env.merge("GIT_AUTHOR_NAME" => name, "GIT_AUTHOR_EMAIL" => email, "GIT_COMMITTER_NAME" => name, "GIT_COMMITTER_EMAIL" => email)
      end
      Repo::Git.new(env: env, cache_dir: File.join(@home, ".cache"), timeout: 600)
    end
  end
end
