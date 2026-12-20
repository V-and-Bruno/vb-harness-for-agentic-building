# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

require_relative "../state/notes"

module Harness
  module Agent
    # The user's side of a running agent: their notes reach the agent between turns (#inbox), and an agent's
    # question waits for their answer (#ask). Which notes the agent has seen is kept in run.json ("notesRead"), so
    # a note reaches the agent once, across tasks and after a resume.
    class Mailbox
      POLL = 1.0

      # @param store [State::RunStore]
      # @param events [State::Events]
      # @param task_id [String]
      # @param timeout [Integer] seconds a question waits; 0 makes #ask unavailable
      # @param sleeper [#call]
      def initialize(store:, events:, task_id:, timeout:, sleeper: ->(s) { sleep(s) })
        @store = store
        @events = events
        @task_id = task_id
        @timeout = timeout
        @sleeper = sleeper
        @notes = State::Notes.new(store.dir)
      end

      # @return [Proc, nil] the ask callback for the toolbox, or nil when asking is turned off
      def asker
        @timeout.positive? ? method(:ask).to_proc : nil
      end

      # Zero-arg callable inbox that also supports peek/commit so Session advances notesRead only after completion succeeds.
      class Inbox
        # @param mailbox [Mailbox]
        def initialize(mailbox)
          @mailbox = mailbox
        end

        # @return [Array<String>] unread note texts, immediately marked as read
        def call = @mailbox.fresh

        # @return [Array<Hash>] unread note records without advancing notesRead
        def peek = @mailbox.peek

        # @param notes [Array<Hash>] notes previously returned by #peek
        # @return [void]
        def commit(notes) = @mailbox.commit(notes)
      end

      # @return [Inbox] the inbox callback for the session
      def inbox
        Inbox.new(self)
      end

      # Unread notes without advancing notesRead.
      # @return [Array<Hash>]
      def peek
        @notes.read(after: read_upto)
      end

      # Mark previously peeked notes as seen and record their events.
      # @param notes [Array<Hash>]
      # @param answering [String, nil] pending question text when the notes answer #ask
      # @return [void]
      def commit(notes, answering: nil)
        return if notes.empty?

        @store.update_run({ "notesRead" => notes.last["seq"] })
        prefix = answering ? "[answers agent question] " : ""
        notes.each do |n|
          @events.emit(stage: "task.implement", kind: "accepted", task: @task_id, subject: "note from the user",
                       detail: "#{prefix}#{n['text']}"[0, 300])
        end
      end

      # Notes the agent has not seen yet, marked as seen.
      # @return [Array<String>]
      def fresh
        notes = peek
        return [] if notes.empty?

        commit(notes)
        notes.map { |n| n["text"] }
      end

      # Put the agent's question to the user and wait for a note. The question is in run.json ("agentQuestion")
      # and in the events while it waits.
      # @param question [String]
      # @return [String] the answer, or what to do without one
      def ask(question)
        @store.update_run({ "agentQuestion" => { "task" => @task_id, "text" => question } })
        @events.emit(stage: "task.implement", kind: "question", task: @task_id, subject: "agent question", detail: question[0, 300])
        waited = 0.0
        while waited < @timeout
          notes = peek
          unless notes.empty?
            commit(notes, answering: question)
            return "The user answered: #{notes.map { |n| n['text'] }.join("\n")}"
          end

          @sleeper.call(POLL)
          waited += POLL
        end
        wait = @timeout < 120 ? "#{@timeout} seconds" : "#{(@timeout / 60.0).round} minutes"
        @events.emit(stage: "task.implement", kind: "skipped", task: @task_id, subject: "agent question timed out",
                     detail: "no answer within #{wait}: #{question[0, 200]}")
        "No answer came within #{wait}. Decide yourself, carefully, and say in finish what you assumed."
      ensure
        @store.update_run({ "agentQuestion" => nil })
      end

      private

      # @return [Integer]
      def read_upto = @store.read_run["notesRead"].to_i
    end
  end
end
