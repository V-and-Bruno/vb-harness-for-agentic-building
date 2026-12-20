# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../ascii"
require_relative "../errors"
require_relative "../untrusted"

module Harness
  module UI
    # Deterministic, read-only parsing and formatting for Chat file attachments (.csv, .xlsx, .pdf).
    # Weak local models never parse raw CSV/XML/binary directly, and source files are never written or modified:
    # only bounded, Untrusted-fenced structured text (and, for PDFs on vision models, validated extracted images)
    # reaches the model. Zero external gems (I14).
    module Attachments
      KINDS = %w[csv xlsx pdf].freeze
      MAX_FILES = 3
      MAX_CHARS = 8_000
      MAX_RAW_CSV = 512_000
      MAX_ROWS = 200
      MAX_COLS = 40
      MAX_SHEETS = 10
      MAX_CELL = 240
      READ_ONLY_NOTE = "Read-only parsed attachment; the source file cannot be modified."

      module_function

      # Validate and format attached files for a Chat message.
      #
      # @param raw [Object] array of attachment hashes from the browser, or nil
      # @param sees_images [Boolean] whether the chat's active model supports vision
      # @param validate_images [#call] validator for extracted PDF image data URLs (Conversation.images)
      # @return [Hash] {"files" => Array<Hash>, "images" => Array<String>}
      # @raise [ParseError]
      def parse(raw, sees_images:, validate_images:)
        return { "files" => [], "images" => [] } if raw.nil?
        raise ParseError, "up to #{MAX_FILES} files per message" unless raw.is_a?(Array) && raw.size <= MAX_FILES

        files = []
        pdf_images = []
        remaining = MAX_CHARS

        raw.each do |item|
          raise ParseError, "each attachment must be an object" unless item.is_a?(Hash)

          kind = item["kind"].to_s.downcase
          raise ParseError, "only .csv, .xlsx and .pdf files are supported" unless KINDS.include?(kind)

          name = clean_name(item["name"], kind)
          if remaining <= 0
            raise ParseError, "PDF attachments require a vision-capable model to inspect extracted text and images" if kind == "pdf" && !sees_images

            files << { "kind" => kind, "name" => name, "meta" => "omitted (context budget full)",
                       "content" => Untrusted.fence("Attached #{Ascii.upcase(kind)}: #{name}\n#{READ_ONLY_NOTE}\n\n_(omitted: attachment context budget exhausted)_") }
            next
          end

          entry, imgs = case kind
                        when "csv" then parse_csv_item(name, item, remaining)
                        when "xlsx" then parse_xlsx_item(name, item, remaining)
                        when "pdf" then parse_pdf_item(name, item, remaining, sees_images: sees_images, validate_images: validate_images)
                        end
          remaining = [remaining - entry["content"].size, 0].max
          files << entry
          pdf_images.concat(imgs)
        end

        { "files" => files, "images" => pdf_images }
      end

      # Pure-Ruby RFC-4180 CSV parser (no external gems, I14). Handles quoted commas, escaped quotes (""),
      # CRLF/LF newlines, and UTF-8 BOM.
      #
      # @param text [String]
      # @param warnings [Array<String>, nil] optional list to receive parser warnings (e.g. unclosed quotes)
      # @return [Array<Array<String>>]
      def parse_csv(text, warnings: nil)
        src = text.to_s.sub(/\A\uFEFF/, "")
        return [] if src.strip.empty?

        rows = []
        row = []
        field = +""
        in_quotes = false
        i = 0
        len = src.length

        while i < len
          ch = src[i]
          if in_quotes
            if ch == '"'
              if i + 1 < len && src[i + 1] == '"'
                field << '"'
                i += 1
              else
                in_quotes = false
              end
            else
              field << ch
            end
          else
            case ch
            when '"'
              if field.empty?
                in_quotes = true
              else
                field << ch
              end
            when ","
              row << field
              field = +""
            when "\r"
              i += 1 if i + 1 < len && src[i + 1] == "\n"
              row << field
              rows << row
              row = []
              field = +""
            when "\n"
              row << field
              rows << row
              row = []
              field = +""
            else
              field << ch
            end
          end
          i += 1
        end
        if !field.empty? || !row.empty?
          row << field
          rows << row
        end
        warnings << "unclosed quote at end of CSV; later rows may be merged" if in_quotes && warnings
        rows.reject { |r| r.all? { |c| c.strip.empty? } }
      end

      # Format a single 2D table of strings as a compact Markdown table within `budget` characters.
      #
      # @param rows [Array<Array<String>>]
      # @param budget [Integer]
      # @param total_rows [Integer, nil] full row count when `rows` was pre-capped
      # @param total_cols [Integer, nil] full column count when `rows` was pre-capped
      # @return [Array(String, Integer, Integer, Boolean)] [markdown, total_rows, total_cols, truncated]
      def format_table(rows, budget:, total_rows: nil, total_cols: nil)
        return ["(empty sheet)", 0, 0, false] if rows.empty?

        total_rows ||= rows.size
        total_cols ||= rows.map(&:size).max.to_i
        capped_cols = [total_cols, MAX_COLS].min
        capped_rows = rows.first(MAX_ROWS)
        rows_truncated = total_rows > MAX_ROWS
        cols_truncated = total_cols > MAX_COLS

        norm = lambda do |r|
          cells = Array(r).first(capped_cols).map { |v| sanitize_cell(v) }
          cells.fill("", cells.size...capped_cols)
          "| #{cells.join(' | ')} |"
        end

        header = norm.call(capped_rows.first)
        sep = "| #{Array.new(capped_cols, '---').join(' | ')} |"
        lines = [header, sep]
        used = header.size + sep.size + 2

        capped_rows.drop(1).each do |r|
          line = norm.call(r)
          if used + line.size + 1 > budget
            rows_truncated = true
            break
          end
          lines << line
          used += line.size + 1
        end

        if rows_truncated || cols_truncated
          notes = []
          notes << "showing #{lines.size - 2} of #{total_rows - 1} data rows" if rows_truncated
          notes << "showing #{capped_cols} of #{total_cols} columns" if cols_truncated
          lines << "_(truncated for context budget; #{notes.join(', ')})_"
        end
        [lines.join("\n"), total_rows, total_cols, rows_truncated || cols_truncated]
      end

      def coerce_rows(raw_rows, name)
        kept = []
        max_cols = 0
        raw_rows.each do |r|
          raise ParseError, "#{name}: each row must be an array" unless r.is_a?(Array)
          next unless r.any? { |c| !c.to_s.strip.empty? }

          max_cols = r.size if r.size > max_cols
          kept << r
        end
        total = kept.size
        capped = kept.first(MAX_ROWS).map { |r| r.first(MAX_COLS + 1).map(&:to_s) }
        [capped, total, max_cols]
      end

      def parse_csv_item(name, item, budget)
        warnings = []
        rows, total_rows, total_cols = if item["text"].is_a?(String)
                                         raise ParseError, "#{name} is too large (max #{MAX_RAW_CSV / 1000} KB)" if item["text"].bytesize > MAX_RAW_CSV

                                         parsed = parse_csv(item["text"], warnings: warnings)
                                         [parsed, parsed.size, parsed.map(&:size).max.to_i]
                                       elsif item["rows"].is_a?(Array)
                                         coerce_rows(item["rows"], name)
                                       else
                                         raise ParseError, "#{name}: missing CSV content"
                                       end
        raise ParseError, "#{name}: no rows found" if rows.empty?

        body, total_rows, total_cols, _trunc = format_table(rows, budget: [budget - 200, 0].max,
                                                            total_rows: total_rows, total_cols: total_cols)
        meta = "#{total_rows} row#{total_rows == 1 ? '' : 's'} × #{total_cols} col#{total_cols == 1 ? '' : 's'}"
        warn_note = warnings.empty? ? "" : "\n_(warning: #{warnings.join('; ')})_"
        header = "Attached CSV: #{name} (#{meta})\n#{READ_ONLY_NOTE}#{warn_note}\n\n"
        fenced = Untrusted.fence("#{header}#{body}")
        [{ "kind" => "csv", "name" => name, "meta" => meta, "content" => fenced }, []]
      end

      def parse_xlsx_item(name, item, budget)
        raw_sheets = item["sheets"]
        raise ParseError, "#{name}: could not parse Excel sheets" unless raw_sheets.is_a?(Array) && !raw_sheets.empty?

        sheets = raw_sheets.first(MAX_SHEETS)
        dropped = raw_sheets.size - sheets.size
        per_sheet = [budget / sheets.size, 0].max
        parts = []
        total_rows = 0

        sheets.each_with_index do |sh, idx|
          raise ParseError, "#{name}: malformed sheet data" unless sh.is_a?(Hash) && sh["rows"].is_a?(Array)

          sname = sh["name"].to_s.gsub(/[\r\n]+/, " ").strip[0, 60]
          sname = "Sheet #{idx + 1}" if sname.empty?
          rows, rcount, ccount = coerce_rows(sh["rows"], name)
          table, rcount, ccount, _trunc = format_table(rows, budget: per_sheet, total_rows: rcount, total_cols: ccount)
          total_rows += rcount
          parts << "### Sheet: #{sname} (#{rcount} × #{ccount})\n#{table}"
        end

        parts << "_(#{dropped} more sheet#{dropped == 1 ? '' : 's'} omitted; limit is #{MAX_SHEETS})_" if dropped.positive?
        meta = "#{sheets.size} sheet#{sheets.size == 1 ? '' : 's'} · #{total_rows} rows"
        meta = "#{meta} (#{dropped} omitted)" if dropped.positive?
        header = "Attached Excel workbook: #{name} (#{meta})\n#{READ_ONLY_NOTE}\n\n"
        body_cap = [budget - header.size, 0].max
        fenced = Untrusted.fence("#{header}#{parts.join("\n\n")[0, body_cap]}")
        [{ "kind" => "xlsx", "name" => name, "meta" => meta, "content" => fenced }, []]
      end

      def parse_pdf_item(name, item, budget, sees_images:, validate_images:)
        raise ParseError, "PDF attachments require a vision-capable model to inspect extracted text and images" unless sees_images

        imgs = validate_images.call(item["images"])
        text = item["text"].to_s.gsub(/\r\n?/, "\n").strip
        raise ParseError, "#{name}: no readable text or images could be extracted (PDF may be encrypted)" if text.empty? && imgs.empty?

        pages = item["pages"].is_a?(Integer) && item["pages"] > 0 ? item["pages"] : 1
        meta_parts = ["#{pages} page#{pages == 1 ? '' : 's'}"]
        meta_parts << "#{imgs.size} image#{imgs.size == 1 ? '' : 's'}" unless imgs.empty?
        meta = meta_parts.join(" · ")
        cap = [budget - 200, 0].max
        clipped = text.size > cap ? "#{text[0, cap]}\n_(truncated for context budget)_" : text
        body = clipped.empty? ? "(no embedded text; see attached page images)" : clipped
        header = "Attached PDF: #{name} (#{meta})\n#{READ_ONLY_NOTE}\n\n"
        fenced = Untrusted.fence("#{header}#{body}")
        [{ "kind" => "pdf", "name" => name, "meta" => meta, "content" => fenced }, imgs]
      end

      def clean_name(raw, kind)
        base = File.basename(raw.to_s.tr("\\", "/")).gsub(/[^\w.\- ()]/, "_").strip[0, 120]
        base.empty? ? "attachment.#{kind}" : base
      end

      def sanitize_cell(val)
        val.to_s.gsub(/[\r\n]+/, " ").gsub("|", "\\|").strip[0, MAX_CELL]
      end
    end
  end
end
