// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { Role } from "../model/profiles.ts";

/** A try after an agent stopped. */
export interface Rung {
  /** for events and the report */
  name: string;
  /** the model role that takes the try */
  role: Role;
  /** run the task's checks first and give the agent their verdict */
  checks: boolean;
  /** the part of agent.maxSteps it gets */
  share: number;
}

const FRESH: Rung = { name: "fresh start", role: "implementer", checks: false, share: 1 };
const NARROW: Rung = { name: "narrower task", role: "implementer", checks: true, share: 0.5 };
const STRONGER: Rung = { name: "stronger model", role: "rescuer", checks: true, share: 1 };

/**
 * The tries a task gets after its agent stops without finishing. Trying again the same way mostly fails the same way, so
 * each rung changes something: a clean conversation, then a smaller job with the checks' current verdict, then a
 * stronger model when one is configured. When the ladder runs out the task blocks.
 */
export class Ladder {
  /** the names of the rungs taken so far */
  readonly used: string[] = [];
  readonly #rungs: Rung[];

  /**
   * @param max agent.maxRecoveries
   * @param stronger whether the rescuer role is a different profile from the implementer
   */
  constructor(max: number, stronger: boolean) {
    this.#rungs = (max === 2 && stronger ? [FRESH, STRONGER] : [FRESH, NARROW, ...(stronger ? [STRONGER] : [])]).slice(0, max);
  }

  /** @returns the next try, or null when none is left */
  next(): Rung | null {
    const rung = this.#rungs.shift() ?? null;
    if (rung !== null) this.used.push(rung.name);
    return rung;
  }
}
