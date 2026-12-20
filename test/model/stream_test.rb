# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../test_helper"
require "socket"

class StreamTest < Minitest::Test
  S = Harness::Model::Stream

  def serve(response_bytes)
    server = TCPServer.new("127.0.0.1", 0)
    port = server.addr[1]
    thread = Thread.new do
      client = server.accept
      client.gets("\r\n\r\n")
      response_bytes.each do |chunk|
        client.write(chunk)
        sleep 0.01
      end
      client.close
    end
    [server, thread, "http://127.0.0.1:#{port}/v1"]
  end

  def profile(url)
    Harness::Config.parse({ "profiles" => { "default" => { "baseUrl" => url, "timeoutSec" => 5 } } }).profiles["default"]
  end

  def sse(payload)
    "data: #{payload.is_a?(String) ? payload : JSON.generate(payload)}\n\n"
  end

  def test_utf8_split_across_chunks_trailing_buffer_and_flush
    emoji = "hi 😀"
    raw = sse({ "choices" => [{ "delta" => { "content" => emoji } }] })
    # Split right inside the 4-byte UTF-8 emoji sequence.
    bytes = raw.b
    split_at = bytes.index("\xF0".b) + 2
    tail = "data: #{JSON.generate({ 'choices' => [{ 'delta' => { 'content' => ' end' }, 'finish_reason' => 'stop' }] })}"
    server, thread, url = serve([
      "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".b,
      bytes[0...split_at],
      bytes[split_at..],
      tail.b
    ])
    pieces = []
    finish = S.new(env: {}).call(profile: profile(url), model: "m", messages: [], max_tokens: 50) { |p| pieces << p }
    assert_equal "stop", finish
    assert_equal "hi 😀 end", pieces.select { |p| p.kind == "text" }.map(&:text).join
  ensure
    thread&.kill
    server&.close
  end

  def test_inline_thinking_unmatched_close_case_insensitive_and_flush
    splitter = S::InlineThinking.new
    out = splitter.feed("pre</THINK>ok <THI")
    out += splitter.feed("NK>more")
    out += splitter.flush
    assert_equal [
      S::Piece.new(kind: "thinking", text: "pre"),
      S::Piece.new(kind: "text", text: "ok "),
      S::Piece.new(kind: "thinking", text: "more")
    ], out

    split_close = S::InlineThinking.new
    res = split_close.feed("a</TH")
    res += split_close.feed("INK>b")
    res += split_close.flush
    assert_equal "ab", res.map(&:text).join
    refute_includes res.map(&:text).join, "</THINK>"
  end

  def test_error_event_and_non_2xx_error_are_redacted
    secret = "sk-#{'z' * 24}"
    body = sse({ "error" => { "message" => "bad key #{secret}" } })
    server, thread, url = serve(["HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n", body])
    err = assert_raises(Harness::ModelUnavailableError) do
      S.new(env: {}).call(profile: profile(url), model: "m", messages: [], max_tokens: 10) { |_| }
    end
    refute_includes err.message, secret
    assert_includes err.message, "[REDACTED]"
    thread&.kill
    server&.close

    err_json = JSON.generate({ "error" => { "message" => "boom #{secret}" } })
    server, thread, url = serve(["HTTP/1.1 500 Internal\r\nContent-Type: application/json\r\nContent-Length: #{err_json.bytesize}\r\nConnection: close\r\n\r\n#{err_json}"])
    err = assert_raises(Harness::ModelUnavailableError) do
      S.new(env: {}).call(profile: profile(url), model: "m", messages: [], max_tokens: 10) { |_| }
    end
    refute_includes err.message, secret
    assert_includes err.message, "boom"
  ensure
    thread&.kill
    server&.close
  end

  def test_empty_reasoning_content_falls_back_to_reasoning_and_tool_calls_slot_and_cap
    big_args = "a" * (S::MAX_ARGUMENTS + 5)
    body = [
      sse({ "choices" => [{ "delta" => { "reasoning_content" => "", "reasoning" => "thought" } }] }),
      sse({ "choices" => [{ "delta" => { "tool_calls" => [{ "id" => "c1", "function" => { "name" => "f1", "arguments" => "{}" } }] } }] }),
      sse({ "choices" => [{ "delta" => { "tool_calls" => [{ "id" => "c2", "function" => { "name" => "f2", "arguments" => big_args } }] }, "finish_reason" => "tool_calls" }] }),
      sse("[DONE]")
    ].join
    server, thread, url = serve(["HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n", body])
    pieces = []
    calls = []
    finish = S.new(env: {}).call(profile: profile(url), model: "m", messages: [], max_tokens: 50, calls: calls) { |p| pieces << p }
    assert_equal [S::Piece.new(kind: "thinking", text: "thought")], pieces
    assert_equal "length", finish, "oversized tool call arguments signal truncation"
    assert_equal %w[c1 c2], calls.map { |c| c["id"] }
    assert_equal "", calls[1]["arguments"], "did not overshoot MAX_ARGUMENTS"
    refute calls[1].key?("truncated")
  ensure
    thread&.kill
    server&.close
  end
end
