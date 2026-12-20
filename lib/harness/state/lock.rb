# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "fileutils"
require "json"
require "securerandom"
require "time"

module Harness
  module State
    # One process per run (and so per worktree), ported from REVIEWER src/lock.js. A lock whose process is
    # gone, or which is older than 15 hours, is stale and taken over. Stale takeover is serialized via a
    # companion flock file and releases verify ownership by random token so a stale handle never deletes
    # a newer holder's lock.
    module Lock
      STALE_SEC = 15 * 60 * 60

      # @param path [String] e.g. runs/<runId>/harness.lock
      # @param pid [Integer]
      # @param alive [#call] pid -> Boolean
      # @param now [#call] returns the current Time
      # @return [Proc, nil] release callback, or nil when another live process holds the lock
      def self.acquire(path, pid: Process.pid, alive: method(:alive?), now: -> { Time.now })
        FileUtils.mkdir_p(File.dirname(path))
        guard_path = "#{path}.guard"
        token = SecureRandom.hex(8)
        File.open(guard_path, File::RDWR | File::CREAT) do |guard|
          return nil unless guard.flock(File::LOCK_EX | File::LOCK_NB)

          2.times do
            File.open(path, File::WRONLY | File::CREAT | File::EXCL) do |f|
              f.write(JSON.generate({ "pid" => pid, "at" => now.call.utc.iso8601, "token" => token }))
            end
            return -> { release(path, guard_path, token) }
          rescue Errno::EEXIST
            return nil unless stale?(path, alive, now)

            FileUtils.rm_f(path)
          end
          nil
        end
      end

      # Remove the lock only when its token still matches the acquiring call.
      # @return [void]
      def self.release(path, guard_path, token)
        File.open(guard_path, File::RDWR | File::CREAT) do |guard|
          guard.flock(File::LOCK_EX)
          holder = read_holder(path)
          FileUtils.rm_f(path) if holder.is_a?(Hash) && holder["token"] == token
        end
      rescue Errno::ENOENT, SystemCallError
        nil
      end
      private_class_method :release

      # @param pid [Integer]
      # @return [Boolean]
      def self.alive?(pid)
        Process.kill(0, pid)
        true
      rescue Errno::ESRCH
        false
      rescue Errno::EPERM
        true
      end

      # @return [Hash, nil]
      def self.read_holder(path)
        JSON.parse(File.read(path, encoding: "UTF-8"))
      rescue JSON::ParserError, Errno::ENOENT
        nil
      end
      private_class_method :read_holder

      # @return [Boolean]
      def self.stale?(path, alive, now)
        holder = read_holder(path)
        pid = holder.is_a?(Hash) ? holder["pid"] : nil
        return true if pid.is_a?(Integer) && !alive.call(pid)

        now.call - File.mtime(path) > STALE_SEC
      rescue Errno::ENOENT
        true
      end
      private_class_method :stale?
    end
  end
end
