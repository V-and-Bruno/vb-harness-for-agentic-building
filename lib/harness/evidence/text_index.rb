# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "set"

module Harness
  module Evidence
    # A small BM25 index that proposes candidate passages. Keyword overlap is never proof: the review gate checks
    # that a cited quote is verbatim in a retrieved record. Ported from REVIEWER src/evidence/text-index.js.
    class TextIndex
      STOP = %w[a an the and or of to in on for with is are be by as at it this that from into your you can use using
                when how what which not no do does if then than its].to_set.freeze
      TOKEN = %r{[A-Za-z0-9_$@][A-Za-z0-9_$@:./-]*[A-Za-z0-9_$]|[A-Za-z0-9]}
      K1 = 1.2
      B = 0.75
      HEADING_BOOST = 1.5

      # score: BM25; matched: the share of query term groups the passage contains.
      Hit = Data.define(:doc, :score, :matched)

      # Identifiers stay whole (is:inline, Astro.props) and their parts (including camelCase and snake_case) are indexed too.
      # @param text [String]
      # @return [Array<String>]
      def self.tokenize(text)
        tokenize_groups(text).flatten
      end

      # Tokenize into concept groups so a compound identifier and its split parts don't double-inflate query coverage.
      # @param text [String]
      # @return [Array<Array<String>>]
      def self.tokenize_groups(text)
        text.to_s.scan(TOKEN).filter_map do |orig|
          raw = orig.downcase
          group = []
          group << raw unless STOP.include?(raw)
          if orig.match?(%r{[:./_-]}) || orig.match?(/[a-z][A-Z]|[A-Z]{2,}[a-z]/)
            parts = orig.gsub(/([A-Z]+)([A-Z][a-z])/, '\1 \2')
                        .gsub(/([a-z0-9])([A-Z])/, '\1 \2')
                        .downcase
                        .split(%r{[:./_\-\s]+})
            parts.each { |part| group << part if part.size > 1 && !STOP.include?(part) && part != raw }
          end
          group.uniq unless group.empty?
        end
      end

      attr_reader :docs

      # @param docs [Array<Hash>] each with a "text" key (and optional "title", "heading")
      def initialize(docs)
        @docs = docs
        @df = Hash.new(0)
        @tfs = docs.map do |d|
          tf = self.class.tokenize(d["text"]).tally
          tf.each_key { |t| @df[t] += 1 }
          tf
        end
        @heading_terms = docs.map do |d|
          self.class.tokenize([d["title"], d["heading"]].compact.join(" ")).to_set
        end
        @lens = @tfs.map { |tf| tf.values.sum }
        @avg = @lens.sum.to_f / [@lens.size, 1].max
      end

      # @param query [String]
      # @param k [Integer]
      # @param min_matched [Float] minimum share of query term groups required
      # @return [Array<Hit>] best first, score > 0 and matched >= min_matched only
      def search(query, k = 5, min_matched: 0.0)
        groups = self.class.tokenize_groups(query).uniq
        return [] if groups.empty?

        terms = groups.flatten.uniq
        n = @docs.size
        hits = @tfs.each_with_index.filter_map do |tf, i|
          matched = groups.count { |g| g.any? { |t| tf.key?(t) } }.fdiv(groups.size)
          next if matched < min_matched

          heading = @heading_terms[i]
          score = terms.sum do |t|
            f = tf[t]
            next 0.0 unless f

            idf = Math.log(1 + ((n - @df[t] + 0.5) / (@df[t] + 0.5)))
            base = idf * (f * (K1 + 1)) / (f + (K1 * (1 - B + (B * @lens[i] / @avg))))
            heading.include?(t) ? base * HEADING_BOOST : base
          end
          Hit.new(doc: @docs[i], score: score, matched: matched) if score.positive?
        end
        hits.sort_by { |h| -h.score }.first(k)
      end
    end
  end
end
