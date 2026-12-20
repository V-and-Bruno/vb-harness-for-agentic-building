# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "json"
require "securerandom"
require "socket"
require_relative "http"
require_relative "lan"

module Harness
  module UI
    # The local app's server on TCPServer (DESIGN.md 11.3, I15): bound to 127.0.0.1; requests for another Host are
    # refused (DNS rebinding); every POST needs the per-start token and the app's own Origin; no CORS headers; a
    # strict CSP on every response. One thread per connection.
    #
    # LAN mode (Lan, only with `harness ui --lan`) adds a second listener on this computer's private network address.
    # A device there must pair with the code shown on the computer before it gets anything but the pairing page, then
    # it carries a session cookie as well as the token. It may chat and run builds, but never run model-server
    # commands, add projects or change settings: those POSTs are refused before the app sees them.
    class Server
      HOST = "127.0.0.1"
      MAX_THREADS = 64
      CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; " \
            "img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      SECURITY = { "Content-Security-Policy" => CSP, "X-Content-Type-Options" => "nosniff", "Referrer-Policy" => "no-referrer",
                   "X-Frame-Options" => "DENY", "Cross-Origin-Opener-Policy" => "same-origin",
                   "Cross-Origin-Resource-Policy" => "same-origin" }.freeze
      # What a paired LAN device may POST: chats, replies, builds, answers, notes, stop and resume, the demo.
      LAN_POST = [%r{\A/api/chats\z}, %r{\A/api/chats/[\w-]+/(?:rename|delete|model|send|compact|clear)\z}, %r{\A/api/streams/\h{16}/stop\z},
                  %r{\A/api/runs/[\w-]+/(?:answer|stop|note|resume)\z}, %r{\A/api/demo\z}].freeze
      # What a LAN device may not even read: model servers and their commands, settings, the setup check.
      LAN_GET_DENIED = %r{\A/api/(?:providers|settings|config|doctor|lan|previews)(?:/|\z)}
      # What an unpaired LAN device may load: the pairing page and what it needs.
      PAIRING_FILES = %w[/pair.js /app.css /theme.css /favicon.png /fonts/InterVariable.woff2 /fonts/InterVariable-Italic.woff2 /fonts/NewsreaderVariable.woff2].freeze
      PUBLIC = File.expand_path("public", __dir__)

      attr_reader :port, :token

      # @return [Lan, nil]
      def lan = @lan_mutex.synchronize { @lan }

      # @param app [#call] Request -> Response
      # @param port [Integer] 0 picks a free port
      # @param token [String]
      # @param log [#call, nil] (message) for errors
      # @param lan [Lan, nil] LAN mode, off when nil; its port is updated to match the bound server port
      # @param listen_lan [Boolean] false skips opening the LAN socket (tests call respond directly)
      def initialize(app:, port: 4567, token: SecureRandom.hex(32), log: nil, lan: nil, listen_lan: true)
        @app = app
        @token = token
        @log = log
        @server = TCPServer.new(HOST, port)
        @port = @server.addr[1]
        @listen_lan = listen_lan
        @lan_mutex = Mutex.new
        @lan_loop = nil
        if lan
          lan.bind_port(@port) if lan.port != @port
          @lan = lan
        else
          @lan = nil
        end
        @lan_server = @lan && @listen_lan ? TCPServer.new(@lan.ip, @port) : nil
        @threads_mutex = Mutex.new
        @threads = []
      end

      # @return [String] e.g. http://127.0.0.1:4567/
      def url = "http://#{HOST}:#{@port}/"

      # Serve until stop is called.
      # @return [void]
      def run
        lan_sock = @lan_mutex.synchronize { @lan_server }
        if lan_sock
          t = Thread.new { accept(lan_sock, :lan) }
          @lan_mutex.synchronize { @lan_loop = t }
        end
        accept(@server, :local)
      end

      # @return [Thread] the accept loop, running in the background
      def start
        @loop = Thread.new { run }
      end

      # @return [void]
      def stop
        @server.close unless @server.closed?
        stop_lan
        @loop&.join(2)
        threads = @threads_mutex.synchronize { @threads.dup }
        threads.each { |t| t.kill if t.alive? }
        threads.each { |t| t.join(0.5) }
      end

      # The I15 checks, then the app.
      # @param request [Request]
      # @param via [Symbol] :local (127.0.0.1) or :lan
      # @return [Response]
      def respond(request, via: :local)
        return lan_respond(request) if via == :lan
        return Response.error(421, "unknown host") unless allowed_host?(request.headers["host"])
        return Response.error(405, "method not allowed") unless %w[GET POST].include?(request.method)

        if request.method == "POST"
          return Response.error(403, "missing or wrong token") unless token_ok?(request.headers["x-harness-token"])
          return Response.error(403, "cross-origin request") unless allowed_origin?(request.headers["origin"])
          return Response.error(400, "expected a JSON body") unless request.headers["content-type"].to_s.start_with?("application/json")
        end
        lan_route(request) || @app.call(request)
      end

      private

      def accept(socket, via)
        loop do
          client = socket.accept
          busy = @threads_mutex.synchronize do
            @threads.select!(&:alive?)
            if @threads.size >= MAX_THREADS
              true
            else
              @threads << Thread.new(client) { |c| handle(c, via) }
              false
            end
          end
          if busy
            begin
              HTTP.write(client, Response.error(503, "server busy"), SECURITY)
            ensure
              client.close unless client.closed?
            end
          end
        rescue IOError, SystemCallError
          break if socket.closed?
        end
      end

      def handle(client, via)
        response = begin
          respond(HTTP.read(client), via: via)
        rescue HTTP::BadRequest => e
          Response.error(e.status, e.message)
        rescue StandardError => e
          @log&.call("ui: #{e.class}: #{e.message}")
          Response.error(500, "internal error")
        end
        HTTP.write(client, response, SECURITY)
      ensure
        client.close unless client.closed?
      end

      # The computer's own LAN controls: its banner (GET /api/lan), a new code, stop sharing. Never reachable from
      # the LAN; the caller has already checked Host, token and Origin.
      # @return [Response, nil] nil when the request is not one of them
      def lan_route(request)
        case [request.method, request.path]
        when ["GET", "/api/lan"]
          cur = @lan_mutex.synchronize { @lan }
          Response.json(cur ? cur.to_json_hash : { "on" => false })
        when ["POST", "/api/lan/start"] then start_lan(request)
        when ["POST", "/api/lan/code"]
          cur = @lan_mutex.synchronize { @lan }
          return Response.error(409, "LAN mode is off") unless cur&.on?

          cur.new_code
          Response.json(cur.to_json_hash)
        when ["POST", "/api/lan/stop"]
          stop_lan
          Response.json({ "on" => false })
        end
      end

      # Turn LAN mode on from this computer's browser (I15: private IPv4 only, never every interface, never saved).
      # @return [Response]
      def start_lan(request)
        @lan_mutex.synchronize do
          return Response.json(@lan.to_json_hash) if @lan&.on?

          data = request.json
          choice = data.is_a?(Hash) && !data["ip"].to_s.strip.empty? ? data["ip"].to_s.strip : nil
          ip = choice || Lan.detect
          return Response.error(400, "this computer has no private network address (10.x, 172.16-31.x or 192.168.x)") unless ip

          lan = Lan.new(ip: ip, port: @port)
          if @listen_lan
            @lan_server = TCPServer.new(lan.ip, @port)
            @lan_loop = Thread.new { accept(@lan_server, :lan) }
          end
          @lan = lan
          Response.json(@lan.to_json_hash)
        end
      rescue ConfigError => e
        Response.error(400, e.message)
      rescue SystemCallError => e
        Response.error(400, "cannot listen on #{ip}:#{@port} (#{e.message})")
      end

      # A request that came in on the LAN address.
      # @return [Response]
      def lan_respond(request)
        cur = @lan_mutex.synchronize { @lan }
        return Response.error(403, "LAN mode is off") unless cur&.on?
        return Response.error(421, "unknown host") unless request.headers["host"].to_s.downcase == "#{cur.ip}:#{@port}"
        return Response.error(405, "method not allowed") unless %w[GET POST].include?(request.method)
        return pair(request, cur) if request.method == "POST" && request.path == "/api/lan/pair"

        paired = cur.paired?(request.headers["cookie"])
        if request.method == "GET"
          return pairing_page if !paired && request.path == "/"
          return static("pair.js", "text/javascript; charset=utf-8") if request.path == "/pair.js"
          return @app.call(request) if !paired && PAIRING_FILES.include?(request.path)
          return Response.error(401, "pair this device first") unless paired
          return Response.error(403, "only on the computer running the harness") if request.path.match?(LAN_GET_DENIED)

          return @app.call(request)
        end
        return Response.error(401, "pair this device first") unless paired
        return Response.error(403, "missing or wrong token") unless token_ok?(request.headers["x-harness-token"])
        return Response.error(403, "cross-origin request") unless request.headers["origin"].to_s.downcase == "http://#{cur.ip}:#{@port}"
        return Response.error(400, "expected a JSON body") unless request.headers["content-type"].to_s.start_with?("application/json")
        return Response.error(403, "only on the computer running the harness") unless LAN_POST.any? { |re| re.match?(request.path) }
        # Chat on a paired device talks; it does not read the computer's project files.
        return Response.error(403, "reading a project's files is only on the computer running the harness") if request.json.is_a?(Hash) && request.json.key?("reads")

        @app.call(request)
      end

      # POST /api/lan/pair {"code": "123456"} from the pairing page: same Origin and a JSON body; no token yet.
      # @return [Response]
      def pair(request, cur)
        return Response.error(403, "cross-origin request") unless request.headers["origin"].to_s.downcase == "http://#{cur.ip}:#{@port}"
        return Response.error(400, "expected a JSON body") unless request.headers["content-type"].to_s.start_with?("application/json")

        data = request.json
        session = cur.pair(data.is_a?(Hash) ? data["code"] : nil)
        r = Response.json({ "paired" => true })
        cookie = "#{Lan::COOKIE}=#{session}; Path=/; HttpOnly; SameSite=Strict"
        Response.new(status: r.status, headers: r.headers.merge("Set-Cookie" => cookie), body: r.body, stream: nil)
      rescue ConfigError => e
        Response.error(403, e.message)
      end

      def pairing_page
        mode = @app.respond_to?(:appearance_mode) ? @app.appearance_mode : "system"
        html = File.read(File.join(PUBLIC, "pair.html"), encoding: "UTF-8").sub("{{MODE}}", mode)
        Response.new(status: 200, headers: { "Content-Type" => "text/html; charset=utf-8", "Cache-Control" => "no-cache" },
                     body: html, stream: nil)
      end

      def static(file, type)
        Response.new(status: 200, headers: { "Content-Type" => type, "Cache-Control" => "no-cache" },
                     body: File.binread(File.join(PUBLIC, file)), stream: nil)
      end

      def stop_lan
        loop_thread = nil
        @lan_mutex.synchronize do
          @lan&.stop
          @lan_server.close if @lan_server && !@lan_server.closed?
          @lan_server = nil
          loop_thread = @lan_loop
          @lan_loop = nil
        end
        loop_thread&.join(2)
      end

      # @return [Array<String>]
      def origins = ["#{HOST}:#{@port}", "localhost:#{@port}", "[::1]:#{@port}"]

      def allowed_host?(host) = origins.include?(host.to_s.downcase)

      def allowed_origin?(origin) = origins.map { |o| "http://#{o}" }.include?(origin.to_s.downcase)

      def token_ok?(given)
        given.is_a?(String) && given.bytesize == @token.bytesize && secure_compare(given, @token)
      end

      def secure_compare(a, b)
        a.bytes.zip(b.bytes).reduce(0) { |acc, (x, y)| acc | (x ^ y) }.zero?
      end
    end
  end
end
