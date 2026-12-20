# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "securerandom"
require "set"
require_relative "../errors"
require_relative "../model/client"
require_relative "../model/tokens"
require_relative "../prompts"
require_relative "../task/edits"
require_relative "../repo/map"
require_relative "../task/gather"
require_relative "../task/summarizer"
require_relative "../untrusted"
require_relative "checks"
require_relative "overview"
require_relative "plan"

module Harness
  module Plan
    # Calls the planner role, checks the plan, and feeds failed checks back (DESIGN.md 5.3). At most
    # maxReplanRounds replans; after that the plan and its problems go to the user.
    class Planner
      ACCEPTANCE_SCHEMA = {
        "type" => "object", "required" => ["kind"],
        "properties" => { "kind" => { "type" => "string", "enum" => ACCEPTANCE_KINDS }, "gate" => { "type" => "string" },
                          "path" => { "type" => "string" }, "write" => { "type" => "boolean" },
                          "describe" => { "type" => "string" }, "text" => { "type" => "string" } }
      }.freeze
      STRINGS = { "type" => "array", "items" => { "type" => "string" } }.freeze
      SCHEMA = {
        "type" => "object", "required" => ["tasks"],
        "properties" => {
          "tasks" => { "type" => "array", "items" => {
            "type" => "object", "required" => %w[id title intent type files acceptance],
            "properties" => { "id" => { "type" => "string" }, "title" => { "type" => "string" }, "intent" => { "type" => "string" },
                              "type" => { "type" => "string", "enum" => COMMIT_TYPES },
                              "files" => { "type" => "object", "properties" => { "create" => STRINGS, "modify" => STRINGS, "read" => STRINGS, "delete" => STRINGS } },
                              "dependsOn" => STRINGS, "acceptance" => { "type" => "array", "items" => ACCEPTANCE_SCHEMA } }
          } },
          "questions" => { "type" => "array", "items" => { "type" => "object", "required" => ["text"],
                                                           "properties" => { "text" => { "type" => "string" }, "blocking" => { "type" => "boolean" } } } }
        }
      }.freeze

      # plan: the last plan; rounds: replans used; issues: empty when the plan passed every check.
      Result = Data.define(:plan, :rounds, :issues)

      # @return [Repo::Map, nil] the context map built or reused during the last call
      attr_reader :map

      # @param client [Model::Client]
      # @param config [Config]
      # @param events [State::Events]
      # @param cache_dir [String, nil] the context map's cache (.cache/); nil disables it
      def initialize(client:, config:, events:, cache_dir: nil)
        @client = client
        @config = config
        @events = events
        @cache_dir = cache_dir
        @map = nil
      end

      # @param request [String] the user's feature request
      # @param root [String] worktree root
      # @param stack [Gates::Stack]
      # @param answers [Array<Array(String, String)>] [question, answer] pairs from harness answer
      # @param unavailable [Hash{String=>String}] gates the baseline could not run here, with why; never offered
      # @param findings [String, nil] what an investigating agent found in the repository (agent mode), model output
      # @param map [Repo::Map, nil] optional pre-built context map to reuse
      # @return [Result]
      # @raise [ModelOutputError, ModelUnavailableError, ContextOverflowError]
      def call(request:, root:, stack:, answers: [], unavailable: {}, findings: nil, map: nil)
        @findings = findings
        @nonce = SecureRandom.hex(6)
        @map = map || Repo::Map.new(root: root, cache_dir: @cache_dir, protected: stack.protected_paths)
        @events.emit(stage: "plan", kind: "stage_started")
        test_gates = Checks.test_gates(stack)
        system = Prompts.render("planner_system", max_files: @config.limits.max_files_per_task,
                                                  gates: (stack.gates.keys - unavailable.keys).join(", "),
                                                  tests: !(test_gates - unavailable.keys).empty?,
                                                  max_create_lines: max_create_lines)
        base_user = first_prompt(system, request, root, stack, answers)
        user = base_user
        check_budget = implementer_budget
        rounds = 0
        loop do
          plan = begin
            ask(system, user, rounds)
          rescue ModelOutputError => e
            raise if rounds >= @config.limits.max_replan_rounds

            # A cut-off or broken reply is one more round, not the end of the run: say what went wrong and ask for
            # a shorter plan (a field run lost its whole run to one truncated plan and one invalid JSON reply).
            rounds += 1
            @events.emit(stage: "plan", kind: "retried", detail: "replan #{rounds}: the reply could not be used (#{e.reason})")
            user = "#{base_user}\n\n" +
                   Prompts.render("planner_output_retry", reason: e.message[0, 300])
            next
          end
          plan = linked(tidied(plan, root))
          issues = Checks.run(plan, root: root, max_files: @config.limits.max_files_per_task, protected: stack.protected_paths,
                                    gates: stack.gates.keys, budget: check_budget, unavailable: unavailable,
                                    test_gates: test_gates, request: request)
          report(issues)
          return finish(plan, rounds, issues) if issues.empty? || rounds >= @config.limits.max_replan_rounds

          rounds += 1
          @events.emit(stage: "plan", kind: "retried", detail: "replan #{rounds}: #{issues.size} problems")
          user = "#{base_user}\n\n" +
                 Prompts.render("planner_replan", plan: fence(JSON.pretty_generate(plan.to_json_hash)),
                                                  issues: fence(issues.map { |i| "- #{i.message}" }.join("\n")))
        end
      end

      private

      # A file a task lists under both create and modify says one thing twice; only the disk can tell which. A field run
      # lost its whole plan, the right task on the right file, to this slip. Anything else is left for the checks.
      # @param plan [Plan]
      # @param root [String]
      # @return [Plan]
      def tidied(plan, root)
        fixed = []
        tasks = plan.tasks.map do |t|
          both = t.files.create & t.files.modify
          next t if both.empty?

          there, missing = both.partition { |rel| on_disk?(root, rel) }
          fixed << "#{t.id}: #{both.join(', ')}"
          t.with(files: t.files.with(create: t.files.create - there, modify: t.files.modify - missing))
        end
        unless fixed.empty?
          @events.emit(stage: "plan", kind: "accepted", subject: "listed as new and changed", detail: fixed.join("; ")[0, 300])
          plan = plan.with(tasks: tasks)
        end
        folded(plan)
      end

      # A task that changes no files (an inspection) cannot be proven by a gate. When another task writes, the
      # inspection is folded into it (its reading and its intent) instead of rejecting the plan: field runs lost every
      # replan to this one habit. A plan where nothing writes is left for the checks.
      # @param plan [Plan]
      # @return [Plan]
      def folded(plan)
        idle, writers = plan.tasks.partition { |t| writes(t).empty? }
        return plan if idle.empty? || writers.empty?

        gone = idle.to_h { |t| [t.id, t] }
        resolve_writer_deps = lambda do |ids, seen = Set.new|
          ids.each_with_object([]) do |d, out|
            next if seen.include?(d)

            seen.add(d)
            if gone.key?(d)
              out.concat(resolve_writer_deps.call(gone[d].depends_on, seen))
            else
              out << d
            end
          end
        end
        targets_for = lambda do |t, seen = Set.new|
          next [] if seen.include?(t.id)

          seen.add(t.id)
          direct_writers = writers.select { |w| w.depends_on.include?(t.id) }.map(&:id)
          next direct_writers unless direct_writers.empty?

          down_idle = idle.select { |x| x.depends_on.include?(t.id) }
          if down_idle.any?
            found = down_idle.flat_map { |x| targets_for.call(x, seen) }.uniq
            next found unless found.empty?
          end
          after = plan.tasks.drop(plan.tasks.index(t) + 1)
          [(after.find { |w| !gone.key?(w.id) } || writers.first).id]
        end
        into = idle.to_h { |t| [t.id, targets_for.call(t)] }
        tasks = writers.map do |w|
          mine = idle.select { |t| into[t.id].include?(w.id) }
          deps = resolve_writer_deps.call(w.depends_on).uniq.reject { |d| d == w.id }
          next w.with(depends_on: deps) if mine.empty?

          read = (w.files.read + mine.flat_map { |t| t.files.read }).uniq - writes(w)
          intent = ([w.intent] + mine.map { |t| "First: #{t.intent}" }).join("\n")
          asserts = mine.flat_map { |t| t.acceptance.select { |a| a.kind == "assert" } }
          acceptance = (w.acceptance + asserts.reject { |a| w.acceptance.include?(a) }).freeze
          w.with(depends_on: deps, intent: intent, files: w.files.with(read: read), acceptance: acceptance)
        end
        detail = into.flat_map { |from, tos| tos.map { |to| "#{from} -> #{to}" } }.join(", ")[0, 300]
        @events.emit(stage: "plan", kind: "accepted", subject: "inspection folded into the task that writes", detail: detail)
        plan.with(tasks: tasks)
      end

      # @return [Array<String>]
      def writes(task) = task.files.create + task.files.modify + task.files.delete

      # @return [Boolean]
      def on_disk?(root, rel)
        File.exist?(Repo::Paths.resolve_in_worktree(root, rel))
      rescue PathError
        false
      end

      # @param plan [Plan]
      # @return [Plan] with the dependencies the planner left out, which the events record
      def linked(plan)
        result = plan.linked
        added = result.tasks.zip(plan.tasks).flat_map { |now, was| (now.depends_on - was.depends_on).map { |d| "#{now.id} needs #{d}" } }
        @events.emit(stage: "plan", kind: "accepted", subject: "dependencies added", detail: added.join(", ")) unless added.empty?
        result
      end

      # @return [String]
      def fence(text)
        @nonce ? Untrusted.fence(text, nonce: @nonce) : Untrusted.fence(text)
      end

      # @return [String]
      def first_prompt(system, request, root, stack, answers)
        budget = Harness::Task::Gather.budget(client: @client, config: @config, role: :planner, system: system, schema: SCHEMA)
        budget -= Model::Tokens.estimate(request)
        @map ||= Repo::Map.new(root: root, cache_dir: @cache_dir, protected: stack.protected_paths)
        sections = Overview.sections(root: root, request: request, budget: [budget * 2 / 3, 0].max, protected: stack.protected_paths,
                                     map: @map, summarize: Harness::Task::Summarizer.new(client: @client, config: @config), nonce: @nonce)
        unless answers.empty?
          qa = answers.map { |q, a| "Q: #{q}\nA: #{a}" }.join("\n\n")
          sections << "Answers to your earlier questions:\n#{fence(qa)}"
        end
        if @findings
          sections << "What an agent found by reading this repository before planning (its output, so check it against the " \
                      "files above):\n#{fence(@findings)}"
        end
        Prompts.render("planner_user", request: request, sections: sections)
      end

      # About how many lines one new file can have and still fit in one implementer reply: half the output
      # allowance (the rest goes to thinking and the JSON around it) at about 40 bytes a line. A field task asked
      # for one 250-line file and every reply was cut off.
      # @return [Integer]
      def max_create_lines
        out = @config.profile_for(:implementer).max_output_tokens
        [(out * Model::Tokens::BYTES_PER_TOKEN / BYTES_PER_LINE / 2).floor, 20].max
      end

      BYTES_PER_LINE = 40

      # The implementer's budget, for the "fits the context" check.
      # @return [Integer]
      def implementer_budget
        system = Prompts.render("implement_system", rules: Prompts.render("edit_rules", files: "", tests: [], deletes: [], rewrite_bytes: @config.limits.whole_file_rewrite_max_bytes))
        Harness::Task::Gather.budget(client: @client, config: @config, role: :implementer, system: system, schema: Harness::Task::EditSet::SCHEMA)
      end

      # @return [Plan]
      def ask(system, user, rounds)
        c = @client.complete(:planner, Model::Messages.new(system: system, user: user), label: "plan#{rounds}",
                                                                                         parser: PlanParser.method(:parse), schema: SCHEMA)
        @events.emit(stage: "plan", kind: "accepted", subject: "#{c.value.tasks.size} tasks", attempt: rounds + 1, model: c.model,
                     profile: c.profile, tokens: { "in" => c.usage[:in], "out" => c.usage[:out] }, ms: c.ms)
        c.value
      rescue ModelOutputError => e
        @events.emit(stage: "plan", kind: "rejected", reason: e.reason, detail: e.message[0, 300], attempt: rounds + 1)
        raise
      end

      # @return [void]
      def report(issues)
        @events.emit(stage: "plan.check", kind: "stage_started")
        issues.each do |i|
          @events.emit(stage: "plan.check", kind: "rejected", task: i.task, reason: i.reason, detail: i.message[0, 300])
        end
        @events.emit(stage: "plan.check", kind: "accepted", detail: "all checks passed") if issues.empty?
        @events.emit(stage: "plan.check", kind: "stage_finished")
      end

      # @return [Result]
      def finish(plan, rounds, issues)
        @events.emit(stage: "plan", kind: "stage_finished", detail: issues.empty? ? "#{plan.tasks.size} tasks" : "gave up after #{rounds} replans")
        Result.new(plan: plan, rounds: rounds, issues: issues)
      end
    end
  end
end
