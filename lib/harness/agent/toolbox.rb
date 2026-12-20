# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "find"
require "json"
require "set"
require_relative "../errors"
require_relative "../gates/gate"
require_relative "../repo/atomic_file"
require_relative "../repo/filters"
require_relative "../plan/checks"
require_relative "../repo/paths"
require_relative "../task/edits"
require_relative "../untrusted"
require_relative "settings"

module Harness
  module Agent
    # The tools an agent works with. Reading: read_file, list_dir, search, find_symbol. Writing (task agents only):
    # edit_file, write_file, append_file, delete_file. Checking: run_gate (the stack's gates) and run_command (commands declared
    # in config, I3). Plus view_diff and finish. Every write goes through Task::Edits, so I2 and protectedPaths hold;
    # every result is fenced as untrusted (I9); no tool runs a command string a model wrote.
    class Toolbox
      READ_LINES = 200
      SEARCH_HITS = 40
      SEARCH_FILE_BYTES = 512 * 1024
      LIST_ENTRIES = 200
      # Whole-file rewrites an agent may make of an existing file: larger than the pipeline's, since the agent can
      # read the file first and its result is checked by the same gates.
      REWRITE_MAX_BYTES = 64 * 1024
      READ_MAX_LINE_BYTES = 2000
      READ_MAX_OUTPUT_BYTES = 32 * 1024
      MAX_QUESTION_CHARS = 2000
      SHORT_OUTPUT_TAIL = 800
      PARAM_WORD = %r{\A[A-Za-z0-9_.:/@'()\[\]+*?=][A-Za-z0-9_.:/@'()\[\]+*?= -]{0,119}\z}
      # A word may not name a place outside the worktree: no absolute path, drive letter, home folder or "..".
      PARAM_ESCAPE = %r{\A[/~]|\A[A-Za-z]:|(?:\A|/)\.\.(?:/|\z)}
      # Files read_file opens whole; larger ones are refused rather than loaded.
      READ_MAX_BYTES = 2 * 1024 * 1024
      # The project's check configuration: an agent that may edit it could make a failing gate pass without fixing
      # anything. Outside the files the plan names, it and existing tests are refused (see #guarded?).
      CHECK_CONFIG = Regexp.union(
        %r{(?:\A|/)package(?:-lock)?\.json\z}, %r{(?:\A|/)(?:ts|js)config[^/]*\.json\z},
        %r{\.config\.[cm]?[jt]s\z}, %r{\.config\.json\z}, %r{(?:\A|/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc)[^/]*\z},
        %r{(?:\A|/)(?:pnpm-workspace\.yaml|\.npmrc|\.nvmrc|Makefile|Rakefile|Gemfile|pyproject\.toml|setup\.cfg|tox\.ini)\z}
      )

      # Every tool call, for the record and the events.
      Call = Data.define(:tool, :args, :ok, :outcome)

      # @return [String] worktree root
      attr_reader :root
      # @return [Array<Call>]
      attr_reader :calls
      # @return [Set<String>] files written in this task, and those it created
      attr_reader :touched, :created
      # @return [String, nil] the agent's summary when it called finish
      attr_reader :finished

      # @param root [String] worktree root
      # @param protected [Array<String>]
      # @param runner [Gates::Runner, nil] nil: no gates or commands (investigation without them)
      # @param stack [Gates::Stack]
      # @param settings [Settings]
      # @param worktree [Repo::Worktree, nil] for view_diff
      # @param map [Repo::Map, nil] for find_symbol
      # @param writable [Boolean] false for the investigation agent
      # @param tests [Array<String>] the task's test files, for gates with {tests}
      # @param planned [Array<String>] the files the plan names for the task; only these may be check configuration
      #   or existing tests
      # @param ask [#call, nil] (question) -> answer text, for ask_user; nil offers no such tool
      # @param only [Array<String>, nil] the only files that may be written; nil: no such limit
      # @param deletable [Array<String>] the files the plan lets the task delete (its files.modify and files.delete);
      #   besides these, only files the agent created in this task may be deleted
      # @param reserved [Hash{String=>String}] files the plan gives to tasks still to come, each with that task's id;
      #   writing one here would leave its task nothing to do, so it is refused unless this task's plan names it too
      # @param visible [Array<String>, nil] the only files that may be read, listed or searched; nil: no such limit. For a
      #   folder that holds more than committed files (a user's own checkout, not a run's copy)
      # @param touched [Array<String>] initial set of files already written in this task
      # @param created [Array<String>] initial set of files already created in this task
      def initialize(root:, protected:, stack:, settings:, runner: nil, worktree: nil, map: nil, writable: false, tests: [],
                     planned: [], ask: nil, only: nil, deletable: [], reserved: {}, visible: nil, touched: [], created: [])
        @root = root
        @protected = protected
        @runner = runner
        @stack = stack
        @settings = settings
        @worktree = worktree
        @map = map
        @writable = writable
        @tests = tests
        @planned = normalize_list(planned)
        @deletable = normalize_list(deletable)
        @reserved = reserved.each_with_object({}) do |(p, id), out|
          out[Repo::Paths.normalize(p)] = id
        rescue PathError
          nil
        end
        @visible = visible && Set.new(visible)
        @visible_dirs = @visible && Set.new(@visible.flat_map { |f| ancestors(f) })
        @ask = ask
        @only = only && normalize_list(only)
        @calls = []
        @touched = Set.new(normalize_list(touched))
        @created = Set.new(normalize_list(created))
        @finished = nil
      end

      # @return [Array<Hash>] OpenAI tool definitions
      def definitions
        defs = [
          tool("read_file", "Read lines of a file in the repository (at most #{READ_LINES} per call; ask for the next range to read on).",
               { "path" => str, "start_line" => int, "end_line" => int }, %w[path]),
          tool("list_dir", "List the files and folders in a folder of the repository (\".\" for the top).", { "path" => str }, %w[path]),
          tool("search", "Find a piece of text in the repository's files. Returns path:line: text for each hit. Optional " \
                         "path limits it to a folder or file.", { "text" => str, "path" => str }, %w[text]),
          tool("find_symbol", "Find where a function, class, type, component or constant is defined.", { "name" => str }, %w[name])
        ]
        if @writable
          defs << tool("edit_file", "Replace one exact piece of text in an existing file. search must appear exactly once; read the " \
                                    "file first and copy it exactly.", { "path" => str, "search" => str, "replace" => str }, %w[path search replace])
          defs << tool("write_file", "Create a file, or rewrite an existing one whole (up to #{REWRITE_MAX_BYTES / 1024} KB). For a long " \
                                     "new file, write the first part here and add the rest with append_file.",
                       { "path" => str, "content" => str }, %w[path content])
          defs << tool("append_file", "Add text to the end of a file you created in this task.", { "path" => str, "content" => str }, %w[path content])
          defs << tool("delete_file", "Delete a file: only one the task lists for changing or deleting#{deletable_listing}, or one " \
                                      "you created in this task.", { "path" => str }, %w[path])
          defs << tool("view_diff", "Show your changes so far as a diff.", {}, [])
        end
        if @runner
          defs << tool("run_gate", "Run one of the project's checks on your changes: #{gate_listing}. Returns pass or " \
                                   "fail, the problems found and the end of the output.", { "name" => str }, %w[name])
          unless @settings.commands.empty?
            listing = @settings.commands.values.map { |c| "#{c.name}(#{c.params.keys.join(', ')}): #{c.description}" }.join("; ")
            defs << tool("run_command", "Run a command the project allows: #{listing}. Give its name and its parameters.",
                         { "name" => str, "params" => { "type" => "object" } }, %w[name])
          end
        end
        if @ask
          defs << tool("ask_user", "Ask the user one short question when the task is ambiguous and the code cannot tell you the " \
                                   "answer (at most #{MAX_QUESTION_CHARS} characters). Their trusted answer comes back directly; it may take minutes.",
                       { "question" => str }, %w[question])
        end
        defs << tool("finish", @writable ? "Say you are done, with a short summary of what you changed and why. The harness then runs " \
                                           "the project's checks itself." : "Hand in your findings.",
                     { "summary" => str }, %w[summary])
        defs
      end

      # Run one tool call. Unknown tools and bad arguments get an error text, never an exception.
      # @param name [String]
      # @param args [Object]
      # @return [String] the fenced result (except trusted ask_user replies)
      def call(name, args)
        args = {} unless args.is_a?(Hash)
        tool_name = name.to_s
        text = dispatch(tool_name, args)
        ok = !text.start_with?("error:")
        @calls << Call.new(tool: tool_name[0, 40], args: args.transform_values { |v| v.to_s[0, 120] }, ok: ok,
                           outcome: text.lines.first.to_s.strip[0, 160])
        tool_name == "ask_user" && ok ? text : Untrusted.fence(text)
      rescue PathError, ArgumentError, EncodingError => e
        @calls << Call.new(tool: name.to_s[0, 40], args: {}, ok: false, outcome: e.message[0, 160])
        Untrusted.fence("error: #{e.message}")
      end

      # Forget a finish, when the harness sends the agent back to work.
      # @return [void]
      def reset_finish
        @finished = nil
      end

      # @return [Boolean] whether the tool writes files
      def self.write_tool?(name) = %w[edit_file write_file append_file delete_file].include?(name)

      private

      def dispatch(name, args)
        case name
        when "read_file" then read_file(args["path"], args["start_line"], args["end_line"])
        when "list_dir" then list_dir(args["path"])
        when "search" then search(args["text"], args["path"])
        when "find_symbol" then find_symbol(args["name"])
        when "edit_file" then writable { edit_file(args["path"], args["search"], args["replace"]) }
        when "write_file" then writable { write_file(args["path"], args["content"]) }
        when "append_file" then writable { append_file(args["path"], args["content"]) }
        when "delete_file" then writable { delete_file(args["path"]) }
        when "view_diff" then writable { view_diff }
        when "run_gate" then run_gate(args["name"])
        when "run_command" then run_command(args["name"], args["params"])
        when "ask_user"
          return "error: there is no one to ask in this run" unless @ask

          question = args["question"].to_s.strip
          return "error: give the question" if question.empty?
          return "error: question is too long (#{question.length} characters; keep it to at most #{MAX_QUESTION_CHARS})" if question.length > MAX_QUESTION_CHARS

          @ask.call(question)
        when "finish"
          raw_summary = args["summary"].to_s
          @finished = raw_summary.strip.empty? ? "(no summary)" : raw_summary[0, 4000]
          raw_summary.length > 4000 ? "finished (warning: summary was truncated from #{raw_summary.length} to 4000 characters)" : "finished"
        else "error: unknown tool #{name[0, 40].inspect}"
        end
      end

      def writable
        @writable ? yield : "error: this agent only reads; it cannot change files"
      end

      def tool(name, description, properties, required)
        { "type" => "function", "function" => { "name" => name, "description" => description,
                                                 "parameters" => { "type" => "object", "properties" => properties, "required" => required } } }
      end

      def str = { "type" => "string" }
      def int = { "type" => "integer" }

      # --- reading ---

      def read_file(path, from, to)
        full = Repo::Paths.resolve_in_worktree(@root, path.to_s, protected: @protected)
        return "error: #{path} does not exist" unless File.file?(full) && visible?(Repo::Paths.normalize(path.to_s), full)

        if File.size(full) > READ_MAX_BYTES
          return "error: #{path} is #{File.size(full) / 1024} KB; read_file opens files up to #{READ_MAX_BYTES / 1024 / 1024} MB"
        end

        raw = File.binread(full).force_encoding(Encoding::UTF_8)
        invalid_utf8 = !raw.valid_encoding?
        lines = (invalid_utf8 ? raw.scrub : raw).lines
        from = [from.to_i, 1].max
        to = to.to_i.zero? ? from + READ_LINES - 1 : to.to_i
        to = [[to, from].max, from + READ_LINES - 1, lines.size].min
        return "#{path}: empty file" if lines.empty?
        return "error: #{path} has #{lines.size} lines (valid range: 1-#{lines.size})" if from > lines.size

        body = []
        bytes = 0
        shown_to = from - 1
        lines[(from - 1)..(to - 1)].each_with_index do |l, i|
          clean = l.chomp
          if clean.bytesize > READ_MAX_LINE_BYTES
            clean = "#{clean.byteslice(0, READ_MAX_LINE_BYTES).scrub('')}... (line truncated at #{READ_MAX_LINE_BYTES} bytes)"
          end
          row = "#{(from + i).to_s.rjust(5)}  #{clean}"
          break if !body.empty? && bytes + row.bytesize + 1 > READ_MAX_OUTPUT_BYTES

          body << row
          bytes += row.bytesize + 1
          shown_to = from + i
        end
        warn = invalid_utf8 ? " [warning: non-UTF-8 bytes replaced]" : ""
        more = if shown_to < to then "\n(output capped at #{READ_MAX_OUTPUT_BYTES / 1024} KB; read on from line #{shown_to + 1})"
               elsif shown_to < lines.size then "\n(#{lines.size - shown_to} more lines; read on from line #{shown_to + 1})"
               else ""
               end
        "#{path} lines #{from}-#{shown_to} of #{lines.size}#{warn}:\n#{body.join("\n")}#{more}"
      end

      def list_dir(path)
        rel = path.to_s.strip.empty? || path.to_s.strip == "." ? "" : Repo::Paths.normalize(path.to_s)
        full = rel.empty? ? File.realpath(@root) : Repo::Paths.resolve_in_worktree(@root, rel, protected: @protected)
        return "error: #{path} is not a folder" unless File.directory?(full) && (@visible.nil? || rel.empty? || @visible_dirs.include?(rel))

        entries = Dir.children(full).sort.reject do |e|
          child = rel.empty? ? e : "#{rel}/#{e}"
          child_full = File.join(full, e)
          e == ".git" || (File.directory?(child_full) && generated?(child, dir: true)) || Repo::Paths.protected?(child, @protected) ||
            (@visible && !@visible_dirs.include?(child) && !visible?(child, child_full))
        end
        lines = entries.first(LIST_ENTRIES).map { |e| File.directory?(File.join(full, e)) ? "#{e}/" : e }
        more = entries.size > LIST_ENTRIES ? "\n(#{entries.size - LIST_ENTRIES} more entries not shown; list a subdirectory to inspect further)" : ""
        "#{rel.empty? ? '.' : rel}:\n#{lines.join("\n")}#{more}"
      end

      def search(text, path)
        needle = text.to_s
        return "error: give the text to search for (at least 2 characters)" if needle.strip.length < 2

        base = path.to_s.strip.empty? || path.to_s.strip == "." ? "" : Repo::Paths.normalize(path.to_s)
        hits = []
        files(base).each do |rel|
          File.binread(File.join(@root, rel)).force_encoding(Encoding::UTF_8).scrub.each_line.with_index(1) do |line, n|
            next unless line.include?(needle)

            hits << "#{rel}:#{n}: #{line.chomp[0, 200]}"
            break if hits.size >= SEARCH_HITS
          end
          break if hits.size >= SEARCH_HITS
        end
        return "no match for #{needle[0, 80].inspect}#{base.empty? ? '' : " in #{base}"}" if hits.empty?

        hint = hits.size >= SEARCH_HITS ? "\n(showing first #{SEARCH_HITS} matches; narrow the search text or pass a path to limit it)" : ""
        "#{hits.size}#{hits.size >= SEARCH_HITS ? '+' : ''} matches:\n#{hits.join("\n")}#{hint}"
      end

      def find_symbol(name)
        name = name.to_s.strip
        return "error: give a symbol name" unless name.match?(/\A[A-Za-z_$][\w$]{0,80}\z/)

        if @map
          found = @map.find_symbol(name)
          return found.first(3).map { |rel| @map.signature(rel) }.join("\n\n") unless found.empty?
        end
        defs = search_definitions(name)
        defs.empty? ? "#{name}: no definition found" : defs.join("\n")
      end

      # Lines that look like a definition of name, for stacks without a context map.
      # @return [Array<String>]
      def search_definitions(name)
        pattern = /\b(?:def|class|module|function|const|let|var|type|interface|enum|struct|fn|func)\s+#{Regexp.escape(name)}\b/
        out = []
        files("").each do |rel|
          File.binread(File.join(@root, rel)).force_encoding(Encoding::UTF_8).scrub.each_line.with_index(1) do |line, n|
            out << "#{rel}:#{n}: #{line.strip[0, 200]}" if line.match?(pattern)
          end
          break if out.size >= 10
        end
        out.first(10)
      end

      # Text files under base, generated folders and protected paths left out.
      # @return [Array<String>]
      def files(base)
        root = File.realpath(@root)
        start = base.empty? ? root : Repo::Paths.resolve_in_worktree(@root, base, protected: @protected)
        return [base].select { |rel| visible?(rel, start) } if File.file?(start)

        if @visible
          prefix = base.empty? ? nil : "#{base}/"
          return @visible.filter_map do |rel|
            next if prefix && rel != base && !rel.start_with?(prefix)
            next if rel.split("/").include?(".git") || generated?(rel) || Repo::Paths.protected?(rel, @protected)

            full = File.join(root, rel)
            next unless File.file?(full) && File.size(full) <= SEARCH_FILE_BYTES && visible?(rel, full)

            rel
          end.sort
        end

        start_norm = start.tr("\\", "/").chomp("/")
        out = []
        Find.find(start) do |full|
          next if full == start

          rel_from_start = full.tr("\\", "/").delete_prefix("#{start_norm}/")
          rel = base.empty? ? rel_from_start : "#{base}/#{rel_from_start}"
          if File.directory?(full)
            Find.prune if File.basename(full) == ".git" || generated?(rel, dir: true) || Repo::Paths.protected?(rel, @protected)
            next
          end
          next if generated?(rel) || !File.file?(full) || File.size(full) > SEARCH_FILE_BYTES
          next if Repo::Paths.protected?(rel, @protected)

          out << rel
        end
        out.sort
      end

      # @param paths [Array<String>]
      # @return [Array<String>]
      def normalize_list(paths)
        Array(paths).filter_map do |p|
          Repo::Paths.normalize(p)
        rescue PathError
          nil
        end
      end

      # @param rel [String] normalized relative path
      # @param full [String] where it is
      # @return [Boolean] whether it may be read. A link counts as the file it leads to, so a tracked link cannot show
      #   an untracked or protected file
      def visible?(rel, full)
        return true if @visible.nil?
        return false unless @visible.include?(rel)
        return true unless File.symlink?(full) || File.realpath(full) != File.join(File.realpath(@root), rel)

        target = File.realpath(full).delete_prefix("#{File.realpath(@root)}/")
        @visible.include?(target) && !Repo::Paths.protected?(target, @protected)
      rescue SystemCallError
        false
      end

      # @return [Array<String>] every folder above a file
      def ancestors(file)
        parts = file.split("/")[0...-1]
        parts.each_index.map { |i| parts[0..i].join("/") }
      end

      # @return [Boolean]
      def generated?(rel, dir: false)
        !Repo::Filters.skip_reason(dir ? "#{rel}/" : rel).nil?
      end

      # --- writing (I2 through Task::Edits) ---

      def edit_file(path, search, replace)
        return "error: search must be the exact text to replace" if search.to_s.empty?

        apply(Task::Edit.new(op: "replace", path: path.to_s, content: nil, search: search.to_s, replace: replace.to_s), modify: true)
      end

      def write_file(path, content)
        apply(Task::Edit.new(op: "create", path: path.to_s, content: content.to_s, search: nil, replace: nil), modify: true)
      end

      def append_file(path, content)
        rel = Repo::Paths.normalize(path.to_s)
        return "error: #{rel} was not created in this task; append_file only extends files you created" unless @created.include?(rel)

        full = Repo::Paths.resolve_in_worktree(@root, rel, protected: @protected)
        current = File.binread(full).force_encoding(Encoding::UTF_8)
        apply(Task::Edit.new(op: "create", path: rel, content: current + content.to_s, search: nil, replace: nil), modify: true)
      end

      # Deleting obeys the rules writing does, and one more: only a file the plan lets the task change or delete, or one
      # the agent created in this task. A field run could not remove a file its task named, and committed nothing as done.
      # The path guard (I2, protectedPaths) runs in Task::Edits before the file is removed.
      # @return [String]
      def delete_file(path)
        rel = Repo::Paths.normalize(path.to_s)
        unless @deletable.include?(rel) || @created.include?(rel)
          allowed = (@deletable + @created.to_a).uniq.sort
          return "error: #{rel} is not a file this task may delete (#{allowed.empty? ? 'none' : allowed.join(', ')}); the " \
                 "plan must list it under files.delete (or files.modify), or you must have created it in this task"
        end
        refused = refusal(rel)
        return refused if refused

        edit = Task::Edit.new(op: "delete", path: rel, content: nil, search: nil, replace: nil)
        result = Task::Edits.apply(root: @root, edit_set: Task::EditSet.new(edits: [edit], tests: [], notes: ""),
                                   modify: [], create: [], delete: [rel], protected: @protected)
        return "error: #{result.rejections.first.message}" unless result.ok?

        @touched.merge(result.written)
        @created.delete(rel)
        "#{rel}: deleted"
      end

      # Why a file may not be written or deleted here, or nil when it may.
      # @return [String, nil]
      def refusal(rel)
        return "error: only #{@only.join(', ')} may be changed here" if @only && !@only.include?(rel)

        if (owner = @reserved[rel]) && !@planned.include?(rel)
          return "error: #{rel} belongs to task #{owner}, later in the plan; leave it to that task, or it will have " \
                 "nothing left to do. Finish this task with its own files. If its checks fail only because #{rel} is not " \
                 "written yet, say so in finish"
        end

        if guarded?(rel)
          return "error: #{rel} is #{CHECK_CONFIG.match?(rel) ? 'check configuration' : 'an existing test'}, which decides whether the " \
                 "project's checks pass, and this task's plan does not name it. Fix the code instead; if the check itself is " \
                 "wrong, say so in finish"
        end
        return nil unless !@touched.include?(rel) && @touched.size >= @settings.max_files_per_task

        "error: this task may change at most #{@settings.max_files_per_task} files (#{@touched.to_a.sort.join(', ')}); " \
          "finish, and leave the rest to another task"
      end

      # @return [String]
      def apply(edit, modify:)
        rel = Repo::Paths.normalize(edit.path)
        refused = refusal(rel)
        return refused if refused

        result = Task::Edits.apply(root: @root, edit_set: Task::EditSet.new(edits: [edit], tests: [], notes: ""),
                                   modify: modify ? [rel] : [], create: [rel], protected: @protected,
                                   rewrite_max_bytes: REWRITE_MAX_BYTES, own: @created.to_a)
        return "error: #{result.rejections.first.message}" unless result.ok?

        @touched.merge(result.written)
        @created.merge(result.created)
        result.written.empty? ? "#{rel}: no change" : "#{rel}: written (#{File.size(File.join(@root, rel))} bytes)"
      end

      # Check configuration, or a test that was there before this task, outside the files the plan names for it. A test
      # the agent wrote in this task proves nothing yet, so it may fix it: eval runs ran out of steps writing new copies.
      # @return [Boolean]
      def guarded?(rel)
        return false if @planned.include?(rel)

        CHECK_CONFIG.match?(rel) || (Plan::Checks::TEST_FILE.match?(rel) && !@created.include?(rel) && File.exist?(File.join(@root, rel)))
      end

      def view_diff
        return "error: no worktree" unless @worktree

        diff = @worktree.patch(context: 3)
        return "no changes yet" if diff.strip.empty?

        diff.length > 20_000 ? "#{diff[0, 20_000]}\n… (diff cut at 20000 characters)" : diff
      end

      # --- checking (I3: configured gates and commands only) ---

      # Added to a failing result of a gate configured with blocking: false. Without it an agent can spend its
      # whole budget on a check that could never stop the task (seen in the field: hours on a formatter).
      OPTIONAL_NOTE = "This check is optional: it never blocks the task. Fix it only when the fix is small and certain; " \
                      "otherwise leave it and go on."

      def run_gate(name)
        gate = @stack.gates[name.to_s]
        return "error: no gate named #{name.to_s[0, 40]}; use one of #{@stack.gates.keys.join(', ')}" unless gate

        files = @touched.select { |rel| File.file?(File.join(@root, rel)) }.sort
        result, output = @runner.run_with_output(gate, files: files, tests: @tests)
        text = describe(result, output, scope: gate.scope, blocking: gate.blocking != false)
        gate.blocking == false && result.status != "passed" ? "#{text}\n#{OPTIONAL_NOTE}" : text
      end

      # @return [String] the files the plan lists for deletion, for the tool's description
      def deletable_listing
        @deletable.empty? ? "" : " (#{@deletable.join(', ')})"
      end

      # @return [String] the gate names, with blocking/optional and scope labels
      def gate_listing
        @stack.gates.map do |name, gate|
          kind = gate.blocking == false ? "optional" : "blocking"
          "#{name} (#{kind}, scope: #{gate.scope})"
        end.join(", ")
      end

      def run_command(name, params)
        command = @settings.commands[name.to_s]
        unless command
          listing = @settings.commands.values.map { |c| "#{c.name}(#{c.params.keys.join(', ')})" }.join(", ")
          return "error: no command named #{name.to_s[0, 40]}; use one of #{listing}. name is one of these, never a shell command, " \
                 "and its values go in params. To look around, use list_dir, search and read_file"
        end

        values = params.is_a?(Hash) ? params : {}
        argv = command.argv.map do |a|
          key = a[/\A\{([a-z][a-z0-9_]*)\}\z/, 1]
          key ? param(command, key, values[key]) : a
        end
        gate = Gates::Gate.new(name: "command:#{command.name}", argv: argv, scope: "project", parser: nil, blocking: false,
                               cost_rank: 0, phase: "task", timeout_sec: command.timeout_sec)
        result, output = @runner.run_with_output(gate)
        describe(result, output)
      rescue ArgumentError => e
        "error: #{e.message}"
      end

      # A parameter value the command declared, checked by its kind; never a flag or a path outside the worktree.
      # @return [String]
      # @raise [ArgumentError]
      def param(command, key, value)
        kind = command.params.fetch(key)
        value = value.to_s.strip
        raise ArgumentError, "#{command.name} needs #{key}: call run_command with params {\"#{key}\": ...}" if value.empty?

        case kind
        when "path"
          rel = Repo::Paths.normalize(value)
          full = Repo::Paths.resolve_in_worktree(@root, rel, protected: @protected)
          raise ArgumentError, "#{key}: #{rel} does not exist" unless File.exist?(full)

          rel.start_with?("-") ? "./#{rel}" : rel
        else
          raise ArgumentError, "#{key}: allowed characters are letters, digits and . _ : / @ ' ( ) [ ] + * ? = - (not starting with - or containing control chars)" unless value.match?(PARAM_WORD)
          raise ArgumentError, "#{key}: must not name a place outside the repository" if value.match?(PARAM_ESCAPE)

          value
        end
      rescue PathError => e
        raise ArgumentError, "#{key}: #{e.message}"
      end

      # @return [String]
      def describe(result, output, scope: nil, blocking: nil)
        meta = []
        meta << (blocking ? "blocking" : "optional") unless blocking.nil?
        meta << "scope: #{scope}" if scope
        label = meta.empty? ? "" : " [#{meta.join(', ')}]"
        head = "#{result.gate}: #{result.status}#{result.reason ? " (#{result.reason})" : ''}#{label}"
        structured = result.diagnostics.any? { |d| d.code != "output" && d.code != "timeout" }
        problems = result.diagnostics.first(20).map { |d| "- #{[d.file, d.line].compact.join(':')}: #{d.message}" }
        shown_output = if output.empty? then nil
                       elsif structured && output.length > SHORT_OUTPUT_TAIL
                         "output (end, shortened):\n…#{output[-SHORT_OUTPUT_TAIL..]}"
                       else
                         "output (end):\n#{output}"
                       end
        [head, *problems, shown_output].compact.join("\n")
      end
    end
  end
end
