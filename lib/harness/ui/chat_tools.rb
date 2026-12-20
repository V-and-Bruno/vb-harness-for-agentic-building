# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "set"
require_relative "../agent/toolbox"
require_relative "../errors"
require_relative "../repo/filters"
require_relative "../repo/git"
require_relative "../repo/paths"
require_relative "../untrusted"

module Harness
  module UI
    # What Chat may read of the one project the user picked: the agent's reading tools, over the files git tracks and
    # nothing else. A run works in a copy that holds only committed files; Chat reads the user's own folder, where
    # untracked files may be private, so those and files that look like secrets are not there for it at all. Nothing
    # is written or run, and every result is fenced (I9).
    class ChatTools
      NAMES = %w[read_file list_dir search find_symbol].freeze
      # Never shown, even when tracked by mistake.
      SECRETS = %w[.env* **/.env* **/*.pem **/*.key **/*.p12 **/*.pfx **/id_rsa* **/id_ed25519* **/.npmrc **/.netrc **/.pypirc **/credentials*
                   **/*.keystore **/*.tfstate*].freeze
      MAX_CALLS = 12

      # One call, for the page and the saved chat. target: the path, text or name it was about.
      Step = Data.define(:tool, :target, :ok) do
        # @return [Hash]
        def to_json_hash = to_h.transform_keys(&:to_s)
      end

      # @return [Array<Step>]
      attr_reader :steps

      # @param root [String] the project's top folder
      # @param stack [Gates::Stack, nil]
      # @param settings [Agent::Settings]
      # @param git [Repo::Git]
      # @param room [Integer] characters of results that fit the conversation
      # @raise [GitError] when git cannot list the project's files
      def initialize(root:, stack:, settings:, git:, room:)
        @root = File.realpath(root)
        @tracked = git.run(%w[ls-files -z --cached], chdir: root).split("\0").map { |f| f.dup.force_encoding(Encoding::UTF_8).scrub }.sort
        @tracked_set = Set.new(@tracked)
        @protected = (stack&.protected_paths || []).reject { |p| lockfile?(p) } + SECRETS
        @toolbox = Agent::Toolbox.new(root: root, protected: @protected, stack: stack, settings: settings, visible: @tracked)
        @room = room
        @steps = []
      end

      # @return [Array<Hash>] OpenAI tool definitions
      def definitions = @toolbox.definitions.select { |d| NAMES.include?(d.dig("function", "name")) }

      # @return [Boolean] whether another call may be made
      def more? = @steps.size < MAX_CALLS && @room.positive?

      # Run one call the model asked for. A bad call gets an error text, never an exception.
      # @param name [String]
      # @param arguments [String, Hash] as the model sent them
      # @return [String] the fenced result
      def call(name, arguments)
        args = arguments.is_a?(Hash) ? arguments : JSON.parse(arguments.to_s.empty? ? "{}" : arguments)
        raise JSON::ParserError, "not an object" unless args.is_a?(Hash)
        return refuse(name, "error: there is no tool #{name.to_s[0, 40].inspect} here; Chat only reads") unless NAMES.include?(name)
        return refuse(name, "error: no more reading in this reply; answer with what you have") unless more?

        out, ok = case name
                  when "search" then run_tracked_tool { search_tracked(args["text"], args["path"]) }
                  when "find_symbol" then run_tracked_tool { find_symbol_tracked(args["name"]) }
                  else
                    res = @toolbox.call(name, args)
                    [res, @toolbox.calls.last.ok]
                  end
        @steps << Step.new(tool: name, target: (args["path"] || args["text"] || args["name"]).to_s[0, 120], ok: ok)
        out = Untrusted.fence("error: this result does not fit; ask for fewer lines, or a narrower search") if out.size > @room
        @room -= out.size
        out
      rescue JSON::ParserError
        refuse(name, "error: the arguments must be one JSON object")
      end

      private

      def run_tracked_tool
        text = yield
        [Untrusted.fence(text), !text.start_with?("error:")]
      rescue PathError => e
        [Untrusted.fence("error: #{e.message}"), false]
      end

      # Search only git-tracked files (avoids Dir.glob("**/*") over node_modules).
      def search_tracked(text, path)
        needle = text.to_s
        return "error: give the text to search for (at least 2 characters)" if needle.strip.length < 2

        base = path.to_s.strip.empty? ? "" : Repo::Paths.normalize(path.to_s)
        hits = []
        tracked_files(base).each do |rel|
          File.binread(File.join(@root, rel)).force_encoding(Encoding::UTF_8).scrub.each_line.with_index(1) do |line, n|
            next unless line.include?(needle)

            hits << "#{rel}:#{n}: #{line.chomp[0, 200]}"
            break if hits.size >= Agent::Toolbox::SEARCH_HITS
          end
          break if hits.size >= Agent::Toolbox::SEARCH_HITS
        end
        return "no match for #{needle[0, 80].inspect}#{base.empty? ? '' : " in #{base}"}" if hits.empty?

        "#{hits.size}#{hits.size >= Agent::Toolbox::SEARCH_HITS ? '+' : ''} matches:\n#{hits.join("\n")}"
      end

      def find_symbol_tracked(name)
        name = name.to_s.strip
        return "error: give a symbol name" unless name.match?(/\A[A-Za-z_$][\w$]{0,80}\z/)

        pattern = /\b(?:def|class|module|function|const|let|var|type|interface|enum|struct|fn|func)\s+#{Regexp.escape(name)}\b/
        out = []
        tracked_files("").each do |rel|
          File.binread(File.join(@root, rel)).force_encoding(Encoding::UTF_8).scrub.each_line.with_index(1) do |line, n|
            out << "#{rel}:#{n}: #{line.strip[0, 200]}" if line.match?(pattern)
          end
          break if out.size >= 10
        end
        out.empty? ? "#{name}: no definition found" : out.first(10).join("\n")
      end

      def tracked_files(base)
        start = base.empty? ? @root : Repo::Paths.resolve_in_worktree(@root, base, protected: @protected)
        return [base].select { |rel| visible_file?(rel, start) } if File.file?(start)

        prefix = base.empty? ? "" : "#{base}/"
        @tracked.select do |rel|
          next false unless prefix.empty? || rel.start_with?(prefix)
          next false if rel.split("/").include?(".git") || generated?(rel) || Repo::Paths.protected?(rel, @protected)

          full = File.join(@root, rel)
          File.file?(full) && File.size(full) <= Agent::Toolbox::SEARCH_FILE_BYTES && visible_file?(rel, full)
        end
      end

      def visible_file?(rel, full)
        return false unless @tracked_set.include?(rel)
        return true unless File.symlink?(full) || File.realpath(full) != File.join(@root, rel)

        real = File.realpath(full)
        return false unless real.start_with?("#{@root}/")

        target = real.delete_prefix("#{@root}/")
        @tracked_set.include?(target) && !Repo::Paths.protected?(target, @protected)
      rescue SystemCallError
        false
      end

      def generated?(rel)
        Repo::Filters::GENERATED_DIRS.any? { |d| "#{rel}/".start_with?(d) || rel.include?("/#{d}") }
      end

      # A lockfile is protected from writing; reading it is harmless.
      def lockfile?(pattern) = pattern.match?(/lock/i)

      def refuse(name, text)
        @steps << Step.new(tool: name.to_s[0, 40], target: "", ok: false)
        Untrusted.fence(text)
      end
    end
  end
end
