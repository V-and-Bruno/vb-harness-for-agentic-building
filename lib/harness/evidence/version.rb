# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"

module Harness
  module Evidence
    # Which version of the stack's framework the code uses. known is false when no major version is established;
    # version-dependent claims then cannot be verified.
    Framework = Data.define(:known, :name, :package, :declared, :installed, :major, :source, :notes) do
      # The line every review prompt carries, uncertainty included.
      # @return [String]
      def line
        return "Framework: no #{name} (no #{package} dependency found)" if !known && declared.nil? && source == "package.json"
        return "Framework: #{name}, version UNKNOWN (#{notes.empty? ? 'not established' : notes.join('; ')})" unless known

        "Framework: #{name} #{installed || "#{major}.x"} (from #{source}#{declared ? ", declared #{declared}" : ''})"
      end
    end

    # Reads the framework version from the repository: the lockfile first, then package.json's range.
    # Ported from REVIEWER src/evidence/version.js.
    module Version
      LOCKFILES = %w[package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb].freeze

      # @param file [String] lockfile name
      # @param text [String, nil]
      # @param package [String] npm package name
      # @return [String, nil] the resolved x.y.z
      def self.parse_lock(file, text, package)
        return nil if text.nil? || text.empty?

        pkg = Regexp.escape(package)
        case file
        when "package-lock.json"
          parse_package_lock(text, package)
        when "pnpm-lock.yaml"
          text[/^\s+['"]?#{pkg}['"]?:\s*\n\s+specifier:[^\n]*\n\s+version:\s*'?(\d+\.\d+\.\d+)/, 1] ||
            text[%r{\n\s+['"]?/?#{pkg}@(\d+\.\d+\.\d+)}, 1]
        when "yarn.lock"
          text[/^(?:"?#{pkg}@[^\n"]*"?(?:,\s*"?#{pkg}@[^\n"]*"?)*):\n\s+version:?\s+"?(\d+\.\d+\.\d+)/, 1]
        when "bun.lock"
          cleaned = text.gsub(/,(\s*[}\]])/, '\1')
          j = JSON.parse(cleaned)
          entry = j.dig("packages", package)
          spec = entry.is_a?(Array) ? entry.first.to_s : ""
          spec[/\A#{pkg}@(\d+\.\d+\.\d+)/, 1]
        when "bun.lockb"
          text.b[/#{Regexp.escape(package)}@(\d+\.\d+\.\d+)/n, 1]
        end
      rescue JSON::ParserError
        nil
      end

      # Look up package in v2/v3 hoisted or nested packages and v1/v2 nested dependencies.
      # @return [String, nil]
      def self.parse_package_lock(text, package)
        j = JSON.parse(text)
        return nil unless j.is_a?(Hash)

        direct = j.dig("packages", "node_modules/#{package}", "version") || j.dig("dependencies", package, "version")
        return direct if direct

        if j["packages"].is_a?(Hash)
          suffix = "/node_modules/#{package}"
          found = j["packages"].find { |k, v| k.end_with?(suffix) && v.is_a?(Hash) && v["version"] }
          return found[1]["version"] if found
        end
        nested_dep_version(j["dependencies"], package)
      end

      # @return [String, nil]
      def self.nested_dep_version(deps, package)
        return nil unless deps.is_a?(Hash)

        deps.each do |name, info|
          next unless info.is_a?(Hash)
          return info["version"] if name == package && info["version"]

          found = nested_dep_version(info["dependencies"], package)
          return found if found
        end
        nil
      end
      private_class_method :parse_package_lock, :nested_dep_version

      # @param range [String, nil] a semver range
      # @return [Integer, nil] the major it pins, nil when it allows more than one
      def self.major_from_range(range)
        r = range.to_s.strip
        if (m = r.match(/\A[~^=v]?\s*(\d+)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\z/i))
          return m[1].to_i
        end

        m = r.match(/\A>=\s*(\d+)\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\s*<\s*(\d+)/)
        m && m[2].to_i == m[1].to_i + 1 ? m[1].to_i : nil
      end

      # @param root [String] worktree root
      # @param name [String] display name, e.g. from the stack's framework.name
      # @param package [String] the npm package holding the version
      # @return [Framework]
      def self.detect(root, name:, package:)
        notes = []
        pkg = begin
          JSON.parse(File.read(File.join(root, "package.json")))
        rescue Errno::ENOENT
          notes << "no package.json"
          nil
        rescue JSON::ParserError
          notes << "package.json unreadable"
          nil
        end
        declared = if pkg.is_a?(Hash)
                     %w[dependencies devDependencies peerDependencies optionalDependencies].filter_map { |k| pkg.dig(k, package) }.first
                   end
        base = { name: name, package: package, declared: declared, installed: nil, major: nil }
        if pkg.is_a?(Hash) && declared.nil?
          return Framework.new(known: false, source: "package.json", notes: ["#{package} is not a dependency"], **base)
        end

        LOCKFILES.each do |file|
          path = File.join(root, file)
          next unless File.file?(path)

          raw = file == "bun.lockb" ? File.binread(path) : File.read(path, encoding: "UTF-8")
          v = parse_lock(file, raw, package)
          next unless v

          return Framework.new(**base, known: true, installed: v, major: v.split(".").first.to_i, source: file, notes: notes)
        end
        major = major_from_range(declared)
        if major
          return Framework.new(**base, known: true, major: major, source: "package.json (range)",
                                       notes: notes + ["no lockfile: exact version unknown"])
        end

        Framework.new(**base, known: false, source: "package.json",
                              notes: notes + [declared ? "range \"#{declared}\" does not pin a major version" : "version not found"])
      end
    end
  end
end
