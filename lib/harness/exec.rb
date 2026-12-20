# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require "open3"
require_relative "ascii"

module Harness
  # The only place the harness starts a subprocess (I3). Commands are argv arrays, never shell strings,
  # and children get exactly the environment the caller passes (unsetenv_others, I5).
  module Exec
    # Outcome of one subprocess.
    # exit_code is nil when the process was killed (timeout or signal).
    Result = Data.define(:argv, :exit_code, :stdout, :stderr, :timed_out, :truncated, :ms) do
      # @return [Boolean] true when the process exited with status 0 and did not time out
      def success?
        !timed_out && exit_code == 0 # exit_code may be nil
      end
    end

    READ_CHUNK = 16_384
    DRAIN_GRACE_SEC = 5

    # Run a command and capture its output.
    #
    # @param argv [Array<String>] executable followed by its arguments
    # @param chdir [String] working directory for the child
    # @param env [Hash{String=>String}] the child's complete environment
    # @param timeout [Numeric] seconds before the process tree is killed
    # @param max_output [Integer] byte cap for each of stdout and stderr
    # @return [Result]
    # @raise [ArgumentError] when argv or env are malformed
    # @raise [UnsafeArgumentError] when a Windows batch file would receive a cmd.exe metacharacter
    # @raise [CommandNotFoundError] when the executable cannot be started
    def self.run(argv, chdir:, env:, timeout: 600, max_output: 204_800)
      check_argv!(argv)
      check_env!(env)
      shown = argv.dup.freeze
      argv = prepare(argv, env) if windows?
      started = clock
      opts = { chdir: chdir, unsetenv_others: true }
      opts[:pgroup] = true unless windows?
      # [cmd, argv0] form: Ruby never hands a one-element command to a shell.
      Open3.popen3(env, [argv[0], argv[0]], *argv[1..], **opts) do |stdin, stdout, stderr, waiter|
        stdin.close
        out_reader = drain(stdout, max_output)
        err_reader = drain(stderr, max_output)
        timed_out = waiter.join(timeout).nil?
        kill_tree(waiter.pid) if timed_out
        status = waiter.value
        deadline = clock + DRAIN_GRACE_SEC
        out, out_cut = finish(out_reader, stdout, deadline)
        err, err_cut = finish(err_reader, stderr, deadline)
        Result.new(argv: shown, exit_code: timed_out ? nil : status.exitstatus, stdout: out, stderr: err,
                   timed_out: timed_out, truncated: out_cut || err_cut, ms: ((clock - started) * 1000).round)
      end
    rescue Errno::ENOENT, Errno::ENOEXEC => e
      raise CommandNotFoundError, "cannot run #{argv.first.inspect}: #{e.message}"
    rescue Errno::EACCES => e
      raise CommandNotFoundError, "permission denied running #{argv.first.inspect}: #{e.message}"
    end

    # A process left running (a project's dev server for Preview): its pid, whether it is alive, the end of its
    # output, and stop, which ends its whole process tree.
    class Background
      KEEP = 16_384

      attr_reader :argv, :pid

      # @param argv [Array<String>]
      # @param waiter [Thread]
      # @param streams [Array<IO>] stdout and stderr
      def initialize(argv, waiter, streams)
        @argv = argv
        @waiter = waiter
        @pid = waiter.pid
        @mutex = Mutex.new
        @tail = String.new(encoding: Encoding::BINARY)
        @readers = streams.map do |io|
          Thread.new do
            while (chunk = io.readpartial(4096))
              @mutex.synchronize do
                combined = @tail + chunk.b
                @tail = combined.bytesize > KEEP ? combined.byteslice(-KEEP, KEEP) : combined
              end
            end
          rescue IOError, SystemCallError
            nil
          end
        end
      end

      # @return [Boolean]
      def alive? = @waiter.alive?

      # @return [String] the last few KB of stdout and stderr together
      def output = @mutex.synchronize { @tail.dup.force_encoding(Encoding::UTF_8).scrub }

      # @return [void]
      def stop
        Exec.kill_tree(@pid, graceful: true) if alive?
        @waiter.join(5)
      end
    end

    # Start a command and leave it running (I3: an argv array, the same checks as run).
    # @param argv [Array<String>]
    # @param chdir [String]
    # @param env [Hash{String=>String}] the child's complete environment
    # @return [Background]
    # @raise [ArgumentError, UnsafeArgumentError, CommandNotFoundError]
    def self.start(argv, chdir:, env:)
      check_argv!(argv)
      check_env!(env)
      shown = argv.dup.freeze
      argv = prepare(argv, env) if windows?
      opts = { chdir: chdir, unsetenv_others: true }
      opts[:pgroup] = true unless windows?
      stdin, stdout, stderr, waiter = Open3.popen3(env, [argv[0], argv[0]], *argv[1..], **opts)
      stdin.close
      Background.new(shown, waiter, [stdout, stderr])
    rescue Errno::ENOENT, Errno::ENOEXEC => e
      raise CommandNotFoundError, "cannot run #{argv.first.inspect}: #{e.message}"
    rescue Errno::EACCES => e
      raise CommandNotFoundError, "permission denied running #{argv.first.inspect}: #{e.message}"
    end

    # @return [Boolean] true on native Windows
    def self.windows?
      RUBY_PLATFORM.match?(/mswin|mingw/)
    end

    # Characters cmd.exe interprets even inside arguments; a batch file never receives them.
    CMD_META = /[&|<>^%"\r\n]/
    BATCH_EXT = /\.(?:cmd|bat)\z/i
    DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD"

    # Find an executable the way Windows does: each PATH entry, each PATHEXT extension.
    # A name with a directory separator is returned as given.
    #
    # @param name [String] e.g. "npx"
    # @param path [String, nil] PATH value
    # @param pathext [String, nil] PATHEXT value (Windows only)
    # @param windows [Boolean]
    # @return [String, nil] the resolved file, or nil when nothing matches
    def self.resolve(name, path:, pathext:, windows: windows?)
      return name if name.include?("/") || name.include?("\\")

      raw_exts = (pathext.nil? || pathext.empty? ? DEFAULT_PATHEXT : pathext).split(";").reject(&:empty?)
      exts = raw_exts.empty? ? DEFAULT_PATHEXT.split(";") : raw_exts
      names = if !windows || (!File.extname(name).empty? && exts.any? { |e| Ascii.same?(e, File.extname(name)) })
                [name]
              elsif !File.extname(name).empty?
                [name, *exts.map { |e| name + e.downcase }]
              else
                exts.map { |e| name + e.downcase }
              end
      dirs = (path || "").split(windows ? ";" : ":").map { |d| d.delete_prefix('"').delete_suffix('"') }.reject(&:empty?)
      dirs.each do |dir|
        names.each do |n|
          candidate = File.join(dir, n)
          return candidate if File.file?(candidate) && (windows || File.executable?(candidate))
        end
      end
      nil
    end

    # Windows: resolve argv[0] through the child's PATH and PATHEXT, and refuse cmd.exe metacharacters
    # in the arguments of a .cmd or .bat file.
    #
    # @param argv [Array<String>]
    # @param env [Hash{String=>String}]
    # @return [Array<String>] argv with argv[0] resolved
    # @raise [CommandNotFoundError, UnsafeArgumentError]
    def self.prepare(argv, env)
      path = env_lookup(env, "PATH")
      pathext = env_lookup(env, "PATHEXT")
      resolved = resolve(argv[0], path: path, pathext: pathext, windows: true)
      raise CommandNotFoundError, "cannot run #{argv[0].inspect}: not found on PATH" unless resolved

      if resolved.match?(BATCH_EXT)
        bad = argv[1..].find { |a| a.match?(CMD_META) }
        if bad
          raise UnsafeArgumentError,
                "refused: argument #{bad.inspect} for #{File.basename(resolved)} contains a cmd.exe metacharacter"
        end
      end
      [resolved, *argv[1..]]
    end

    # @return [String, nil] case-insensitive lookup for Windows env keys
    def self.env_lookup(env, key)
      return env[key] if env.key?(key)

      pair = env.find { |k, _| Ascii.same?(k, key) }
      pair&.last
    end
    private_class_method :env_lookup

    # @param argv [Object]
    # @return [void]
    # @raise [ArgumentError]
    def self.check_argv!(argv)
      raise ArgumentError, "argv: expected non-empty array, got #{argv.class}" unless argv.is_a?(Array) && !argv.empty?

      argv.each_with_index do |arg, i|
        raise ArgumentError, "argv[#{i}]: expected string, got #{arg.class}" unless arg.is_a?(String)
        raise ArgumentError, "argv[#{i}]: contains NUL byte" if arg.include?("\0")
      end
      raise ArgumentError, "argv[0]: empty executable name" if argv[0].empty?
    end
    private_class_method :check_argv!

    # @param env [Object]
    # @return [void]
    # @raise [ArgumentError]
    def self.check_env!(env)
      hint = env.equal?(ENV) ? " (pass ENV.to_h)" : ""
      raise ArgumentError, "env: expected hash, got #{env.class}#{hint}" unless env.is_a?(Hash)

      env.each do |k, v|
        raise ArgumentError, "env: keys and values must be strings (#{k.inspect})" unless k.is_a?(String) && v.is_a?(String)
        raise ArgumentError, "env: key #{k.inspect} contains NUL or '='" if k.include?("\0") || k.include?("=")
        raise ArgumentError, "env: value for #{k.inspect} contains NUL byte" if v.include?("\0")
      end
    end
    private_class_method :check_env!

    # Read an IO to EOF on a thread, keeping at most limit bytes.
    # @param io [IO]
    # @param limit [Integer]
    # @return [Thread] whose value is [String, Boolean truncated]
    def self.drain(io, limit)
      Thread.new do
        buf = String.new(encoding: Encoding::BINARY)
        cut = false
        begin
          loop do
            chunk = io.readpartial(READ_CHUNK)
            room = limit - buf.bytesize
            if chunk.bytesize > room
              buf << chunk.byteslice(0, room) if room.positive?
              cut = true
            else
              buf << chunk
            end
          end
        rescue EOFError, IOError
          nil
        end
        [buf, cut]
      end
    end
    private_class_method :drain

    # Wait for a reader thread; if a grandchild still holds the pipe, close it and move on.
    # @param reader [Thread]
    # @param io [IO]
    # @param deadline [Float]
    # @return [Array(String, Boolean)]
    def self.finish(reader, io, deadline = clock + DRAIN_GRACE_SEC)
      remaining = [deadline - clock, 0].max
      io.close if reader.join(remaining).nil?
      return ["", false] if reader.join(0.5).nil?

      buf, cut = reader.value
      [buf.force_encoding(Encoding::UTF_8).scrub, cut]
    rescue IOError
      ["", false]
    end
    private_class_method :finish

    # Kill a process and its children.
    # @param pid [Integer]
    # @param graceful [Boolean] send SIGTERM first on POSIX before SIGKILL
    # @return [void]
    def self.kill_tree(pid, graceful: false)
      if windows?
        sys = ENV.fetch("SystemRoot", "C:\\Windows")
        taskkill = File.join(sys, "System32", "taskkill.exe")
        kill_env = { "SystemRoot" => sys, "PATH" => File.join(sys, "System32") }
        Open3.popen3(kill_env, [taskkill, taskkill], "/T", "/F", "/PID", pid.to_s, unsetenv_others: true) do |i, o, e, w|
          i.close
          # Drain both pipes concurrently so large process trees never deadlock on full pipe buffers.
          ot = Thread.new { o.read }
          et = Thread.new { e.read }
          if w.join(5).nil?
            o.close
            e.close
          end
          ot.join(1)
          et.join(1)
        end
      elsif graceful
        Process.kill("TERM", -pid)
        5.times do
          sleep 0.1
          Process.kill(0, -pid)
        end
        Process.kill("KILL", -pid)
      else
        Process.kill("KILL", -pid)
      end
    rescue Errno::ESRCH, Errno::ENOENT, Errno::EPERM, Errno::EACCES, IOError
      nil
    end

    # @return [Float] monotonic seconds
    def self.clock
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end
    private_class_method :clock
  end
end
