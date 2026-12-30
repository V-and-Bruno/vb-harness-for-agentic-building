// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import type { Profile } from "./profiles.ts";

/** Where a model runs: on this computer, on another one in the user's own network, or online. */
export type Place = "here" | "network" | "online";

const HERE = new Set(["127.0.0.1", "localhost", "[::1]"]);
const OWN_ADDRESS = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|\[f[cd][0-9a-f]{2}:|\[fe80:)/i;
const OWN_NAME = /^[^.]+$|\.local$/i;
/** A server on this computer can pass a request on to its maker's cloud. It then says so at the end of the model's name. */
const PASSED_ON = /(?:^|[-:/_])cloud$/i;

/** What is not surely nearer counts as online: an assistant is signed in to a service, so it is online too. */
export function placeOf(profile: Pick<Profile, "baseUrl">, model: string): Place {
  if (profile.baseUrl.startsWith("tool:") || PASSED_ON.test(model)) return "online";
  return placeOfHost(new URL(profile.baseUrl).hostname);
}

/** @param hostname as URL gives it */
export function placeOfHost(hostname: string): Place {
  if (HERE.has(hostname)) return "here";
  const isAddress = /^[\d.]+$|^\[/.test(hostname);
  return (isAddress ? OWN_ADDRESS : OWN_NAME).test(hostname) ? "network" : "online";
}
