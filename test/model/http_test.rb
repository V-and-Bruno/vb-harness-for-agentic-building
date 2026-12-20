# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../test_helper"
require "socket"

class HttpTest < Minitest::Test
  # A field report saw the model server busy after a run had ended. On a timeout the client closes its connection,
  # so a server that stops when its client goes away stops; the error says so, in case the server does not.
  def test_a_timed_out_request_closes_its_connection
    server = TCPServer.new("127.0.0.1", 0)
    port = server.addr[1]
    closed = Queue.new
    stub = Thread.new do
      client = server.accept
      client.gets("\r\n\r\n") # the request line and headers; never answer
      loop do
        break closed << :eof if client.read_nonblock(4096, exception: false).nil?

        sleep 0.05
      end
    rescue IOError, SystemCallError
      closed << :reset
    ensure
      client&.close
    end

    err = assert_raises(Harness::ModelUnavailableError) do
      Harness::Model::Http.new.post("http://127.0.0.1:#{port}/v1/chat/completions", { "x" => 1 }, timeout: 1)
    end
    assert_match(/timed out after 1s; the connection was closed/, err.message)
    seen = Timeout.timeout(5) { closed.pop }
    assert_includes %i[eof reset], seen, "the server saw the client go away"
  ensure
    stub&.kill
    server&.close
  end

  def test_persistent_connection_reuse_stale_retry_and_retry_after
    server = TCPServer.new("127.0.0.1", 0)
    port = server.addr[1]
    accepts = 0
    stub = Thread.new do
      # Connection 1: serve two keep-alive requests, then close on the 3rd to simulate a stale socket.
      client = server.accept
      accepts += 1
      2.times do |i|
        read_http_request(client)
        body = JSON.generate({ "n" => i })
        client.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nRetry-After: 5\r\n" \
                     "Content-Length: #{body.bytesize}\r\nConnection: keep-alive\r\n\r\n#{body}")
      end
      read_http_request(client)
      client.close

      # Connection 2: serves the retried 3rd request.
      client2 = server.accept
      accepts += 1
      read_http_request(client2)
      body = JSON.generate({ "n" => 2 })
      client2.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" \
                    "Content-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}")
      client2.close
    end

    http = Harness::Model::Http.new(open_timeout: 2)
    r1 = http.get("http://127.0.0.1:#{port}/v1/models", timeout: 5)
    r2 = http.get("http://127.0.0.1:#{port}/v1/models", timeout: 5)
    r3 = http.get("http://127.0.0.1:#{port}/v1/models", timeout: 5)
    assert_equal [0, 1, 2], [r1.json["n"], r2.json["n"], r3.json["n"]]
    assert_equal "5", r1.retry_after
    assert_nil r3.retry_after
    assert_equal 2, accepts, "first two reused one socket; third retried once after EOF"
    assert_nil Harness::Model::Http::Response.new(status: 200, body: "{}", json: {}).retry_after
  ensure
    stub&.kill
    server&.close
  end

  def read_http_request(client)
    headers = {}
    client.gets
    while (line = client.gets) && line != "\r\n"
      k, v = line.split(":", 2)
      headers[k.strip.downcase] = v.to_s.strip
    end
    len = headers["content-length"].to_i
    client.read(len) if len.positive?
  end
end
