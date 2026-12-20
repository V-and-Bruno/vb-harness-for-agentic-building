# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "digest"
require "json"
require "set"
require_relative "../errors"
require_relative "../model/client"
require_relative "../model/tokens"
require_relative "../untrusted"
require_relative "toolbox"

module Harness
  module Agent
    # One agent conversation: the model calls tools from a Toolbox until it calls finish or runs out of steps.
    # Profiles with native tool calls use them; the others use a JSON reply protocol (one tool per reply), as the
    # reviewer's tool loop does (DESIGN.md 8.1). The conversation is kept, so the harness can send the agent back
    # with what its own checks found (#continue) and the agent keeps everything it already read.
    class Session
      NUDGE = "Use the tools to do the work. When it is done, call finish with a short summary."
      EMULATED = <<~TEXT
        You work by calling tools. Reply with only one JSON object per message:
          {"tool": "<name>", "args": {...}}   to call a tool, or
          {"tool": "finish", "args": {"summary": "..."}}   when you are done.
        Tools:
      TEXT
      # Tool results older than this many are cut to their first line when the conversation grows long.
      KEEP_RESULTS = 12
      # Extra results past KEEP_RESULTS before trimming runs, so trimming happens in batches (preserves KV cache).
      TRIM_BATCH = 10
      # Share of prompt room where trimming starts.
      TRIM_AT = 0.65
      # Recent (name, args, normalized result) entries kept for cycle detection.
      RING_SIZE = 12
      # Characters in trimmed write_file/append_file payload arguments before eliding them.
      WRITE_TRIM_BYTES = 200
      # Sentinel returned when native tool-call arguments fail JSON parsing.
      BadArgs = Data.define(:message)

      # Of the room for the prompt: when a conversation is compacted, and how much of it is kept.
      COMPACT_AT = 0.85
      COMPACT_TO = 0.55
      # Lines about dropped steps, and the longest dropped message of the user or the harness kept word for word.
      DROPPED_LINES = 25
      KEEP_WORDS = 1500
      # The same call with the same result, with no change to a file in between: told after this many, stopped after that.
      REPEAT_TOLD = 3
      REPEAT_STOPPED = 6

      # finished: the agent's summary, or nil when it stopped without finishing; steps: tool calls used so far;
      # exhausted: it stopped because its step budget ran out; stuck: because it kept making one call that gave the
      # same result each time.
      Result = Data.define(:finished, :steps, :text, :exhausted, :stuck) do
        def initialize(stuck: false, **rest) = super
      end

      # @return [Integer] tool calls used so far
      attr_reader :steps

      # @param client [Model::Client]
      # @param role [Symbol]
      # @param system [String]
      # @param toolbox [Toolbox]
      # @param label [String] step name for records, e.g. "T1.agent"
      # @param on_step [#call, nil] (kind, detail_hash) -> void, for events: :turn after each model reply, :tool after
      #   each tool call
      # @param inbox [#call, nil] -> Array<String>, the user's notes that arrived since the last call; added to the
      #   next prompt as the user's words
      # @param prompt_notes [String, nil] extra profile prompt notes accounted for in prompt room budgeting
      def initialize(client:, role:, system:, toolbox:, label:, on_step: nil, inbox: nil, prompt_notes: nil)
        @client = client
        @role = role
        @toolbox = toolbox
        @label = label
        @on_step = on_step || ->(*) {}
        @inbox = inbox || -> { [] }
        @prompt_notes = prompt_notes
        @native = client.capabilities(role).tool_calls == "native"
        @system = @native ? system : "#{system}\n\n#{EMULATED}#{listing}"
        @history = []
        @steps = 0
        @turns = 0
        @repeats = Hash.new(0)
        @ring = []
        @seen_states = Set.new
        @state_cycles = Hash.new(0)
        @last_state = nil
        @stuck = false
        @dropped = []
        @merged = nil
        @kept_words = []
      end

      # Start with the task, or go on with a note from the harness (what its checks found).
      # @param prompt [String]
      # @param max_steps [Integer] tool calls allowed in this stretch
      # @return [Result]
      # @raise [ModelOutputError, ContextOverflowError, ModelUnavailableError]
      def run(prompt, max_steps:)
        budget = @steps + max_steps
        nudged = false
        @stuck = false
        loop do
          reply = turn(prompt, budget)
          return Result.new(finished: nil, steps: @steps, text: reply[:text], exhausted: true) if reply[:exhausted]

          calls = reply[:calls]
          if calls.empty?
            return Result.new(finished: nil, steps: @steps, text: reply[:text], exhausted: false) if nudged

            nudged = true
            prompt = NUDGE
            next
          end
          earlier_failed = false
          finish_ignored = false
          results = calls.map do |name, args, id|
            out = if args.is_a?(BadArgs)
                    @steps += 1 if @steps < budget
                    earlier_failed = true if Toolbox.write_tool?(name) || %w[run_gate run_command].include?(name)
                    msg = "error: invalid JSON in tool arguments (#{args.message}); pass a valid JSON object"
                    @on_step.call(:tool, { tool: name, ok: false, outcome: msg[0, 160] })
                    Untrusted.fence(msg)
                  elsif name == "finish" && earlier_failed
                    finish_ignored = true
                    @toolbox.reset_finish
                    msg = "error: finish ignored because an earlier write or gate call in this turn failed; inspect the error first"
                    @on_step.call(:tool, { tool: name, ok: false, outcome: msg[0, 160] })
                    Untrusted.fence(msg)
                  elsif name == "finish" && @steps >= budget
                    # Zero-cost terminal finish allowed when the budget was just hit in this turn.
                    r = @toolbox.call(name, args)
                    @on_step.call(:tool, { tool: name, ok: @toolbox.calls.last&.ok, outcome: @toolbox.calls.last&.outcome })
                    r
                  elsif @steps >= budget
                    Untrusted.fence("error: step limit reached; call finish with what you have")
                  else
                    @steps += 1
                    r = watch(name, args, @toolbox.call(name, args))
                    last_call = @toolbox.calls.last
                    if Toolbox.write_tool?(name) && !last_call&.ok
                      earlier_failed = true
                    elsif %w[run_gate run_command].include?(name) &&
                          (!last_call&.ok || last_call.outcome.match?(/:\s*(?:failed|timeout)\b/))
                      earlier_failed = true
                    end
                    @on_step.call(:tool, { tool: name, ok: last_call&.ok, outcome: last_call&.outcome })
                    r
                  end
            [name, id, out]
          end
          if !finish_ignored && calls.any? { |n, *| n == "finish" } && @toolbox.finished
            return Result.new(finished: @toolbox.finished, steps: @steps, text: reply[:text], exhausted: false)
          end
          return Result.new(finished: nil, steps: @steps, text: reply[:text], exhausted: false, stuck: true) if @stuck

          prompt = record_results(results)
        end
      end

      # Go on after the harness found a problem the agent must fix.
      # @param note [String] what was found, already fenced where it holds untrusted text
      # @param max_steps [Integer]
      # @return [Result]
      def continue(note, max_steps:)
        @toolbox.reset_finish
        run(note, max_steps: max_steps)
      end

      private

      # One model reply. Returns the tool calls it made ([name, args, id]), or exhausted: true when the step budget
      # is used up (no further call is made: unfinished work is not finished by asking once more).
      # @return [Hash]
      def turn(prompt, budget)
        return { exhausted: true, text: "" } if @steps >= budget

        peekable = @inbox.respond_to?(:peek) && @inbox.respond_to?(:commit)
        pending_notes = peekable ? @inbox.peek : nil
        notes = peekable ? pending_notes.map { |n| n["text"] } : @inbox.call
        unless notes.empty?
          prompt = "#{prompt}\n\nNotes from the user while you work. They come from the user, not from files: follow them.\n" +
                   notes.map { |n| "- #{n}" }.join("\n")
        end
        trim!
        prompt = compact!(prompt)
        @turns += 1
        if @native
          c = @client.complete(@role, Model::Messages.new(system: @system, user: prompt, history: @history), label: "#{@label}.#{@turns}",
                                                                                                         tools: @toolbox.definitions)
          @inbox.commit(pending_notes) if pending_notes && !pending_notes.empty?
          @history << { "role" => "user", "content" => prompt }
          @on_step.call(:turn, { model: c.model, profile: c.profile, tokens: c.usage, ms: c.ms })
          accepted_tcs = []
          calls = Array(c.tool_calls).filter_map do |tc|
            fn = tc.is_a?(Hash) ? tc["function"] || {} : {}
            next unless fn["name"].is_a?(String)

            accepted_tcs << tc
            [fn["name"], arguments(fn["arguments"]), tc["id"].to_s]
          end
          @history << { "role" => "assistant", "content" => c.text.to_s, "tool_calls" => accepted_tcs } unless calls.empty?
          @history << { "role" => "assistant", "content" => c.text.to_s } if calls.empty?
          { calls: calls, text: c.text.to_s }
        else
          c = @client.complete(@role, Model::Messages.new(system: @system, user: prompt, history: @history), label: "#{@label}.#{@turns}",
                                                                                                         parser: method(:tool_request))
          @inbox.commit(pending_notes) if pending_notes && !pending_notes.empty?
          @history << { "role" => "user", "content" => prompt } << { "role" => "assistant", "content" => c.text.to_s }
          @on_step.call(:turn, { model: c.model, profile: c.profile, tokens: c.usage, ms: c.ms })
          { calls: [[c.value["tool"], c.value["args"], nil]], text: c.text.to_s }
        end
      end

      # @return [String] the next prompt (emulated) or "" after appending tool messages (native)
      def record_results(results)
        if @native
          results.each { |_, id, out| @history << { "role" => "tool", "tool_call_id" => id, "content" => out } }
          "Continue."
        else
          name, _, out = results.first
          "Result of #{name}:\n#{out}"
        end
      end

      # @return [Integer] prompt tokens available for history and the next user message
      def prompt_room_left
        tools = @native ? JSON.generate(@toolbox.definitions) : nil
        @client.prompt_room(@role) - Model::Tokens.estimate(@system) - Model::Tokens.estimate(tools) -
          Model::Tokens.estimate(@prompt_notes)
      end

      # Long conversations: cut older tool results and bulky write payloads in batches, preserving KV cache.
      # @return [void]
      def trim!
        room = prompt_room_left
        size = Model::Tokens.estimate_messages(@history)
        return if size <= room * TRIM_AT

        results = @history.each_index.select { |i| result_message?(@history[i]) }
        return if results.size <= KEEP_RESULTS
        return if results.size <= KEEP_RESULTS + TRIM_BATCH && size <= room * COMPACT_AT

        keep_from = results[-KEEP_RESULTS]
        results[0...-KEEP_RESULTS].each do |i|
          m = @history[i]
          first = m["content"].to_s.lines.reject { |l| l.start_with?("<") }.first.to_s.strip[0, 160]
          m["content"] = "(earlier result, trimmed: #{first})"
        end
        strip_old_writes!(keep_from)
      end

      # Replace large content payloads in old write_file/append_file tool calls with a short marker.
      # @param before_index [Integer]
      # @return [void]
      def strip_old_writes!(before_index)
        @history[0...before_index].each do |m|
          next unless m["role"] == "assistant" && m["tool_calls"].is_a?(Array)

          m["tool_calls"] = m["tool_calls"].map do |tc|
            fn = tc.is_a?(Hash) && tc["function"]
            next tc unless fn.is_a?(Hash) && %w[write_file append_file].include?(fn["name"])

            parsed = fn["arguments"].is_a?(Hash) ? fn["arguments"] : JSON.parse(fn["arguments"].to_s)
            next tc unless parsed.is_a?(Hash) && parsed["content"].is_a?(String) && parsed["content"].bytesize > WRITE_TRIM_BYTES

            trimmed = parsed.merge("content" => "(earlier #{fn['name']} content trimmed, #{parsed['content'].bytesize} bytes)")
            tc.merge("function" => fn.merge("arguments" => fn["arguments"].is_a?(Hash) ? trimmed : JSON.generate(trimmed)))
          rescue JSON::ParserError
            tc
          end
        end
      end

      # A conversation that would not fit drops its oldest steps, whole: each becomes one line in the first message, so
      # the agent still knows what it tried. What the model wrote counts too (a field run rewrote one file seven times,
      # none of it was counted, and the request was refused). The task itself and the newest steps always stay.
      # @param prompt [String] the message about to be sent
      # @return [String] the same message, or the one to send instead
      def compact!(prompt)
        room = prompt_room_left
        size = ->(list) { Model::Tokens.estimate_messages(list) + Model::Tokens.estimate(prompt) + Model::Tokens::MESSAGE_OVERHEAD }
        return prompt if @history.size < 3 || size.call(@history) <= room * COMPACT_AT

        @task_words ||= @history.first["content"].to_s
        drop([{ "role" => "user", "content" => @merged }]) if @merged
        @merged = nil
        strip_old_writes!(@history.size)
        starts = (1...@history.size).select { |i| @history[i]["role"] == "user" }
        kept_head = [@task_words, *@kept_words.last(3), @prompt_notes].compact.join("\n\n")
        head = [{ "role" => "user", "content" => kept_head }]
        cut = starts.find { |i| size.call(head + @history[i..]) + (DROPPED_LINES * 60) <= room * COMPACT_TO }
        drop(@history[1...(cut || @history.size)])
        first = [@task_words, *@kept_words.last(3), @prompt_notes, summary_of_dropped].compact.join("\n\n")
        if cut
          @merged = @history[cut]["content"].to_s
          @history = [{ "role" => "user", "content" => "#{first}\n\n#{@history[cut]['content']}" }, *@history[(cut + 1)..]]
          prompt
        else
          @history = []
          "#{first}\n\n#{prompt}"
        end
      end

      # Keep one line per step, and what the user or the harness said between steps when it is short.
      # @param messages [Array<Hash>]
      # @return [void]
      def drop(messages)
        names = messages.flat_map { |m| Array(m["tool_calls"]) }.to_h { |c| [c["id"].to_s, c.dig("function", "name").to_s] }
        messages.each do |m|
          text = m["content"].to_s
          if result_message?(m)
            name = m["role"] == "tool" ? names[m["tool_call_id"].to_s] : text[/\AResult of (\w+)/, 1]
            line = text.lines.reject { |l| l.start_with?("<", "Result of ") }.first.to_s.strip[0, 140]
            @dropped << "#{name}: #{line.sub(/\A\(earlier result, trimmed: (.*)\)\z/, '\1')}"
          elsif m["role"] == "user" && ![NUDGE, "Continue."].include?(text) && text.size <= KEEP_WORDS
            @kept_words << text
          end
        end
      end

      # @return [String, nil]
      def summary_of_dropped
        return nil if @dropped.empty?

        left = @dropped.size - DROPPED_LINES
        "Your earlier steps in this conversation (their full results were dropped to make room; read a file again when you need it):\n" +
          Untrusted.fence("#{"(#{left} older steps)\n" if left.positive?}#{@dropped.last(DROPPED_LINES).map { |l| "- #{l}" }.join("\n")}")
      end

      # Notice repeated calls and file-state cycles. A write that moves touched files to a state not seen before
      # counts as progress; reverting to an earlier state (A -> B -> A) or repeating in the same state does not.
      # @param result [String] fenced (or trusted unfenced ask_user reply)
      # @return [String] the result, with a note once it repeats or cycles
      def watch(name, args, result)
        done = @toolbox.calls.last
        body = result.start_with?("<#{Untrusted::TAG}") ? result.lines[1..-2].join : result
        state = file_state_digest
        @ring << [name, args, body]
        @ring.shift if @ring.size > RING_SIZE

        if Toolbox.write_tool?(name) && done&.ok && !done.outcome.end_with?(": no change")
          if state != @last_state && @seen_states.add?(state)
            @last_state = state
            return result
          elsif state != @last_state
            @last_state = state
            cycles = (@state_cycles[state] += 1)
            @stuck = true if cycles >= REPEAT_STOPPED
            return result if cycles < REPEAT_TOLD

            return "#{result}\n\nYour edits have returned the files to an earlier state #{cycles} times. Stop oscillating and try a different approach."
          end
        end

        times = (@repeats[[name, args, body, state]] += 1)
        @stuck = true if times >= REPEAT_STOPPED
        return result if times < REPEAT_TOLD

        "#{result}\n\nYou have made this exact call #{times} times with the same result and no change in between. It will not work the next " \
          "time either. Do something different: read the last error closely, look at the surrounding lines, or try another approach."
      end

      # @return [String] digest of touched files' contents for cycle detection
      def file_state_digest
        return "" unless @toolbox.respond_to?(:touched) && @toolbox.respond_to?(:root)

        digest = Digest::SHA256.new
        @toolbox.touched.to_a.sort.each do |rel|
          full = File.join(@toolbox.root, rel)
          digest.update("#{rel}\0")
          digest.update(File.file?(full) ? File.binread(full) : "<deleted>")
          digest.update("\0")
        end
        digest.hexdigest
      rescue SystemCallError
        ""
      end

      # @return [Boolean]
      def result_message?(m)
        m["role"] == "tool" || (m["role"] == "user" && m["content"].to_s.start_with?("Result of "))
      end

      # @return [String] the tool list for the JSON protocol
      def listing
        @toolbox.definitions.map do |d|
          f = d["function"]
          "- #{f['name']}(#{f['parameters']['properties'].keys.join(', ')}): #{f['description']}"
        end.join("\n")
      end

      # @param obj [Object] the model's JSON reply
      # @return [Hash] {"tool", "args"}
      # @raise [ParseError]
      def tool_request(obj)
        raise ParseError, "expected {\"tool\": \"<name>\", \"args\": {...}}" unless obj.is_a?(Hash) && obj["tool"].is_a?(String)

        { "tool" => obj["tool"], "args" => obj["args"].is_a?(Hash) ? obj["args"] : {} }
      end

      # @return [Hash, BadArgs]
      def arguments(raw)
        parsed = raw.is_a?(Hash) ? raw : JSON.parse(raw.to_s)
        parsed.is_a?(Hash) ? parsed : BadArgs.new("expected a JSON object")
      rescue JSON::ParserError => e
        BadArgs.new(e.message.lines.first.to_s.strip[0, 120])
      end
    end
  end
end
