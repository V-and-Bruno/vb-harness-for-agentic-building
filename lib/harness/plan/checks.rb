# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "set"
require_relative "../errors"
require_relative "../repo/paths"
require_relative "../task/gather"
require_relative "../untrusted"
require_relative "plan"

module Harness
  module Plan
    # One failed plan check: a reason code (DESIGN.md 10.3) and a message fed back to the planner.
    Issue = Data.define(:task, :reason, :message)

    # Plan checks against the worktree (DESIGN.md 5.3).
    module Checks
      # A test file by the common conventions: a .test. or .spec. (or _test / _spec) file name, or a file under a
      # tests, test, __tests__, spec or e2e folder. A field plan once named a page as its own test, and the unit
      # gate then ran the test runner on the page.
      TEST_FILE = %r{(?:\A|/)(?:tests?|__tests__|spec|e2e)/|[._](?:test|spec)\.[A-Za-z0-9]+\z|(?:\A|/)test_[^/]+\.py\z}
      MAX_REQUEST_RESERVE_CHARS = 6000
      # A relative file path: at least one folder and an extension. The first folder has no inner dot, which leaves
      # out domains.
      QUOTED = /\x60([^\x60\n]+)\x60/ # text in backticks
      NAMED_PATH = %r{\A\.?[\w\[\]()-]+/(?:[\w.\[\]()-]+/)*[\w.\[\]()-]+\.[A-Za-z0-9]+\z}
      # @param plan [Plan]
      # @param root [String] worktree root
      # @param max_files [Integer] maxFilesPerTask
      # @param protected [Array<String>] protectedPaths
      # @param gates [Array<String>] gate names the stack defines
      # @param budget [Integer, nil] the implementer's token budget for the task and its files; nil skips the size check
      # @param unavailable [Hash{String=>String}] gates the baseline could not run here, with why
      # @param test_gates [Array<String>] gates that run a task's tests (scope "tests")
      # @param request [String, nil] the request the plan answers; nil skips the check that it covers the request's files
      # @return [Array<Issue>] empty when the plan passes
      def self.run(plan, root:, max_files:, protected:, gates:, budget: nil, unavailable: {}, test_gates: [], request: nil)
        issues = cycle(plan)
        issues.concat(uncovered(plan, request, root, protected)) if request
        plan.tasks.each do |t|
          earlier, deleted = state_before(plan, t)
          path_issues = paths(t, root, protected, earlier, deleted)
          issues.concat(writes_nothing(t))
          issues.concat(path_issues)
          issues.concat(files_count(t, max_files))
          issues.concat(acceptance(t, gates, unavailable, test_gates))
          issues.concat(size(t, root, protected, budget, request)) if budget && path_issues.empty?
        end
        issues
      end

      # @return [Array<Issue>]
      def self.cycle(plan)
        plan.ordered
        []
      rescue ParseError
        ids = plan.tasks.reject { |t| t.depends_on.empty? }.map(&:id)
        [Issue.new(task: nil, reason: "plan.cycle",
                   message: "tasks #{ids.join(', ')} depend on each other in a cycle; remove a dependency so they can run in order")]
      end

      # Paths a request names: anything in backticks that looks like one, and plain words two folders deep. One
      # folder is not enough in plain text, where "React/Next.js" looks the same as a path.
      # @param request [String]
      # @return [Array<String>]
      def self.named_paths(request)
        quoted = request.scan(QUOTED).flatten
        plain = request.gsub(QUOTED, " ").split(/[\s"'<>,;:!?]+/).map { |w| w.sub(/\A\(/, "").sub(/[.)]+\z/, "") }
        (quoted + plain.select { |w| w.count("/") >= 2 }).map { |w| w.delete_prefix("./") }.grep(NAMED_PATH).uniq
      end

      # A file the request names that is not in the repository and that no task creates. A field plan dropped the
      # page its request named, and every check still passed, because each one looks only at what the plan lists.
      # @return [Array<Issue>]
      def self.uncovered(plan, request, root, protected)
        created = plan.tasks.flat_map { |t| t.files.create.map { |p| norm_path(p) || p } }
        (named_paths(request).map { |p| norm_path(p) || p }.uniq - created).filter_map do |rel|
          next if File.exist?(Repo::Paths.resolve_in_worktree(root, rel, protected: protected))

          Issue.new(task: nil, reason: "plan.misses_request",
                    message: "the request names #{rel}, which does not exist, and no task creates it; " \
                             "list it under files.create of the task that builds it")
        rescue PathError
          nil
        end
      end

      # A task that only inspects or analyses has nothing a gate can prove; its reading belongs to the task that
      # makes the change.
      # @return [Array<Issue>]
      def self.writes_nothing(task)
        return [] unless (task.files.create + task.files.modify + task.files.delete).empty?

        [Issue.new(task: task.id, reason: "plan.no_changes",
                   message: "#{task.id} creates, modifies and deletes no files. Every task must change something: fold the inspection " \
                            "into the task that writes (list what it reads under files.read) and remove #{task.id}")]
      end

      # @return [Array<Issue>]
      def self.files_count(task, max_files)
        n = (task.files.create + task.files.modify + task.files.delete).uniq.size
        return [] if n <= max_files

        [Issue.new(task: task.id, reason: "plan.too_many_files",
                   message: "#{task.id} creates, modifies or deletes #{n} files; the limit is #{max_files} per task. Split it into smaller tasks")]
      end

      # @param stack [Gates::Stack]
      # @return [Array<String>] the per-task gates that run a task's tests
      def self.test_gates(stack)
        stack.gates.values.select { |g| g.scope == "tests" && g.phase == "task" }.map(&:name)
      end

      # Gates the baseline skipped (their tool is not installed, for example): no task can be proven with them.
      # @param baseline [Hash{String=>Gates::Result}]
      # @return [Hash{String=>String}] gate name => why
      def self.unavailable(baseline)
        baseline.select { |_, r| r.status == "skipped" }.to_h { |name, r| [name, r.reason.to_s[0, 120]] }
      end

      # Files created or deleted by the tasks a task depends on, directly or not (walking dependencies in order
      # so a delete followed by a recreate counts as existing, and a create followed by a delete counts as gone).
      # @return [Array(Set<String>, Set<String>)] [created_before, deleted_before]
      def self.state_before(plan, task)
        by_id = plan.tasks.to_h { |t| [t.id, t] }
        seen = Set.new
        todo = task.depends_on.dup
        until todo.empty?
          id = todo.shift
          next if seen.include?(id) || !by_id.key?(id)

          seen.add(id)
          todo.concat(by_id[id].depends_on)
        end
        ordered = begin
          plan.ordered.select { |t| seen.include?(t.id) }
        rescue ParseError
          seen.filter_map { |id| by_id[id] }
        end
        created = Set.new
        deleted = Set.new
        ordered.each do |t|
          t.files.create.each do |p|
            np = norm_path(p) || p
            created.add(np)
            deleted.delete(np)
          end
          t.files.delete.each do |p|
            np = norm_path(p) || p
            created.delete(np)
            deleted.add(np)
          end
        end
        [created, deleted]
      end

      # @param earlier [Set<String>] files an earlier task creates
      # @param deleted [Set<String>] files an earlier task deletes
      # @return [Array<Issue>]
      def self.paths(task, root, protected, earlier, deleted = Set.new)
        issues = []
        mod_norm = task.files.modify.filter_map { |p| norm_path(p) }.to_set
        del_norm = task.files.delete.filter_map { |p| norm_path(p) }.to_set
        (mod_norm & del_norm).each do |rel|
          issues << Issue.new(task: task.id, reason: "plan.missing_path",
                              message: "#{task.id}: #{rel} is listed under both files.modify and files.delete; keep it in only one")
        end
        listed = { "create" => task.files.create, "modify" => task.files.modify, "read" => task.files.read,
                   "delete" => task.files.delete }
        listed.each do |kind, list|
          list.each do |rel|
            full = Repo::Paths.resolve_in_worktree(root, rel, protected: protected)
            np = Repo::Paths.normalize(rel)
            exists = File.file?(full)
            if kind == "create" && File.exist?(full) && !deleted.include?(np)
              issues << Issue.new(task: task.id, reason: "plan.path_exists",
                                  message: "#{task.id}: #{rel} already exists (files.create); list it under files.modify instead")
            elsif kind != "create" && File.directory?(full)
              issues << Issue.new(task: task.id, reason: "plan.missing_path",
                                  message: "#{task.id}: #{rel} is a directory (files.#{kind}); list specific files instead")
            elsif kind != "create" && deleted.include?(np)
              issues << Issue.new(task: task.id, reason: "plan.missing_path",
                                  message: "#{task.id}: #{rel} (files.#{kind}) was deleted by an earlier task it depends on")
            elsif kind != "create" && !exists && !earlier.include?(np)
              issues << Issue.new(task: task.id, reason: "plan.missing_path",
                                  message: "#{task.id}: #{rel} does not exist (files.#{kind}) and no task it depends on creates it; " \
                                           "add the task that creates it to dependsOn, or list only existing files")
            end
          rescue PathError => e
            why = e.reason == Repo::Paths::PROTECTED ? "is a protected path" : "is outside the repository"
            issues << Issue.new(task: task.id, reason: "plan.protected_path", message: "#{task.id}: #{rel} #{why} and cannot be part of a task")
          end
        end
        issues
      end

      # @return [Array<Issue>]
      def self.acceptance(task, gates, unavailable, test_gates)
        provable = task.acceptance.select { |a| %w[gate test].include?(a.kind) }
        runnable = gates - unavailable.keys
        hint = runnable.empty? ? "no runnable gates are available in this repository" : "use one of #{runnable.join(', ')}"
        issues = []
        if provable.empty?
          issues << Issue.new(task: task.id, reason: "plan.no_acceptance",
                              message: "#{task.id} has no acceptance item of kind gate or test; add one so the task can be proven")
        end
        task.acceptance.select { |a| a.kind == "gate" && !gates.include?(a.gate) }.each do |a|
          issues << Issue.new(task: task.id, reason: "plan.unknown_gate",
                              message: "#{task.id}: there is no gate named #{a.gate}; #{hint}")
        end
        task.acceptance.select { |a| a.kind == "gate" && unavailable.key?(a.gate) }.each do |a|
          issues << Issue.new(task: task.id, reason: "plan.gate_unavailable",
                              message: "#{task.id}: the #{a.gate} gate cannot run in this repository (#{unavailable[a.gate]}); #{hint}")
        end
        task.acceptance.select { |a| a.kind == "test" && a.path }.each do |a|
          next if TEST_FILE.match?(a.path.to_s)

          issues << Issue.new(task: task.id, reason: "plan.not_a_test_file",
                              message: "#{task.id}: the test item's path #{a.path} is not a test file; give a test path " \
                                       "such as tests/<name>.test.ts, or prove the task with a gate instead")
        end
        if task.acceptance.any? { |a| a.kind == "test" }
          if test_gates.empty?
            issues << Issue.new(task: task.id, reason: "plan.gate_unavailable",
                                message: "#{task.id}: tests cannot run in this repository (no per-task test gate is configured); " \
                                         "prove the task with #{runnable.empty? ? 'another gate' : "one of #{runnable.join(', ')}"}")
          elsif (test_gates - unavailable.keys).empty?
            reasons = test_gates.map { |g| "#{g}: #{unavailable[g]}" }.join("; ")
            issues << Issue.new(task: task.id, reason: "plan.gate_unavailable",
                                message: "#{task.id}: tests cannot run in this repository (#{reasons}); " \
                                         "prove the task with #{runnable.empty? ? 'another gate' : "one of #{runnable.join(', ')}"}")
          end
        end
        issues
      end

      # @return [Array<Issue>]
      def self.size(task, root, protected, budget, request = nil)
        reserved = if request && !request.strip.empty?
                     [Untrusted.fence(request.strip[0, MAX_REQUEST_RESERVE_CHARS])]
                   else
                     []
                   end
        Harness::Task::Gather.build(task: task, root: root, budget: budget, protected: protected,
                                    task_text: Untrusted.fence(task.prompt_text), reserved: reserved)
        []
      rescue TaskTooLargeError => e
        [Issue.new(task: task.id, reason: "plan.too_large_for_context", message: e.message)]
      end

      # @return [String, nil]
      def self.norm_path(path)
        Repo::Paths.normalize(path)
      rescue PathError
        nil
      end
      private_class_method :cycle, :uncovered, :writes_nothing, :files_count, :state_before, :paths, :acceptance, :size, :norm_path
    end
  end
end
