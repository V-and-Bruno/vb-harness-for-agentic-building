// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import type { IncomingMessage } from "node:http";
import * as https from "node:https";
import { ModelUnavailableError, codeOf } from "../errors.ts";
import { readBytes } from "../model/http.ts";

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

/** @throws ModelUnavailableError */
export type Download = (address: string) => Promise<Buffer>;

/**
 * Get a picture. The caller has checked the address; an answer that points to another one is refused, as it was not.
 * Nothing but the address is sent. Size and total time are limited.
 */
export const download: Download = async (address) => {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const res = await new Promise<IncomingMessage>((done, fail) => { https.get(address, { signal }, done).on("error", fail); });
    if (res.statusCode !== 200) {
      res.destroy();
      throw new ModelUnavailableError(`the picture's server answered ${res.statusCode ?? "nothing"}`);
    }
    return await readBytes(res, MAX_BYTES);
  } catch (error) {
    if (error instanceof ModelUnavailableError) throw error;
    throw new ModelUnavailableError(signal.aborted ? "it took too long" : `the connection failed (${codeOf(error) ?? "connection error"})`, { cause: error });
  }
};
