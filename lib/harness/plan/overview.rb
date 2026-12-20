# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "set"
require_relative "../model/tokens"
require_relative "../repo/map"
require_relative "../repo/paths"
require_relative "../untrusted"

module Harness
  module Plan
    # The planner's view of the repository (DESIGN.md 5.3), from the context map: the file tree, the full text
    # of files whose path matches a word of the request, then signatures and summaries of their neighbours in
    # the import graph, packed to the budget.
    module Overview
      MAX_FILES = 400
      MAX_SUMMARIES = 8
      MAX_PACKAGES = 80
      ALLOW_SHORT = %w[api nav app faq seo rss env cli url tab].to_set.freeze
      STOPWORDS = %w[the and for with that this from into have make add show use when what which while
                     will should would could need want change update create remove delete file files
                     code page pages feature build like also only each all not are but can our your
                     them they their been more some than then just after before about here there
                     where does done both very onto over under again please existing task].to_set.freeze

      # @param root [String] worktree root
      # @param request [String] the feature request
      # @param budget [Integer] tokens for the whole overview
      # @param protected [Array<String>]
      # @param map [Repo::Map, nil] built here when not given
      # @param summarize [#call, nil] (path, content) -> one sentence; nil uses cached summaries only
      # @param nonce [String, nil] optional stable fence nonce
      # @return [Array<String>] prompt sections, each fenced
      def self.sections(root:, request:, budget:, protected:, map: nil, summarize: nil, nonce: nil)
        map ||= Repo::Map.new(root: root, protected: protected)
        paths = map.paths
        out = []
        used = 0
        add = lambda do |text|
          cost = Model::Tokens.estimate(text)
          next false if used + cost > budget

          out << text
          used += cost
          true
        end
        tree_section = fit_tree(paths, map, budget, nonce)
        add.call(tree_section) if tree_section
        if (pkg_info = installed_packages(root))
          source, packages = pkg_info
          pkg_section = fit_packages(source, packages, [budget - used, 0].max, nonce)
          # A field planner asked a blocking question based on a false claim ("no vitest dependency") while vitest
          # was there; it now sees what is installed.
          add.call(pkg_section) if pkg_section
        end
        named = rank_paths(paths, request)
        named.each { |rel| (text = file_section(root, rel, protected, nonce)) && add.call(text) }
        near = named.flat_map { |rel| map.related(rel, depth: 2) }.uniq - named
        near.each { |rel| add.call("Signature of #{rel}:\n#{fence(map.signature(rel), nonce)}") }
        lines = []
        near.first(MAX_SUMMARIES).each do |rel|
          pending = Model::Tokens.estimate("Summaries of related files:\n#{fence(lines.join("\n"), nonce)}")
          break if summarize && (budget - used - pending) < 30

          text = summarize ? map.summary(rel) { |p, c| summarize.call(p, c) } : map.summary(rel)
          lines << "#{rel}: #{text}" if text
        end
        add.call("Summaries of related files:\n#{fence(lines.join("\n"), nonce)}") unless lines.empty?
        out
      end

      # @return [String]
      def self.fence(text, nonce)
        nonce ? Untrusted.fence(text, nonce: nonce) : Untrusted.fence(text)
      end

      # @return [String, nil]
      def self.fit_tree(paths, map, budget, nonce)
        entries = paths.first(MAX_FILES).map { |rel| "#{rel} (#{map[rel].bytes} bytes)#{route(map[rel])}" }
        hidden = paths.size - entries.size
        while entries.any?
          lines = hidden.positive? ? entries + ["... and #{hidden} more files"] : entries
          section = "Files in the repository:\n#{fence(lines.join("\n"), nonce)}"
          return section if Model::Tokens.estimate(section) <= budget

          entries.pop
          hidden += 1
        end
        section = "Files in the repository:\n#{fence("... and #{paths.size} more files", nonce)}"
        Model::Tokens.estimate(section) <= budget ? section : nil
      end

      # @return [String, nil]
      def self.fit_packages(source, lines, room, nonce)
        shown = lines.first(MAX_PACKAGES)
        while shown.any?
          section = "Installed packages (from #{source}; plan only with these, never an install):\n#{fence(shown.join("\n"), nonce)}"
          return section if Model::Tokens.estimate(section) <= room

          shown = shown[0...-1]
        end
        nil
      end

      # @return [Array<String>] matching paths ordered by relevance score
      def self.rank_paths(paths, request)
        lower_req = request.downcase
        words = lower_req.scan(/[a-z][a-z0-9]{2,}/).uniq.select do |w|
          ALLOW_SHORT.include?(w) || (w.length >= 4 && !STOPWORDS.include?(w))
        end
        return [] if words.empty?

        scored = paths.filter_map do |rel|
          lower = rel.downcase
          parts = lower.split("/")
          base = File.basename(lower, ".*")
          score = 0
          score += 100 if lower_req.include?(lower)
          words.each do |w|
            if base == w
              score += 20
            elsif parts.include?(w)
              score += 10
            elsif w.length >= 4 && lower.include?(w)
              score += 3
            end
          end
          [score, rel] if score.positive?
        end
        scored.sort_by { |s, rel| [-s, rel] }.map(&:last)
      end

      # @param root [String]
      # @return [Array(String, Array<String>), nil] [source label, lines] or nil without a recognized manifest
      def self.installed_packages(root)
        sources = []
        lines = []
        pkg_lines = package_json_deps(root)
        if pkg_lines && !pkg_lines.empty?
          sources << "package.json"
          lines.concat(pkg_lines)
        end
        [
          ["Gemfile", gemfile_deps(root)],
          ["pyproject.toml", pyproject_deps(root)],
          ["requirements.txt", requirements_deps(root)],
          ["Cargo.toml", cargo_deps(root)]
        ].each do |name, found|
          next if found.nil? || found.empty?

          sources << name
          lines.concat(found)
        end
        lines.empty? ? nil : [sources.join(", "), lines.first(MAX_PACKAGES)]
      end

      # @return [Array<String>, nil]
      def self.package_json_deps(root)
        path = File.join(root, "package.json")
        return nil unless File.file?(path)

        pkg = JSON.parse(File.read(path, encoding: "UTF-8"))
        return nil unless pkg.is_a?(Hash)

        labels = { "dependencies" => "", "devDependencies" => " (dev)",
                   "peerDependencies" => " (peer)", "optionalDependencies" => " (optional)" }
        labels.flat_map do |key, tag|
          deps = pkg[key].is_a?(Hash) ? pkg[key] : {}
          deps.map { |name, version| "#{name} #{version}#{tag}" }
        end
      rescue JSON::ParserError, SystemCallError
        nil
      end

      # @return [Array<String>, nil]
      def self.gemfile_deps(root)
        path = File.join(root, "Gemfile")
        return nil unless File.file?(path)

        File.read(path, encoding: "UTF-8").scrub.scan(/^\s*gem\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/)
            .map { |name, ver| ver ? "#{name} #{ver}" : name }
      rescue SystemCallError
        nil
      end

      # @return [Array<String>, nil]
      def self.pyproject_deps(root)
        path = File.join(root, "pyproject.toml")
        return nil unless File.file?(path)

        text = File.read(path, encoding: "UTF-8").scrub
        block = text[/^dependencies\s*=\s*\[(.*?)\]/m, 1].to_s
        block.scan(/["']([^"']+)["']/).flatten.map(&:strip).reject(&:empty?)
      rescue SystemCallError
        nil
      end

      # @return [Array<String>, nil]
      def self.requirements_deps(root)
        path = File.join(root, "requirements.txt")
        return nil unless File.file?(path)

        File.read(path, encoding: "UTF-8").scrub.lines.filter_map do |line|
          s = line.sub(/#.*/, "").strip
          s unless s.empty? || s.start_with?("-")
        end
      rescue SystemCallError
        nil
      end

      # @return [Array<String>, nil]
      def self.cargo_deps(root)
        path = File.join(root, "Cargo.toml")
        return nil unless File.file?(path)

        text = File.read(path, encoding: "UTF-8").scrub
        section = text[/^\[(?:dev-)?dependencies\]\s*\n(.*?)(?=^\[|\z)/m, 1].to_s
        section.scan(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/)
               .map { |name, v1, v2| "#{name} #{v1 || v2}" }
      rescue SystemCallError
        nil
      end

      def self.route(entry)
        entry.route ? ", route #{entry.route}" : ""
      end

      # @return [String, nil]
      def self.file_section(root, rel, protected, nonce = nil)
        full = Repo::Paths.resolve_in_worktree(root, rel, protected: protected)
        "File #{rel}:\n#{fence(File.read(full, mode: 'rb').force_encoding(Encoding::UTF_8).scrub, nonce)}"
      rescue PathError
        nil
      end
      private_class_method :file_section, :route, :installed_packages, :fence, :fit_tree, :fit_packages, :rank_paths,
                           :package_json_deps, :gemfile_deps, :pyproject_deps, :requirements_deps, :cargo_deps
    end
  end
end
