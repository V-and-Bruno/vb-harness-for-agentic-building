// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Deterministic canary-marker helpers for Extreme careful mode (zero dependencies, zero model calls).
// Seed unique markers into fields restricted to higher roles, probe routes per role on a disposable local copy
// with outside network blocked, and flag any marker reaching a role forbidden by the access rules.

export type RoleName = "guest" | "employee" | "admin";

export interface CanaryRecord {
  table: string;
  field: string;
  marker: string;
  allowedRoles: readonly RoleName[];
}

export interface CanaryLeak {
  role: RoleName;
  route: string;
  table: string;
  field: string;
  marker: string;
  status: number;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Create a unique marker token tied to a table and field name. */
export function makeCanary(prefix: string, table: string, field: string, allowedRoles: readonly RoleName[], email = false): CanaryRecord {
  const safe = `${prefix}_${table}_${field}`.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
  return {
    table,
    field,
    marker: email ? `${safe.toLowerCase()}@canary.invalid` : safe,
    allowedRoles,
  };
}

/** Check one HTTP response body for any canary marker forbidden to the requesting role. */
export function findCanaryLeaks(
  canaries: readonly CanaryRecord[],
  role: RoleName,
  route: string,
  status: number,
  body: string,
): CanaryLeak[] {
  if (status >= 400 || body.length === 0) return [];
  const leaks: CanaryLeak[] = [];
  for (const c of canaries) {
    if (c.allowedRoles.includes(role)) continue;
    if (body.includes(c.marker)) {
      leaks.push({ role, route, table: c.table, field: c.field, marker: c.marker, status });
    }
  }
  return leaks;
}

/** Wrap fetch so only loopback addresses (localhost, 127.0.0.1, [::1]) can be requested during canary probing. */
export function createLoopbackFetch(baseFetch: typeof fetch): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      throw new Error(`Blocked outside network call during canary probe: ${url.hostname}`);
    }
    return baseFetch(input, init);
  };
}
