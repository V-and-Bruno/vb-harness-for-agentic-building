# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"

module Harness
  module Model
    # Token estimates without a tokenizer. Deliberately pessimistic (about 3 bytes per token), so a
    # request that fits by estimate also fits on the server; the server's "at most N" and overflow
    # replies cover the rest.
    module Tokens
      BYTES_PER_TOKEN = 3.0
      MESSAGE_OVERHEAD = 4
      IMAGE_ALLOWANCE = 1024

      # @param text [String, nil]
      # @return [Integer]
      def self.estimate(text)
        return 0 if text.nil? || text.empty?

        (text.bytesize / BYTES_PER_TOKEN).ceil
      end

      # @param messages [Array<Hash>] chat messages with "content" (and optional "tool_calls", "name", "tool_call_id")
      # @return [Integer]
      def self.estimate_messages(messages)
        messages.sum do |m|
          calls = if m["tool_calls"].is_a?(Array) && !m["tool_calls"].empty?
                    estimate(JSON.generate(m["tool_calls"]))
                  elsif m["tool_calls"]
                    estimate(m["tool_calls"].to_s)
                  else
                    0
                  end
          meta = estimate(m["name"]&.to_s) + estimate(m["tool_call_id"]&.to_s)
          MESSAGE_OVERHEAD + estimate_content(m["content"]) + calls + meta
        end
      end

      # @param content [Object] string, multimodal content array, or nil
      # @return [Integer]
      def self.estimate_content(content)
        return 0 if content.nil?
        return estimate(content) if content.is_a?(String)
        return estimate(content.to_s) unless content.is_a?(Array)

        content.sum do |part|
          if part.is_a?(String)
            estimate(part)
          elsif part.is_a?(Hash) && part["type"] == "text"
            estimate(part["text"].to_s)
          elsif part.is_a?(Hash) && part["type"] == "image_url"
            IMAGE_ALLOWANCE
          else
            estimate(JSON.generate(part))
          end
        end
      end

      # Room left for the prompt after the reserved output. Negative means the request does not fit.
      # @param context [Integer] the model's context size
      # @param prompt [Integer] estimated prompt tokens
      # @param reserved [Integer] output tokens reserved for the answer
      # @return [Integer]
      def self.budget(context:, prompt:, reserved:)
        context - prompt - reserved
      end
    end
  end
end
