# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

module Harness
  module Repo
    # Regex-level facts about one source file for the context map (DESIGN.md 5.2). Not a parser: good enough to
    # draw the import graph and to show a file's surface.
    module SourceParse
      LANGS = {
        ".ts" => "ts", ".tsx" => "ts", ".mts" => "ts", ".cts" => "ts",
        ".js" => "js", ".jsx" => "js", ".mjs" => "js", ".cjs" => "js",
        ".astro" => "astro", ".md" => "markdown", ".mdx" => "mdx", ".json" => "json",
        ".css" => "css", ".scss" => "css", ".html" => "html",
        ".rb" => "ruby", ".py" => "python"
      }.freeze
      SCRIPT = %w[ts js astro mdx].freeze

      IMPORT_PATTERNS = [
        /^\s*(?:import|export)\s[^'";]*?\sfrom\s*["']([^"'\n]+)["']/m,
        /^\s*import\s*["']([^"'\n]+)["']/,
        /\bimport\(\s*["']([^"'\n]+)["']\s*\)/,
        /\brequire\(\s*["']([^"'\n]+)["']\s*\)/
      ].freeze
      PYTHON_IMPORTS = [
        /^\s*from\s+(\.{1,3}[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/,
        /^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)/
      ].freeze
      RUBY_IMPORTS = [
        /^\s*require_relative\s*\(?\s*["']([^"'\n]+)["']/,
        /^\s*require\s*\(?\s*["']([^"'\n]+)["']/
      ].freeze
      CSS_IMPORTS = [
        /@import\s+(?:url\(\s*)?["']([^"'\n]+)["']/i
      ].freeze
      HTML_IMPORTS = [
        /<script\b[^>]*\bsrc\s*=\s*["']([^"'\n]+)["']/i,
        /<link\b[^>]*\bhref\s*=\s*["']([^"'\n]+\.css(?:\?[^"'\n]*)?)["']/i
      ].freeze
      DECLARATION = /^\s*export\s+(?:declare\s+)?(default\s+)?(?:async\s+)?(?:abstract\s+)?
                     (?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/x
      EXPORT_LIST = /^\s*export\s+(?:type\s+)?\{([^}]*)\}(?:\s*from\s*["'][^"'\n]+["'])?/m
      EXPORT_NAMESPACE = /^\s*export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["'][^"'\n]+["']/
      DEFAULT_EXPRESSION = /^\s*export\s+default\b/
      CJS_NAMED = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/
      CJS_DEFAULT = /^\s*module\.exports\s*=/
      RUBY_DECLARATION = /^\s*(?:class|module)\s+([A-Z][\w:]*)|^\s*def\s+(?:(?:self|[A-Z]\w*)\.)?([a-zA-Z_]\w*[?!=]?)|^\s*attr_(?:reader|writer|accessor)\s+(.+)|^\s*([A-Z]\w*)\s*=\s*(?:Data\.define|Struct\.new)\b/
      PYTHON_DECLARATION = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/
      PROPS_START = /^\s*(?:export\s+)?(?:interface\s+Props\b[^{\n]*|type\s+Props\s*=\s*)\{/
      STATIC_PATHS = /^\s*export\s+(?:async\s+function\s+getStaticPaths|function\s+getStaticPaths|const\s+getStaticPaths)\b/
      COLLECTION = /(?:const\s+([A-Za-z_$][\w$]*)\s*=|^\s*([A-Za-z_$][\w$]*)\s*:)\s*defineCollection\s*\(/m
      COLLECTION_USE = /\b(?:getCollection|getEntry)\s*\(\s*["']([^"'\n]+)["']/
      SCRIPT_BLOCK = %r{<script\b[^>]*>(.*?)</script>}mi
      MAX_DECLARATION = 200

      # @param path [String] repository-relative
      # @return [String] the language tag, "other" when unknown
      def self.lang(path)
        LANGS.fetch(File.extname(path).downcase, "other")
      end

      # @param path [String]
      # @param content [String]
      # @return [Hash] "imports" (raw specifiers), "exports" (names), "declarations" (export lines), and for
      #   Astro "props" (the Props type text or nil), "staticPaths"; "collections" for content config files;
      #   "usesCollections" for getCollection/getEntry references
      def self.parse(path, content)
        lang = lang(path)
        code = lang == "astro" ? frontmatter(content) : content
        facts = { "imports" => [], "exports" => [], "declarations" => [] }
        case lang
        when *SCRIPT then script(code, facts)
        when "ruby"
          facts["imports"] = ruby_imports(code)
          ruby_declarations(code, facts)
        when "python"
          facts["imports"] = python_imports(code)
          declarations(code, PYTHON_DECLARATION, facts)
        when "css"
          facts["imports"] = CSS_IMPORTS.flat_map { |re| code.scan(re).flatten }.uniq
        when "html"
          facts["imports"] = HTML_IMPORTS.flat_map { |re| code.scan(re).flatten }.uniq
        end
        if lang == "astro"
          template = content.sub(/\A\s*---\s*\n.*?^---\s*$/m, "")
          script_imps = template.scan(SCRIPT_BLOCK).flatten.flat_map do |blk|
            IMPORT_PATTERNS.flat_map { |re| blk.scan(re).flatten }
          end
          facts["imports"] = (facts["imports"] + script_imps).uniq
          facts["exports"] |= ["default"]
          facts["props"] = props(code)
          facts["staticPaths"] = code.match?(STATIC_PATHS)
        end
        names = code.scan(COLLECTION).filter_map { |a, b| a || b }
        facts["collections"] = names.uniq unless names.empty?
        used = code.scan(COLLECTION_USE).flatten
        facts["usesCollections"] = used.uniq unless used.empty?
        facts
      end

      # The frontmatter of an .astro file: the script between the leading --- fences.
      # @param content [String]
      # @return [String]
      def self.frontmatter(content)
        m = content.match(/\A\s*---\s*\n(.*?)^---\s*$/m)
        m ? m[1] : ""
      end

      # @return [Array<String>]
      def self.python_imports(code)
        code.each_line.flat_map do |line|
          PYTHON_IMPORTS.filter_map do |re|
            m = line.match(re) or next
            raw = m[1]
            if raw.start_with?(".")
              dots = raw[/\A\.+/]
              rest = raw.delete_prefix(dots)
              prefix = dots.length == 1 ? "./" : "../" * (dots.length - 1)
              "#{prefix}#{rest.tr('.', '/')}"
            else
              raw.tr(".", "/")
            end
          end
        end.uniq
      end

      # @return [Array<String>]
      def self.ruby_imports(code)
        RUBY_IMPORTS.flat_map do |re|
          code.each_line.filter_map do |line|
            m = line.match(re) or next
            if line.lstrip.start_with?("require_relative") && !m[1].start_with?(".")
              "./#{m[1]}"
            else
              m[1]
            end
          end
        end.uniq
      end

      # @return [void]
      def self.script(code, facts)
        facts["imports"] = IMPORT_PATTERNS.flat_map { |re| code.scan(re).flatten }.uniq
        code.each_line do |line|
          if (m = line.match(DECLARATION))
            facts["exports"] << (m[1] ? "default" : m[2])
            facts["exports"] << m[2] if m[1]
          elsif (m = line.match(EXPORT_NAMESPACE))
            facts["exports"] << m[1]
          elsif (m = line.match(CJS_NAMED))
            facts["exports"] << m[1]
          elsif line.match?(CJS_DEFAULT)
            facts["exports"] << "default"
            if (obj = line[/module\.exports\s*=\s*\{([^}]*)\}/, 1])
              obj.split(",").each do |item|
                key = item.strip.split(/\s*:/).first.to_s.strip
                facts["exports"] << key if key.match?(/\A[A-Za-z_$][\w$]*\z/)
              end
            end
          elsif line.match?(DEFAULT_EXPRESSION)
            facts["exports"] << "default"
          else
            next
          end
          facts["declarations"] << line.strip[0, MAX_DECLARATION]
        end
        code.scan(EXPORT_LIST) do |match|
          raw_list = match[0].gsub(%r{/\*.*?\*/}m, "").gsub(%r{//[^\n]*}, "")
          raw_list.split(",").each do |item|
            cleaned = item.strip.sub(/\Atype\s+/, "")
            name = cleaned.split(/\s+as\s+/).last.to_s.strip
            facts["exports"] << name unless name.empty?
          end
          facts["declarations"] << "export { #{raw_list.gsub(/\s+/, ' ').strip} }"[0, MAX_DECLARATION] unless raw_list.strip.empty?
        end
        facts["exports"].uniq!
      end

      # @return [void]
      def self.ruby_declarations(code, facts)
        code.each_line do |line|
          m = line.match(RUBY_DECLARATION) or next
          if m[1] || m[2] || m[4]
            facts["exports"] << (m[1] || m[2] || m[4])
          elsif m[3]
            m[3].scan(/:([a-zA-Z_]\w*)/) { |(sym)| facts["exports"] << sym }
          end
          facts["declarations"] << line.strip[0, MAX_DECLARATION]
        end
        facts["exports"].uniq!
      end

      # @return [void]
      def self.declarations(code, pattern, facts)
        code.each_line do |line|
          next unless (m = line.match(pattern))

          facts["exports"] << m[1]
          facts["declarations"] << line.strip[0, MAX_DECLARATION]
        end
        facts["exports"].uniq!
      end

      # The Props type text, braces balanced while skipping strings and comments, or nil.
      # @return [String, nil]
      def self.props(code)
        start = code =~ PROPS_START
        return nil unless start

        open = code.index("{", start)
        depth = 0
        i = open
        in_str = nil
        while i < code.length
          ch = code[i]
          nxt = code[i + 1]
          if in_str
            if ch == "\\"
              i += 2
              next
            elsif ch == in_str
              in_str = nil
            end
          elsif ch == "/" && nxt == "/"
            nl = code.index("\n", i + 2)
            break unless nl

            i = nl
          elsif ch == "/" && nxt == "*"
            close = code.index("*/", i + 2)
            break unless close

            i = close + 1
          elsif ch == '"' || ch == "'" || ch == "\x60"
            in_str = ch
          elsif ch == "{"
            depth += 1
          elsif ch == "}"
            depth -= 1
            return code[start..i].strip if depth.zero?
          end
          i += 1
        end
        nil
      end
      private_class_method :script, :declarations, :ruby_declarations, :python_imports, :ruby_imports, :props
    end
  end
end
