// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import * as os from "node:os";
import { ConfigError } from "../errors.ts";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_DEVICES = 8;
export const SESSION_COOKIE = "harness_session";

/** What the computer's own banner shows; never sent to a device on the network. */
export interface LanView { on: boolean; ip: string; url: string; code: string; codeSecondsLeft: number; locked: boolean; devices: number; interfaces: string[] }

/** @returns whether ip is a dotted IPv4 address in 10/8, 172.16/12 or 192.168/16 */
export function isPrivateIpv4(ip: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)?.slice(1).map(Number);
  if (parts === undefined || parts.some((p) => p > 255)) return false;
  const [a = 0, b = 0] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Android does not let apps list the network addresses: there the user names the address (--lan <address>).
function ownAddresses(): string[] {
  try {
    return Object.values(os.networkInterfaces()).flatMap((n) => n ?? []).map((n) => n.address);
  } catch {
    return [];
  }
}

/** @returns this computer's private IPv4 addresses */
export function privateAddresses(all: readonly string[] = ownAddresses()): string[] {
  return [...new Set(all.filter(isPrivateIpv4))];
}

export const NO_ADDRESS = "this computer has no private network address (10.x, 172.16-31.x or 192.168.x)";

const newCode = (): string => String(randomInt(1_000_000)).padStart(6, "0");

/** @returns whether two secrets are equal, without telling by the time it takes how much of them matched */
export function sameSecret(given: unknown, secret: string): boolean {
  if (typeof given !== "string") return false;
  const [a, b] = [Buffer.from(given), Buffer.from(secret)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * LAN mode (I15): the app can also listen on this computer's private network address, so a phone on the same home network
 * can use it. Off unless started, and never saved. A device pairs once with a short code shown on the computer; the code
 * expires, and wrong codes lock pairing until the computer makes a new one. A paired device holds a random session cookie
 * for this run of the app only.
 */
export class Lan {
  readonly ip: string;
  port: number;
  readonly #now: () => number;
  readonly #sessions = new Set<string>();
  #on = true;
  #code = newCode();
  #expires: number;
  #failures = 0;

  /** @throws ConfigError when ip is not a private IPv4 address: never every interface, a public address or loopback */
  constructor(ip: string, port: number, now: () => number = () => performance.now()) {
    if (!isPrivateIpv4(ip)) throw new ConfigError(`LAN mode needs a private network address (10.x, 172.16-31.x or 192.168.x), not ${JSON.stringify(ip.slice(0, 40))}`);
    this.ip = ip;
    this.port = port;
    this.#now = now;
    this.#expires = now() + CODE_TTL_MS;
  }

  get on(): boolean { return this.#on; }
  get host(): string { return `${this.ip}:${this.port}`; }

  /** A fresh code; it also lifts the lock after too many wrong ones. */
  renewCode(): string {
    this.#code = newCode();
    this.#expires = this.#now() + CODE_TTL_MS;
    this.#failures = 0;
    return this.#code;
  }

  /** @returns a session id for the cookie. @throws ConfigError for a wrong, expired or locked code, or too many devices */
  pair(given: unknown): string {
    if (!this.#on) throw new ConfigError("LAN mode is off");
    if (this.#failures >= MAX_FAILURES) throw new ConfigError("too many wrong codes: make a new code on the computer");
    if (this.#now() > this.#expires) throw new ConfigError("the code expired: make a new one on the computer");
    if (this.#sessions.size >= MAX_DEVICES) throw new ConfigError(`${MAX_DEVICES} devices are paired already`);
    if (!sameSecret(given, this.#code)) {
      this.#failures += 1;
      throw new ConfigError(`wrong code (${MAX_FAILURES - this.#failures} tries left)`);
    }
    this.renewCode(); // one code pairs one device
    const id = randomBytes(32).toString("hex");
    this.#sessions.add(id);
    return id;
  }

  /** @returns whether a Cookie header carries a session paired in this run of the app */
  isPaired(cookies: string | undefined): boolean {
    const id = (cookies ?? "").split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
    return this.#on && id !== undefined && this.#sessions.has(id);
  }

  /** Stop sharing: no new pairing, and every device is signed out. */
  stop(): void {
    this.#on = false;
    this.#sessions.clear();
  }

  view(): LanView {
    return { on: this.#on, ip: this.ip, url: `http://${this.host}/`, code: this.#code, codeSecondsLeft: Math.max(0, Math.ceil((this.#expires - this.#now()) / 1000)),
      locked: this.#failures >= MAX_FAILURES, devices: this.#sessions.size, interfaces: privateAddresses() };
  }
}
