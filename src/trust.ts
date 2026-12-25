// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "./errors.ts";
import { isFile, join, readJson, writeJson } from "./fsx.ts";
import { type Place, placeOf } from "./model/place.ts";
import type { Profile } from "./model/profiles.ts";
import * as parse from "./parse.ts";

/** What the user ticked: one model of a provider, or all of them (`model` null). */
export interface Trusted { profile: string; model: string | null }
/** With what it was when the user ticked it: a provider that moved, or a model that runs elsewhere, is not trusted any more. */
interface Entry extends Trusted { at: string; place: Place; off?: boolean }

const PLACES: readonly Place[] = ["here", "network", "online"];

/**
 * The models that may read the Taskmaster page in any chat and change it without asking each time. Only the app's page
 * can change trust, and default-trusted assistants (declared in assistants.json) can still be unticked here.
 */
export class TrustList {
  readonly #file: string;

  constructor(home: string) { this.#file = join(home, "taskmaster", "trusted.json"); }

  /** @param model the model that really answers, never "auto" */
  has(profile: Profile, model: string, defaultOn = false): boolean {
    const place = placeOf(profile, model);
    const matches = this.#entries().filter((e) => isStill(e, profile) && e.place === place && (e.model === model || e.model === null));
    const exact = matches.find((e) => e.model === model);
    const chosen = exact ?? matches[0];
    return chosen === undefined ? defaultOn : chosen.off !== true;
  }

  /** @returns what is ticked and still holds */
  list(profiles: ReadonlyMap<string, Profile>, defaults: readonly Trusted[] = []): Trusted[] {
    const entries = this.#entries();
    const explicit = entries.flatMap((e) => {
      if (e.off === true) return [];
      const profile = profiles.get(e.profile);
      return profile !== undefined && isStill(e, profile) ? [{ profile: e.profile, model: e.model }] : [];
    });
    const out = [...explicit];
    for (const d of defaults) {
      const profile = profiles.get(d.profile);
      if (profile === undefined) continue;
      const blocked = entries.some((e) => e.off === true && isStill(e, profile) && (e.model === d.model || e.model === null));
      if (!blocked && !out.some((o) => o.profile === d.profile && o.model === d.model)) out.push(d);
    }
    return out;
  }

  /**
   * @param on ticked or not. A provider that is ticked or not takes its single models along.
   * @param told the user was told that the page is sent to another computer, or online
   * @throws ParseError when they were not
   */
  set(profile: Profile, model: string | null, on: boolean, told: boolean, defaultOn = false): void {
    const place = placeOf(profile, model ?? "");
    if (on && place !== "here" && !told) throw new ParseError("your Taskmaster page would leave this computer: confirm that first");
    const rest = this.#entries().filter((e) => e.profile !== profile.name || (model !== null && e.model !== model));
    writeJson(this.#file, on ? [...rest, { profile: profile.name, model, at: profile.baseUrl, place }]
      : defaultOn ? [...rest, { profile: profile.name, model, at: profile.baseUrl, place, off: true }] : rest);
  }

  // A file that is not valid trusts nobody.
  #entries(): Entry[] {
    if (!isFile(this.#file)) return [];
    try {
      return parse.array(readJson(this.#file), "trusted").flatMap((raw, i): Entry[] => {
        const e = parse.object(raw, `trusted[${i}]`);
        const place = PLACES.find((p) => p === e["place"]);
        return place === undefined ? [] : [{ profile: parse.str(e["profile"], "profile"), model: e["model"] === null ? null : parse.str(e["model"], "model"), at: parse.str(e["at"], "at"), place, ...(e["off"] === true ? { off: true } : {}) }];
      });
    } catch {
      return [];
    }
  }
}

const isStill = (e: Entry, profile: Profile): boolean => e.profile === profile.name && e.at === profile.baseUrl;
