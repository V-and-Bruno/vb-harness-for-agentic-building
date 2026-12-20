# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "securerandom"
require_relative "../errors"
require_relative "../figma/designs"
require_relative "../model/http"
require_relative "../model/probe"
require_relative "../model/stream"
require_relative "../model/tokens"
require_relative "../prompts"
require_relative "../untrusted"
require_relative "chat_tools"

module Harness
  module UI
    # Chat mode (DESIGN.md 11.3): the conversation goes to the chosen model and streams back. It is fitted to the
    # context with the budget rules of section 7: the newest messages are kept, and the oldest become a summary.
    class Conversation
      SUMMARY_TOKENS = 600
      LIST_TIMEOUT = 2
      JOB_TTL = 300
      # Room kept for one picture when fitting a chat to the context. Servers count pictures differently; this is a
      # safe middle, and only decides how many old messages are kept.
      IMAGE_TOKENS = 1500
      MAX_IMAGES = 3
      # All pictures of one message, as sent (the request limit is HTTP::MAX_BODY). The page shrinks them first.
      MAX_IMAGE_CHARS = 900_000
      # A picture as the page sends it, and what its first bytes must be.
      IMAGE = %r{\Adata:image/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})\z}
      MAGIC = { "png" => "\x89PNG\r\n\x1A\n".b, "jpeg" => "\xFF\xD8\xFF".b, "webp" => "RIFF".b }.freeze
      # Of the context, the part kept free for what the tools return, and characters per token when counting it.
      TOOL_SHARE = 0.35
      CHARS_PER_TOKEN = 3
      UNSEEN = "[A picture was attached here, but this model cannot see pictures.]"

      # @param raw [Object] the pictures of a message, as the page sent them
      # @return [Array<String>] the same data URLs, checked
      # @raise [ParseError]
      def self.images(raw)
        return [] if raw.nil?
        raise ParseError, "up to #{MAX_IMAGES} pictures" unless raw.is_a?(Array) && raw.size <= MAX_IMAGES && raw.all?(String)
        raise ParseError, "the pictures are too large" if raw.sum(&:bytesize) > MAX_IMAGE_CHARS

        raw.each do |url|
          m = IMAGE.match(url) or raise ParseError, "a picture must be a PNG, JPEG or WebP"
          raise ParseError, "a picture must be a PNG, JPEG or WebP" unless m[2].unpack1("m").start_with?(MAGIC.fetch(m[1]))
        end
      end
      RETRY_NOTICE = "The model ran out of room while thinking; asking again with thinking off."

      # @param config [Config]
      # @param chats [Chats]
      # @param probe [Model::Probe]
      # @param stream [Model::Stream]
      # @param http [Model::Http]
      # @param env [Hash{String=>String}]
      # @param tools [#call, nil] (project name, room) -> ChatTools, for a project the user picked; nil: no reading
      # @param clock [#call] monotonic seconds, for how long the model thought
      def initialize(config:, chats:, probe:, stream:, http:, env:, tools: nil, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) })
        @config = config
        @chats = chats
        @probe = probe
        @stream = stream
        @http = http
        @env = env
        @tools = tools
        @clock = clock
        @jobs = {}
        @mutex = Mutex.new
      end

      # Every model of every configured profile, as "profile · model id".
      # @return [Array<Hash>] profile, model, label, and error when the server could not be asked
      def models
        profiles = @config.profiles.values
        return [] if profiles.empty?
        return fetch_models(profiles.first) if profiles.size == 1

        profiles.map { |p| Thread.new { fetch_models(p) } }.flat_map(&:value)
      end

      # What the chosen model can do, for the page: measured by the probe, never assumed (I1).
      # @param choice [Hash, nil] {"profile", "model"}
      # @return [Hash] {"images" => Boolean, "tools" => Boolean}
      def abilities(choice)
        caps = capabilities({ "model" => choice })
        { "images" => caps&.images == "native", "tools" => caps&.tool_calls == "native" }
      end

      # @param choice [Hash, nil] {"profile", "model"}
      # @return [Integer, nil]
      def context_tokens(choice) = capabilities({ "model" => choice })&.context_tokens

      # Estimated tokens currently used by a chat's active (uncompacted) messages plus any saved summary.
      # @param chat [Hash]
      # @return [Integer]
      def used_tokens(chat)
        cached = chat["summary"]
        upto = cached.is_a?(Hash) && cached["upTo"].is_a?(Integer) ? cached["upTo"] : -1
        turns = Array(chat["messages"]).each_with_index.select { |m, i| i > upto && %w[user assistant].include?(m["role"]) }
        total = turns.sum do |m, _|
          file_text = Array(m["files"]).map { |f| f["content"].to_s }.join("\n")
          Model::Tokens.estimate("#{m['content']}#{m['design']}#{file_text}") + Model::Tokens::MESSAGE_OVERHEAD + (Array(m["images"]).size * IMAGE_TOKENS)
        end
        total += Model::Tokens.estimate(cached["text"].to_s) + Model::Tokens::MESSAGE_OVERHEAD if upto >= 0 && cached["text"]
        total
      end

      # Compact the conversation on demand: summarize all turns so far into chat["summary"] and free context.
      # @param chat_id [String]
      # @return [Hash] the updated chat
      # @raise [ParseError, ModelUnavailableError]
      def compact(chat_id)
        chat = @chats.get(chat_id)
        cached = chat["summary"]
        prev_upto = cached.is_a?(Hash) && cached["upTo"].is_a?(Integer) ? cached["upTo"] : -1
        messages_snapshot = Array(chat["messages"])
        turns = messages_snapshot.each_with_index.select { |m, i| i > prev_upto && %w[user assistant].include?(m["role"]) }
        raise ParseError, "nothing new to compact yet" if turns.empty?

        profile, model = choice(chat)
        prev = prev_upto >= 0 ? cached["text"].to_s.strip : ""
        max_chars = SUMMARY_TOKENS * 20
        turns_text = turns.map { |m, _| transcript_line(m) }.join("\n\n")
        tail = turns_text[-max_chars..] || turns_text
        transcript = prev.empty? ? tail : "Previous summary:\n#{prev}\n\n#{tail}"
        prompt = [{ "role" => "system", "content" => Prompts.render("chat_summary") },
                  { "role" => "user", "content" => Untrusted.fence(transcript) }]
        text = +""
        @stream.call(profile: profile, model: model, messages: prompt, max_tokens: SUMMARY_TOKENS) do |piece|
          text << piece.text if piece.kind == "text"
        end
        cleaned = text.strip
        raise ModelUnavailableError, "the model returned an empty summary" if cleaned.empty?

        upto = turns.last[1]
        snapshot_count = messages_snapshot.size
        last_msg = messages_snapshot[upto]
        @chats.update(chat_id) do |c|
          cur = c["summary"]
          cur_upto = cur.is_a?(Hash) && cur["upTo"].is_a?(Integer) ? cur["upTo"] : -1
          if cur_upto != prev_upto || Array(c["messages"]).size < snapshot_count ||
             c["messages"][upto]&.slice("role", "at", "content") != last_msg&.slice("role", "at", "content")
            raise ParseError, "the chat changed while compacting; try again"
          end

          c["summary"] = { "upTo" => upto, "text" => cleaned }
          c["messages"] << { "role" => "note", "content" => "Compacted earlier messages into a summary to free context." }
        end
      end

      # @param chat [Hash]
      # @return [Boolean] whether the chosen model can call tools
      def uses_tools?(chat) = capabilities(chat)&.tool_calls == "native"

      # @param chat [Hash]
      # @return [Boolean] false too when the server cannot be asked
      def sees_images?(chat) = capabilities(chat)&.images == "native"

      # The design a message links to, read once and saved with it.
      # @param text [String] the user's message
      # @return [Hash] {"design" => fenced text}, {"designError" => why it could not be read}, or {} without a link
      def design(text)
        found = Figma::Designs.new(env: @env, token_env: @config.figma_token_env, http: @http).outline(text)
        found ? { "design" => found } : {}
      rescue ConfigError => e
        { "designError" => e.message }
      end

      # Register a reply to stream; it starts when the browser opens the stream.
      # @param chat_id [String]
      # @return [String] the stream id
      def prepare(chat_id)
        id = SecureRandom.hex(8)
        now = @clock.call
        @mutex.synchronize do
          @jobs.delete_if { |_, j| !j[:started] && (now - j[:created]) > JOB_TTL }
          @jobs[id] = { chat: chat_id, stop: false, started: false, created: now }
        end
        id
      end

      # @param id [String]
      # @return [Boolean] whether there was such a stream
      def stop(id)
        @mutex.synchronize do
          job = @jobs[id]
          job[:stop] = true if job
          !job.nil?
        end
      end

      # Generate the reply into the SSE stream, then save it to the chat.
      # @param id [String] from prepare
      # @param sse [SSE]
      # @return [void]
      def run(id, sse)
        job = @mutex.synchronize do
          j = @jobs[id]
          if j && !j[:started]
            j[:started] = true
            j
          end
        end
        return sse.event("error", { "error" => "no such stream" }) unless job

        chat = @chats.get(job[:chat])
        profile, model = choice(chat)
        active = profile.with(model: model)
        caps = @probe.call(active)
        text = +""
        thinking = +""
        timer = ThinkingTimer.new(@clock)
        last = chat["messages"].reverse.find { |m| m["role"] == "user" } || {}
        sse.event("notice", { "text" => last["designError"] }) if last["designError"]
        tools = reading(chat, last, caps)
        messages = fit(chat, active, tools ? last["reads"] : nil, caps: caps)
        calls = []
        reply = lambda do |off|
          calls.clear
          @stream.call(profile: profile, model: model, messages: messages, max_tokens: profile.max_output_tokens, calls: calls,
                       tools: tools&.definitions, tool_choice: tools && !tools.more? ? "none" : nil,
                       thinking_off: off, stop: -> { @mutex.synchronize { job[:stop] } || sse.closed? }) do |piece|
            (piece.kind == "text" ? text : thinking) << piece.text
            timer.piece(piece.kind)
            sse.event(piece.kind, { "text" => piece.text })
          end
        end
        off = nil
        retried = false
        finish = nil
        loop do
          said = text.size
          finish = reply.call(off)
          control = out_of_room?(finish, text[said..]) && calls.empty? && !retried ? caps.thinking_control : "none"
          if control != "none"
            # Like the model client: a reply that spent its whole allowance thinking is asked again once, thinking off.
            retried = true
            off = control
            sse.event("notice", { "text" => RETRY_NOTICE })
            finish = reply.call(off)
          end
          break if tools.nil? || calls.empty? || finish == "stopped" || !tools.more?

          look_up(tools, calls, text[said..], messages, sse)
          sse.event("text", { "text" => "\n\n" }) && text << "\n\n" if text.size > said && !text.end_with?("\n\n")
        end
        if out_of_room?(finish, text)
          return sse.event("error", { "error" => "The model used its whole output allowance (#{profile.max_output_tokens} tokens) " \
                                                 "on thinking and gave no answer#{retried ? ', even with thinking off' : ''}. Raise " \
                                                 "maxOutputTokens for this profile, or ask a narrower question." })
        end
        if finish == "stopped" && text.strip.empty? && thinking.empty?
          return sse.event("done", { "finish" => finish })
        end

        thought = thinking.empty? ? nil : timer.ms
        @chats.append(chat["id"], { "role" => "assistant", "content" => text, "thinking" => thinking.empty? ? nil : thinking,
                                    "thinkingMs" => thought, "model" => "#{profile.name} · #{model}", "finish" => finish,
                                    "retried" => retried || nil, "read" => tools && tools.steps.map(&:to_json_hash) }.compact)
        sse.event("done", { "finish" => finish, "thinkingMs" => thought }.compact)
      rescue ModelUnavailableError, ConfigError => e
        sse.event("error", { "error" => e.message })
      ensure
        @mutex.synchronize { @jobs.delete(id) }
      end

      # How long a reply thought: from its first thinking piece to its first answer piece (or its last thinking piece
      # when no answer came). Shown as "Thought for 12s" above the reply.
      class ThinkingTimer
        # @param clock [#call] monotonic seconds
        def initialize(clock)
          @clock = clock
          @from = nil
          @to = nil
          @answered = false
        end

        # @param kind [String] "thinking" or "text"
        # @return [void]
        def piece(kind)
          return if @answered

          now = @clock.call
          if kind == "thinking"
            @from ||= now
            @to = now
          elsif @from
            @to = now
            @answered = true
          end
        end

        # @return [Integer, nil] milliseconds, nil when the reply did not think
        def ms = @from && ((@to - @from) * 1000).round
      end

      private

      def fetch_models(profile)
        res = @http.get("#{profile.base_url}/models", headers: Model::Probe.headers(profile, @env), timeout: LIST_TIMEOUT)
        ids = res.ok? && res.json.is_a?(Hash) ? Array(res.json["data"]).filter_map { |m| m["id"] if m.is_a?(Hash) } : []
        ids = [profile.model] if ids.empty?
        ids.map { |id| { "profile" => profile.name, "model" => id, "label" => "#{profile.name} · #{id}" } }
      rescue ModelUnavailableError => e
        [{ "profile" => profile.name, "model" => profile.model, "label" => "#{profile.name} · #{profile.model}", "error" => e.message }]
      end

      # @return [Model::Probe::Result, nil] nil when the server cannot be asked
      def capabilities(chat)
        profile, model = choice(chat)
        @probe.call(profile.with(model: model))
      rescue ModelUnavailableError
        nil
      end

      # @return [ChatTools, nil] when the user picked a project for this message and the model can call tools
      # @raise [ConfigError] when the project is gone or cannot be read
      def reading(_chat, message, caps)
        return nil unless @tools && message["reads"] && caps.tool_calls == "native"

        @tools.call(message["reads"], (caps.context_tokens * TOOL_SHARE * CHARS_PER_TOKEN).to_i)
      rescue GitError => e
        raise ConfigError, "#{message['reads']} could not be read: #{e.message}"
      end

      # Run the calls a reply made, and add them and their results to the conversation.
      # @return [void]
      def look_up(tools, calls, said, messages, sse)
        ids = calls.each_with_index.map { |c, i| c["id"].empty? ? "call_#{messages.size}_#{i}" : c["id"] }
        messages << { "role" => "assistant", "content" => said.to_s, "tool_calls" => calls.each_with_index.map { |c, i|
          { "id" => ids[i], "type" => "function", "function" => { "name" => c["name"], "arguments" => c["arguments"].empty? ? "{}" : c["arguments"] } }
        } }
        calls.each_with_index do |c, i|
          result = tools.call(c["name"], c["arguments"])
          sse.event("read", tools.steps.last.to_json_hash)
          messages << { "role" => "tool", "tool_call_id" => ids[i], "content" => result }
        end
      end

      # @return [Boolean] the reply ended at the output limit with no answer text
      def out_of_room?(finish, text)
        finish == "length" && text.strip.empty?
      end

      # @return [Array(Model::Profile, String)]
      def choice(chat)
        want = chat["model"].is_a?(Hash) ? chat["model"] : {}
        profile = @config.profiles[want["profile"]] || @config.profile_for(:implementer)
        [profile, want["model"].is_a?(String) && !want["model"].empty? ? want["model"] : profile.model]
      end

      # The newest messages that fit, after a summary of the older ones.
      # @return [Array<Hash>]
      def fit(chat, profile, reads = nil, caps: nil)
        caps ||= @probe.call(profile)
        system = Prompts.render("chat_system")
        system = "#{system}\n\n#{Prompts.render('chat_tools', project: reads, calls: ChatTools::MAX_CALLS)}" if reads
        context = caps.context_tokens
        budget = context - profile.max_output_tokens - Model::Tokens.estimate(system) - SUMMARY_TOKENS
        budget -= (context * TOOL_SHARE).to_i if reads
        cached = chat["summary"]
        compacted_upto = cached.is_a?(Hash) && cached["upTo"].is_a?(Integer) ? cached["upTo"] : -1
        turns = chat["messages"].each_with_index.select { |m, i| i > compacted_upto && %w[user assistant].include?(m["role"]) }
        kept = []
        used = 0
        turns.reverse_each do |m, i|
          file_text = Array(m["files"]).map { |f| f["content"].to_s }.join("\n")
          cost = Model::Tokens.estimate("#{m['content']}#{m['design']}#{file_text}") + Model::Tokens::MESSAGE_OVERHEAD + (Array(m["images"]).size * IMAGE_TOKENS)
          break if used + cost > budget && !kept.empty?

          kept.unshift([m, i])
          used += cost
        end
        older = turns.take(turns.size - kept.size)
        out = [{ "role" => "system", "content" => system }]
        if !older.empty?
          sum_text = summary(chat, older, profile)
          out << { "role" => "system", "content" => "Summary of the earlier conversation:\n#{sum_text}" } unless sum_text.empty?
        elsif compacted_upto >= 0 && !cached["text"].to_s.empty?
          out << { "role" => "system", "content" => "Summary of the earlier conversation:\n#{cached['text']}" }
        end
        sees = kept.any? { |m, _| m["images"] } && caps.images == "native"
        out + kept.map { |m, _| { "role" => m["role"], "content" => content(m, sees) } }
      end

      # @param message [Hash]
      # @return [String] compact line for summarization transcripts, preserving attachment/design/image markers
      def transcript_line(message)
        markers = []
        files = Array(message["files"]).filter_map { |f| f["name"] if f.is_a?(Hash) && !f["name"].to_s.empty? }
        markers << "files: #{files.join(', ')}" unless files.empty?
        markers << "figma design attached" if message["design"]
        markers << "design error: #{message['designError']}" if message["designError"]
        imgs = Array(message["images"]).size
        markers << "#{imgs} image#{imgs == 1 ? '' : 's'}" if imgs.positive?
        body = message["content"].to_s.strip
        body = [body, "[#{markers.join('; ')}]"].reject(&:empty?).join(" ") unless markers.empty?
        "#{message['role']}: #{body}"
      end

      # @param message [Hash]
      # @param sees [Boolean] whether the model sees pictures (a chat may have switched to one that does not)
      # @return [String, Array<Hash>] text, or text and pictures
      def content(message, sees)
        file_parts = Array(message["files"]).filter_map { |f| f["content"] if f.is_a?(Hash) && f["content"] }
        text = [message["content"].to_s, *file_parts, message["design"], message["designError"] && "[The design the user linked to could not be read: #{message['designError']}]"].compact.join("\n\n")
        images = Array(message["images"])
        return text if images.empty?
        return "#{text}\n\n#{UNSEEN}".strip unless sees

        parts = images.map { |url| { "type" => "image_url", "image_url" => { "url" => url } } }
        text.strip.empty? ? parts : [{ "type" => "text", "text" => text }, *parts]
      end

      # @return [String] cached in the chat until more messages fall out of the window
      def summary(chat, older, profile)
        upto = older.last[1]
        cached = chat["summary"]
        return cached["text"] if cached.is_a?(Hash) && cached["upTo"] == upto

        prev_upto = cached.is_a?(Hash) && cached["upTo"].is_a?(Integer) ? cached["upTo"] : -1
        prev = prev_upto >= 0 ? cached["text"].to_s.strip : ""
        max_chars = SUMMARY_TOKENS * 20
        turns_text = older.map { |m, _| transcript_line(m) }.join("\n\n")
        tail = turns_text[-max_chars..] || turns_text
        transcript = prev.empty? ? tail : "Previous summary:\n#{prev}\n\n#{tail}"
        prompt = [{ "role" => "system", "content" => Prompts.render("chat_summary") },
                  { "role" => "user", "content" => Untrusted.fence(transcript) }]
        text = +""
        @stream.call(profile: profile, model: choice(chat)[1], messages: prompt, max_tokens: SUMMARY_TOKENS) do |piece|
          text << piece.text if piece.kind == "text"
        end
        cleaned = text.strip
        return prev if cleaned.empty?

        messages_snapshot = Array(chat["messages"])
        snapshot_count = messages_snapshot.size
        last_msg = messages_snapshot[upto]
        @chats.update(chat["id"]) do |c|
          cur = c["summary"]
          cur_upto = cur.is_a?(Hash) && cur["upTo"].is_a?(Integer) ? cur["upTo"] : -1
          next if cur_upto != prev_upto || Array(c["messages"]).size < snapshot_count ||
                  c["messages"][upto]&.slice("role", "at", "content") != last_msg&.slice("role", "at", "content")

          c["summary"] = { "upTo" => upto, "text" => cleaned }
        end
        cleaned
      end
    end
  end
end
