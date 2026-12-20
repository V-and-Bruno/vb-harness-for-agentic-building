# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "find"
require "json"
require "fileutils"
require "set"
require_relative "../sha256"
require_relative "../state/records"
require_relative "filters"
require_relative "paths"
require_relative "source_parse"

module Harness
  module Repo
    # One file of the context map (DESIGN.md 5.2). imports holds resolved repository paths; route is set for
    # pages under src/pages; collections maps a content collection name to the file defining its schema.
    FileEntry = Data.define(:path, :bytes, :lang, :hash, :imports, :exports, :declarations, :props, :static_paths,
                            :collections, :route)

    # The context map: every source file's imports, exports and surface, the import graph and its reverse.
    # Incremental: parse results are cached in <cache_dir>/map/ by content hash, so a rescan reads files but
    # parses only the changed ones. Protected and filtered files are never in the map.
    class Map
      RESOLVE_EXTS = %w[.ts .tsx .js .jsx .mjs .cjs .mts .cts .astro .md .mdx .json .css .scss .svelte .vue .rb .py .html].freeze
      ALIASES = { "~/" => "src/", "@/" => "src/" }.freeze
      MAX_BYTES = 1_000_000
      PAGES_DIRS = %w[src/pages/ pages/].freeze
      NEXT_APP_PAGE = %r{\A(?:src/)?app/(?:(.+)/)?page\.(?:tsx?|jsx?|mdx)\z}
      SVELTE_PAGE = %r{\Asrc/routes/(?:(.+)/)?\+page\.svelte\z}
      ROUTE_EXTS = %w[.astro .md .mdx .ts .tsx .js .jsx .html].freeze
      PARSER_VERSION = Sha256.hex(File.binread(File.expand_path("source_parse.rb", __dir__)))[0, 12]

      attr_reader :entries, :skipped

      # @param root [String] worktree root
      # @param cache_dir [String, nil] directory holding map/<sha256>.json; nil disables the cache
      # @param protected [Array<String>] protectedPaths patterns
      def initialize(root:, cache_dir: nil, protected: [])
        @root = File.realpath(root)
        @cache_dir = cache_dir && File.join(cache_dir, "map")
        @protected = protected
        @stat_cache = {}
        @failed_summaries = Set.new
        @aliases = load_aliases
        scan
      end

      # Read the tree again, skipping unchanged files via [mtime, size] and reparsing only files whose content changed.
      # @return [self]
      def scan
        @entries = {}
        @skipped = {}
        raw = {}
        @aliases = load_aliases
        next_stat = {}
        each_file do |rel, stat|
          stamp = [stat.mtime.to_r, stat.size]
          cached = @stat_cache[rel]
          if cached && cached[0] == stamp
            next_stat[rel] = cached
            if cached[1]
              @skipped[rel] = cached[1]
            else
              raw[rel] = cached[2]
            end
            next
          end

          content = File.binread(File.join(@root, rel)).force_encoding(Encoding::UTF_8).scrub
          reason = Filters.content_skip_reason(rel, content)
          if reason
            @skipped[rel] = reason
            next_stat[rel] = [stamp, reason, nil]
            next
          end

          hash = Sha256.hex(content)
          facts = cached_facts(rel, content, hash)
          entry = [content.bytesize, hash, facts]
          raw[rel] = entry
          next_stat[rel] = [stamp, nil, entry]
        end
        @stat_cache = next_stat
        raw.each do |rel, (bytes, hash, facts)|
          imports = facts["imports"].filter_map { |spec| resolve(rel, spec, raw) }.uniq
          @entries[rel] = FileEntry.new(path: rel, bytes: bytes, lang: SourceParse.lang(rel), hash: hash, imports: imports,
                                        exports: facts["exports"], declarations: facts["declarations"],
                                        props: facts["props"], static_paths: facts["staticPaths"] == true,
                                        collections: facts["collections"] || [], route: route(rel))
        end
        build_reverse
        self
      end

      # @param path [String]
      # @return [FileEntry, nil]
      def [](path)
        @entries[path]
      end

      # @return [Array<String>] repository paths in the map, sorted
      def paths
        @entries.keys.sort
      end

      # @param path [String]
      # @return [Array<String>] files that import path
      def importers(path)
        @reverse.fetch(path, [])
      end

      # Files within depth steps of path in the import graph, either direction, nearest first.
      # @param path [String]
      # @param depth [Integer]
      # @return [Array<String>] without path itself; ties sorted by name
      def related(path, depth: 1)
        seen = { path => 0 }
        frontier = [path]
        depth.times do |d|
          frontier = frontier.flat_map { |p| neighbours(p) }.uniq.reject { |p| seen.key?(p) }.sort
          frontier.each { |p| seen[p] = d + 1 }
        end
        seen.except(path).sort_by { |p, d| [d, p] }.map(&:first)
      end

      # The surface of a file: what it exports and how, for prompts that need to use it without its body.
      # @param path [String]
      # @return [String, nil] nil for a file not in the map
      def signature(path)
        e = @entries[path]
        return nil unless e

        lines = ["#{e.path} (#{e.lang}, #{e.bytes} bytes)"]
        lines << "route: #{e.route}" if e.route
        lines << "getStaticPaths: yes" if e.static_paths
        lines << "imports: #{e.imports.join(', ')}" unless e.imports.empty?
        lines << "exports: #{e.exports.join(', ')}" unless e.exports.empty?
        lines << "content collections: #{e.collections.join(', ')}" unless e.collections.empty?
        lines << e.props if e.props
        lines.concat(e.declarations)
        lines.join("\n")
      end

      # @param name [String] an exported symbol
      # @return [Array<String>] files that export it, sorted
      def find_symbol(name)
        @entries.values.select { |e| e.exports.include?(name) }.map(&:path).sort
      end

      # @return [Hash{String=>String}] content collection name => file that defines it
      def collections
        @entries.values.flat_map { |e| e.collections.map { |c| [c, e.path] } }.sort.to_h
      end

      # A one-sentence summary of a file, made on first use and cached by content hash (DESIGN.md 5.2: lazily,
      # only for files the planner or the gatherer touches).
      # @param path [String]
      # @yieldparam path [String]
      # @yieldparam content [String]
      # @yieldreturn [String, nil] the summary, nil when none could be made
      # @return [String, nil] nil for a file not in the map, or when the block gave none
      def summary(path)
        e = @entries[path]
        return nil unless e

        file = @cache_dir && File.join(@cache_dir, "summary-#{e.hash}.txt")
        return File.read(file, encoding: "UTF-8") if file && File.file?(file)
        return nil if !block_given? || @failed_summaries.include?(e.hash)

        text = yield(path, File.binread(File.join(@root, path)).force_encoding(Encoding::UTF_8).scrub)
        text = text.to_s.strip.lines.map(&:strip).find { |l| !l.empty? && !l.end_with?(":") }.to_s[0, 300]
        if text.empty?
          @failed_summaries.add(e.hash)
          return nil
        end

        if file
          FileUtils.mkdir_p(@cache_dir)
          File.write(file, text, encoding: "UTF-8")
        end
        text
      end

      private

      def each_file
        Find.find(@root) do |full|
          rel = full.delete_prefix("#{@root}/")
          if File.directory?(full)
            Find.prune if full != @root && Filters.skip_reason("#{rel}/")
            next
          end
          next if !File.file?(full) || Paths.protected?(rel, @protected)

          stat = File.stat(full)
          next @skipped[rel] = "too large" if stat.size > MAX_BYTES

          yield rel, stat
        end
      end

      def cached_facts(rel, content, hash)
        return SourceParse.parse(rel, content) unless @cache_dir

        key = Sha256.hex("#{PARSER_VERSION}\0#{SourceParse.lang(rel)}\0#{hash}")
        file = File.join(@cache_dir, "#{key}.json")
        if File.file?(file)
          begin
            return JSON.parse(File.read(file))
          rescue JSON::ParserError
            nil # a damaged cache entry is parsed again
          end
        end
        facts = SourceParse.parse(rel, content)
        FileUtils.mkdir_p(@cache_dir)
        State.write_json(file, facts)
        facts
      end

      # Load compilerOptions.paths / baseUrl aliases from tsconfig.json (if present), merged with defaults.
      # @return [Hash{String=>String}]
      def load_aliases
        aliases = ALIASES.dup
        cfg_path = File.join(@root, "tsconfig.json")
        return aliases unless File.file?(cfg_path)

        raw = File.read(cfg_path, encoding: "UTF-8").scrub
        cleaned = raw.gsub(%r{("(?:\\.|[^"\\])*")|/\*.*?\*/|//[^\n]*}m) { Regexp.last_match(1) || "" }
                     .gsub(/,(\s*[}\]])/, '\1')
        opts = JSON.parse(cleaned).fetch("compilerOptions", {})
        return aliases unless opts.is_a?(Hash)

        base = opts["baseUrl"].is_a?(String) ? opts["baseUrl"].delete_prefix("./").chomp("/") : ""
        base_prefix = base.empty? || base == "." ? "" : "#{base}/"
        if opts["paths"].is_a?(Hash)
          opts["paths"].each do |pat, targets|
            next unless pat.is_a?(String) && targets.is_a?(Array) && targets.first.is_a?(String)

            key = pat.sub(/\*\z/, "")
            val = base_prefix + targets.first.delete_prefix("./").sub(/\*\z/, "")
            aliases[key] = val unless key.empty?
          end
        end
        @base_url = base_prefix unless base_prefix.empty?
        aliases
      rescue JSON::ParserError, SystemCallError
        ALIASES.dup
      end

      # A relative or aliased specifier to a mapped path; packages and unknown files give nil.
      def resolve(from, spec, known)
        prefix = @aliases.keys.sort_by { |k| -k.length }.find { |a| spec.start_with?(a) }
        base = if prefix then @aliases[prefix] + spec.delete_prefix(prefix)
               elsif spec.start_with?(".") then File.join(File.dirname(from), spec)
               elsif @base_url then "#{@base_url}#{spec}"
               else return nil
               end
        target = File.expand_path(base.split("?").first, "/").delete_prefix("/").sub(/\A[A-Za-z]:\//, "")
        candidates = [target] + RESOLVE_EXTS.map { |x| target + x } + RESOLVE_EXTS.map { |x| "#{target}/index#{x}" }
        candidates << target.sub(/\.js\z/, ".ts") << target.sub(/\.jsx\z/, ".tsx") if target.match?(/\.jsx?\z/)
        candidates << target.sub(/\.mjs\z/, ".mts") if target.end_with?(".mjs")
        candidates << target.sub(/\.cjs\z/, ".cts") if target.end_with?(".cjs")
        candidates.find { |c| c != from && known.key?(c) }
      end

      def route(rel)
        if (prefix = PAGES_DIRS.find { |p| rel.start_with?(p) }) && ROUTE_EXTS.include?(File.extname(rel))
          return nil if File.basename(rel).start_with?("_")

          path = rel.delete_prefix(prefix).delete_suffix(File.extname(rel)).sub(%r{(?:\A|/)index\z}, "")
          return "/#{path}"
        end
        if (m = rel.match(NEXT_APP_PAGE)) || (m = rel.match(SVELTE_PAGE))
          segs = m[1].to_s.split("/").reject { |s| s.start_with?("(") && s.end_with?(")") }
          return "/#{segs.join('/')}"
        end
        nil
      end

      def build_reverse
        @reverse = Hash.new { |h, k| h[k] = [] }
        @entries.each_value { |e| e.imports.each { |i| @reverse[i] << e.path } }
        @reverse.each_value(&:sort!)
        @reverse.default_proc = nil
      end

      def neighbours(path)
        ((@entries[path]&.imports || []) + importers(path)).uniq
      end
    end
  end
end
