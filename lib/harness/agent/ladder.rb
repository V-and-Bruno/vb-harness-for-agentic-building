# frozen_string_literal: true
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC

module Harness
  module Agent
    # The tries a task gets after its agent stops without finishing. Trying again the same way mostly fails the same
    # way, so each rung changes something: a clean conversation, then a smaller job with the checks' current verdict,
    # then a stronger model when one is configured. The ladder is short on purpose: when it runs out the task blocks.
    class Ladder
      # name: for events and the report; role: the model role that takes the try; checks: run the task's checks first
      # and give the agent their verdict; share: the part of agent.maxSteps it gets.
      Rung = Data.define(:name, :role, :checks, :share)

      FRESH = Rung.new(name: "fresh start", role: :implementer, checks: false, share: 1.0)
      NARROW = Rung.new(name: "narrower task", role: :implementer, checks: true, share: 0.5)
      STRONGER = Rung.new(name: "stronger model", role: :rescuer, checks: true, share: 1.0)

      # @return [Array<String>] the names of the rungs taken so far
      attr_reader :used

      # @param max [Integer] agent.maxRecoveries
      # @param stronger [Boolean] whether the rescuer role is a different profile from the implementer
      # @param touched [Boolean] whether the prior attempt already touched files (runs checks on FRESH)
      def initialize(max:, stronger:, touched: false)
        @touched = touched
        base = if max == 2 && stronger then [FRESH, STRONGER]
               else [FRESH, NARROW, *(stronger ? [STRONGER] : [])]
               end
        @rungs = base.first(max)
        @used = []
      end

      # @param touched [Boolean, nil] override whether prior attempt touched files
      # @return [Rung, nil] the next try, or nil when none is left
      def next(touched: nil)
        rung = @rungs.shift
        return nil unless rung

        use_checks = touched.nil? ? @touched : touched
        rung = rung.with(checks: true) if rung == FRESH && use_checks
        @used << rung.name
        rung
      end
    end
  end
end
