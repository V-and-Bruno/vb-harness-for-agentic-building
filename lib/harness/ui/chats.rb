# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "securerandom"
require "time"
require_relative "../errors"
require_relative "../state/records"

module Harness
  module UI
    # Chats saved as chats/<id>.json (git-ignored, DESIGN.md 11.3). A message has a role: "user", "assistant",
    # "note" (such as a model switch) or "build" (a Build-mode run, with its runId).
    class Chats
      ID = /\Ac\d{8}-\d{6}-\h{6}\z/
      TITLE_MAX = 60
      MAX_TEXT = 200_000

      # @param dir [String] the chats folder
      # @param clock [#call]
      def initialize(dir, clock: -> { Time.now })
        @dir = dir
        @clock = clock
        @mutex = Mutex.new
        @index_mutex = Mutex.new
        @index = {}
      end

      # @return [Array<Hash>] id, title and updated, newest first; a chat that started a build also has "run", the id
      #   of its latest build
      def list
        return [] unless File.directory?(@dir)

        files = Dir.glob(File.join(@dir, "*.json"))
        seen = {}
        summaries = files.filter_map do |f|
          seen[f] = true
          summary_for_file(f)
        end
        @index_mutex.synchronize { @index.keep_if { |k, _| seen.key?(k) } }
        summaries.sort_by { |c| c["updated"].to_s }.reverse
      end

      # Lightweight sidebar summary for one chat (cached by mtime and size).
      # @param id [String]
      # @return [Hash, nil]
      def summary_of(id)
        return nil unless id.is_a?(String) && id.match?(ID)

        summary_for_file(path(id))
      end

      # @param model [Hash, nil] {"profile", "model"}
      # @return [Hash] the new chat
      def create(model: nil)
        now = @clock.call
        chat = { "id" => "c#{now.strftime('%Y%m%d-%H%M%S')}-#{SecureRandom.hex(3)}", "title" => "New chat", "model" => model,
                 "messages" => [], "summary" => nil, "created" => now.utc.iso8601, "updated" => now.utc.iso8601 }
        save(chat)
      end

      # @param id [String]
      # @return [Hash]
      # @raise [ConfigError] for an unknown or malformed id
      def get(id)
        raise ConfigError, "no chat #{id.to_s[0, 40]}" unless id.is_a?(String) && id.match?(ID)

        read_file(path(id)) || raise(ConfigError, "no chat #{id}")
      end

      # Change a chat under the lock and save it.
      # @param id [String]
      # @yieldparam chat [Hash]
      # @return [Hash] the saved chat
      def update(id)
        @mutex.synchronize do
          chat = get(id)
          yield chat
          chat["updated"] = @clock.call.utc.iso8601
          save(chat)
        end
      end

      # @param id [String]
      # @param message [Hash]
      # @return [Integer] the message's index
      def append(id, message)
        index = nil
        update(id) do |chat|
          msg = message.merge("at" => @clock.call.utc.iso8601)
          msg["content"] = msg["content"].to_s[0, MAX_TEXT] if msg.key?("content")
          chat["messages"] << msg
          index = chat["messages"].size - 1
          if chat["title"] == "New chat" && msg["role"] == "user"
            first = msg["content"].to_s.gsub(/\s+/, " ").strip
            first = msg["files"].first["name"].to_s if first.empty? && msg["files"].is_a?(Array) && !msg["files"].empty?
            first = "Picture" if first.empty? && msg["images"]
            chat["title"] = first.size > TITLE_MAX ? "#{first[0, TITLE_MAX]}…" : first
          end
        end
        index
      end

      # @param id [String]
      # @param title [String]
      # @return [Hash]
      # @raise [ParseError]
      def rename(id, title)
        t = title.to_s.gsub(/\s+/, " ").strip
        raise ParseError, "a title of 1-#{TITLE_MAX * 2} characters" unless t.size.between?(1, TITLE_MAX * 2)

        update(id) { |c| c["title"] = t }
      end

      # @param id [String]
      # @return [Hash] the cleared chat (messages and summary emptied; id, title and model kept)
      def clear(id)
        update(id) do |c|
          c["messages"] = []
          c["summary"] = nil
        end
      end

      # @param id [String]
      # @return [void]
      def delete(id)
        get(id)
        file = path(id)
        @mutex.synchronize { File.delete(file) }
        @index_mutex.synchronize { @index.delete(file) }
      end

      private

      def path(id) = File.join(@dir, "#{id}.json")

      def summary_for_file(file)
        st = File.stat(file)
        sig = [st.mtime, st.size]
        cached = @index_mutex.synchronize { @index[file] }
        return cached[:summary].dup if cached && cached[:sig] == sig

        data = read_file(file)
        return nil unless data

        sum = summary(data)
        @index_mutex.synchronize { @index[file] = { sig: sig, summary: sum } }
        sum.dup
      rescue Errno::ENOENT
        @index_mutex.synchronize { @index.delete(file) }
        nil
      end

      # @return [Hash] what the sidebar needs of a chat
      def summary(chat)
        out = chat.slice("id", "title", "updated")
        build = Array(chat["messages"]).reverse.find { |m| m.is_a?(Hash) && m["role"] == "build" }
        out["run"] = build["runId"] if build && build["runId"].is_a?(String)
        out
      end

      def save(chat)
        file = path(chat["id"])
        State.write_json(file, chat)
        st = File.stat(file)
        @index_mutex.synchronize { @index[file] = { sig: [st.mtime, st.size], summary: summary(chat) } }
        chat
      rescue Errno::ENOENT
        chat
      end

      def read_file(file)
        data = JSON.parse(File.read(file, encoding: "UTF-8"))
        data.is_a?(Hash) && data["id"].to_s.match?(ID) ? data : nil
      rescue Errno::ENOENT, JSON::ParserError
        nil
      end
    end
  end
end
