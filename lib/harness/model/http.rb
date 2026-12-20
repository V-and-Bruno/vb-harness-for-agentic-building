# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "net/http"
require "uri"
require_relative "../errors"

module Harness
  module Model
    # JSON over HTTP for OpenAI-compatible servers. Connection problems become ModelUnavailableError;
    # HTTP error statuses are returned for the caller to classify. Injected so tests can replace it.
    class Http
      Response = Data.define(:status, :body, :json, :retry_after) do
        # @param status [Integer]
        # @param body [String]
        # @param json [Object, nil]
        # @param retry_after [String, nil]
        def initialize(status:, body:, json:, retry_after: nil)
          super
        end

        # @return [Boolean]
        def ok?
          status.between?(200, 299)
        end

        # @return [String] the server's error message, or the start of the body
        def error_text
          msg = json.is_a?(Hash) ? json["error"] : nil
          msg = msg["message"] if msg.is_a?(Hash)
          (msg.is_a?(String) ? msg : body.to_s)[0, 2000]
        end
      end

      NETWORK_ERRORS = [IOError, SystemCallError, SocketError, Timeout::Error, EOFError, Net::HTTPBadResponse].freeze
      MAX_POOL_PER_HOST = 8

      # NETWORK_ERRORS plus lazily loaded SSL and zlib errors without adding requires (I14).
      # @return [Array<Class>]
      def self.network_errors
        extra = []
        extra << OpenSSL::SSL::SSLError if defined?(OpenSSL::SSL::SSLError)
        extra << Zlib::Error if defined?(Zlib::Error)
        extra.empty? ? NETWORK_ERRORS : NETWORK_ERRORS + extra
      end

      # @param open_timeout [Numeric] seconds to connect
      def initialize(open_timeout: 5)
        @open_timeout = open_timeout
        @pool_mutex = Mutex.new
        @pool = Hash.new { |h, k| h[k] = [] }
      end

      # Check out a persistent Net::HTTP connection for uri, retrying once on a stale pooled socket.
      # Callers that abort reading early should call http.finish so the socket is not returned to the pool.
      # @param uri [URI::HTTP]
      # @param read_timeout [Numeric]
      # @param write_timeout [Numeric]
      # @yieldparam http [Net::HTTP]
      # @return [Object] the block's return value
      def with_connection(uri, read_timeout:, write_timeout: read_timeout)
        key = [uri.scheme, uri.host, uri.port]
        http, reused = checkout(key, uri, read_timeout, write_timeout)
        begin
          result = yield http
          checkin(key, http)
          result
        rescue *self.class.network_errors => e
          finish_quietly(http)
          if reused && stale_error?(e)
            reused = false
            http, = checkout(key, uri, read_timeout, write_timeout, fresh: true)
            retry
          end
          raise
        rescue StandardError
          finish_quietly(http)
          raise
        end
      end

      # @param url [String]
      # @param headers [Hash{String=>String}]
      # @param timeout [Numeric] read timeout in seconds
      # @return [Response]
      # @raise [ModelUnavailableError] on connection failure or timeout
      def get(url, headers: {}, timeout: 10)
        request(Net::HTTP::Get.new(URI(url)), url, headers, timeout)
      end

      # @param url [String]
      # @param payload [Hash] sent as JSON
      # @param headers [Hash{String=>String}]
      # @param timeout [Numeric] read timeout in seconds
      # @return [Response]
      # @raise [ModelUnavailableError] on connection failure or timeout
      def post(url, payload, headers: {}, timeout: 900)
        req = Net::HTTP::Post.new(URI(url))
        req["Content-Type"] = "application/json"
        req.body = JSON.generate(payload)
        request(req, url, headers, timeout)
      end

      private

      # @return [Response]
      def request(req, url, headers, timeout)
        uri = URI(url)
        headers.each { |k, v| req[k] = v }
        res = with_connection(uri, read_timeout: timeout, write_timeout: timeout) do |http|
          http.request(req)
        end
        body = res.body.to_s.dup.force_encoding(Encoding::UTF_8).scrub
        Response.new(status: res.code.to_i, body: body, json: parse_json(body), retry_after: res["retry-after"])
      rescue *self.class.network_errors => e
        # with_connection closes the socket on any error. A server that stops when its client goes away stops here;
        # one that does not may keep generating (a field report saw a server busy after the run).
        kind = if e.is_a?(Net::OpenTimeout)
                 "connection timed out after #{@open_timeout}s"
               elsif e.is_a?(Timeout::Error)
                 "timed out after #{timeout}s; the connection was closed, but a server that does not notice a closed " \
                 "connection may keep working on the request"
               else
                 "failed (#{e.class.name.split('::').last})"
               end
        raise ModelUnavailableError, "request to #{uri.scheme}://#{uri.host}:#{uri.port}#{uri.path} #{kind}"
      end

      # @return [Array(Net::HTTP, Boolean)] the connection and whether it was reused from the pool
      def checkout(key, uri, read_timeout, write_timeout, fresh: false)
        http = fresh ? nil : @pool_mutex.synchronize { @pool[key].pop }
        reused = !http.nil?
        unless http
          http = Net::HTTP.new(uri.host, uri.port)
          http.use_ssl = uri.scheme == "https"
        end
        http.open_timeout = @open_timeout
        http.read_timeout = read_timeout
        http.write_timeout = write_timeout if http.respond_to?(:write_timeout=)
        http.max_retries = 0 if http.respond_to?(:max_retries=)
        unless http.started?
          begin
            http.start
          rescue StandardError
            finish_quietly(http)
            raise
          end
        end
        [http, reused]
      end

      # @return [void]
      def checkin(key, http)
        return finish_quietly(http) unless http&.started?

        overflow = false
        @pool_mutex.synchronize do
          if @pool[key].size < MAX_POOL_PER_HOST
            @pool[key] << http
          else
            overflow = true
          end
        end
        finish_quietly(http) if overflow
      end

      # @return [void]
      def finish_quietly(http)
        http.finish if http&.started?
      rescue IOError, SystemCallError
        nil
      end

      # @return [Boolean]
      def stale_error?(err)
        err.is_a?(EOFError) || err.is_a?(Errno::ECONNRESET) || err.is_a?(Errno::EPIPE)
      end

      # @return [Object, nil]
      def parse_json(body)
        JSON.parse(body)
      rescue JSON::ParserError
        nil
      end
    end
  end
end
