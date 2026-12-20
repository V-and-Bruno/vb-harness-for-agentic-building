# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "uri"

module Harness
  module UI
    # A parsed request. path has no query; query holds decoded parameters; headers have lowercase names.
    class Request
      attr_reader :method, :path, :query, :headers, :body

      # @param method [String]
      # @param path [String]
      # @param query [Hash]
      # @param headers [Hash]
      # @param body [String]
      def initialize(method:, path:, query:, headers:, body:)
        @method = method
        @path = path
        @query = query
        @headers = headers
        @body = body
        @json_parsed = false
        @json_value = nil
      end

      # Return a copy with overridden fields (matching Data#with).
      # @return [Request]
      def with(**overrides)
        self.class.new(
          method: overrides.fetch(:method, @method),
          path: overrides.fetch(:path, @path),
          query: overrides.fetch(:query, @query),
          headers: overrides.fetch(:headers, @headers),
          body: overrides.fetch(:body, @body)
        )
      end

      # @return [Object, nil] the JSON body (memoized), or nil when it is not valid UTF-8 JSON
      def json
        return @json_value if @json_parsed

        @json_parsed = true
        return @json_value = nil unless @body.is_a?(String) && @body.valid_encoding?

        @json_value = JSON.parse(@body)
      rescue JSON::ParserError
        @json_value = nil
      end
    end

    # A response: status, headers and a String body, or a streaming block that receives an SSE writer.
    Response = Data.define(:status, :headers, :body, :stream) do
      # @param status [Integer]
      # @param data [Object]
      # @return [Response]
      def self.json(data, status: 200)
        new(status: status, headers: { "Content-Type" => "application/json; charset=utf-8", "Cache-Control" => "no-store" },
            body: JSON.generate(data), stream: nil)
      end

      # @return [Response]
      def self.text(text, status: 200, type: "text/plain; charset=utf-8")
        new(status: status, headers: { "Content-Type" => type }, body: text, stream: nil)
      end

      # @return [Response] {"error": message}
      def self.error(status, message)
        json({ "error" => message }, status: status)
      end

      # @yieldparam sse [SSE]
      # @return [Response]
      def self.sse(&block)
        new(status: 200, headers: { "Content-Type" => "text/event-stream; charset=utf-8", "Cache-Control" => "no-store" },
            body: nil, stream: block)
      end
    end

    # Writes server-sent events. closed? turns true once the browser goes away.
    class SSE
      # @param io [IO]
      def initialize(io)
        @io = io
        @closed = false
      end

      # @param event [String]
      # @param data [Object] sent as JSON
      # @param id [Integer, nil]
      # @return [Boolean] false when the connection is gone
      def event(event, data, id: nil)
        return false if @closed

        @io.write("#{id ? "id: #{id}\n" : ''}event: #{event}\ndata: #{JSON.generate(data)}\n\n")
        true
      rescue IOError, SystemCallError
        @closed = true
        false
      end

      # @return [Boolean]
      def closed? = @closed
    end

    # Minimal HTTP/1.1 for the local app: one request per connection, bounded sizes, no keep-alive.
    module HTTP
      MAX_HEADER = 16 * 1024
      MAX_BODY = 1024 * 1024
      MAX_SEND_BODY = 3 * 1024 * 1024
      SEND_PATH = %r{\A/api/chats/[\w-]+/send\z}
      READ_TIMEOUT = 10
      REASONS = { 200 => "OK", 204 => "No Content", 304 => "Not Modified", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found",
                  405 => "Method Not Allowed", 409 => "Conflict", 413 => "Payload Too Large", 421 => "Misdirected Request",
                  500 => "Internal Server Error", 501 => "Not Implemented", 503 => "Service Unavailable" }.freeze

      # Raised for a request that cannot be read.
      class BadRequest < StandardError
        # @return [Integer]
        attr_reader :status

        def initialize(status, message)
          super(message)
          @status = status
        end
      end

      # @param io [IO]
      # @return [Request]
      # @raise [BadRequest]
      def self.read(io)
        head = +""
        until head.include?("\r\n\r\n")
          raise BadRequest.new(400, "timed out") unless io.wait_readable(READ_TIMEOUT)

          chunk = io.readpartial(1024)
          head << chunk
          raise BadRequest.new(413, "headers too large") if head.bytesize > MAX_HEADER
        end
        head, rest = head.split("\r\n\r\n", 2)
        line, *fields = head.split("\r\n")
        method, target, = line.to_s.split(" ")
        raise BadRequest.new(400, "bad request line") unless method && target&.start_with?("/")

        headers = {}
        cl_seen = false
        fields.each do |f|
          k, v = f.split(":", 2)
          key = k.to_s.strip.downcase
          val = v.to_s.strip
          if key == "content-length"
            raise BadRequest.new(400, "duplicate content-length") if cl_seen

            cl_seen = true
          end
          headers[key] = val
        end
        raise BadRequest.new(501, "transfer-encoding not supported") if headers.key?("transfer-encoding")

        length = if cl_seen
                   raw_len = headers["content-length"]
                   raise BadRequest.new(400, "invalid content-length") unless raw_len.match?(/\A\d+\z/)

                   raw_len.to_i
                 else
                   0
                 end
        raw_path, query = target.split("?", 2)
        path = decode_path(raw_path)
        limit = method == "POST" && path.match?(SEND_PATH) ? MAX_SEND_BODY : MAX_BODY
        raise BadRequest.new(413, "body too large") if length > limit

        body = rest.to_s.b
        while body.bytesize < length
          raise BadRequest.new(400, "timed out") unless io.wait_readable(READ_TIMEOUT)

          body << io.readpartial([length - body.bytesize, 65_536].min)
        end
        body_str = body.byteslice(0, length).force_encoding(Encoding::UTF_8)
        if headers["content-type"].to_s.downcase.start_with?("application/json") && !body_str.valid_encoding?
          raise BadRequest.new(400, "invalid UTF-8")
        end

        Request.new(method: method, path: path, query: URI.decode_www_form(query.to_s).to_h,
                    headers: headers, body: body_str)
      rescue EOFError, ArgumentError
        raise BadRequest.new(400, "bad request")
      end

      # Decode percent-escapes in a URL path without converting '+' to a space.
      # @param raw [String]
      # @return [String]
      def self.decode_path(raw)
        decoded = raw.gsub(/%[0-9A-Fa-f]{2}/) { |m| [m[1, 2].to_i(16)].pack("C") }.force_encoding(Encoding::UTF_8)
        raise BadRequest.new(400, "bad request") unless decoded.valid_encoding?

        decoded
      end

      # @param io [IO]
      # @param response [Response]
      # @param security [Hash{String=>String}] headers sent on every response
      # @return [void]
      def self.write(io, response, security)
        headers = security.merge(response.headers).merge("Connection" => "close")
        headers["Content-Length"] = response.body.bytesize.to_s if response.body && response.status != 304
        io.write("HTTP/1.1 #{response.status} #{REASONS.fetch(response.status, 'OK')}\r\n")
        headers.each { |k, v| io.write("#{k}: #{v}\r\n") }
        io.write("\r\n")
        io.write(response.body) if response.body && response.status != 304
        response.stream&.call(SSE.new(io))
      rescue IOError, SystemCallError
        nil
      end
    end
  end
end
