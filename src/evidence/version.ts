// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join } from "../fsx.ts";
import { type Json, isObject } from "../parse.ts";

/**
 * Which version of the stack's framework the code uses. known is false when no major version is established;
 * version-dependent claims then cannot be verified.
 */
export interface Framework {
  known: boolean;
  /** display name */
  name: string;
  /** the npm package holding the version */
  package: string;
  declared: string | null;
  installed: string | null;
  major: number | null;
  source: string;
  notes: string[];
}

/** @returns the line every review prompt carries, uncertainty included */
export function frameworkLine(f: Framework): string {
  if (!f.known && f.declared === null && f.source === "package.json") return `Framework: no ${f.name} (no ${f.package} dependency found)`;
  if (!f.known) return `Framework: ${f.name}, version UNKNOWN (${f.notes.length === 0 ? "not established" : f.notes.join("; ")})`;
  return `Framework: ${f.name} ${f.installed ?? `${f.major}.x`} (from ${f.source}${f.declared === null ? "" : `, declared ${f.declared}`})`;
}

const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const VERSION = String.raw`(\d+\.\d+\.\d+)`;

/** @returns the x.y.z a lockfile resolves the package to, or null */
export function lockedVersion(file: string, text: string, pkg: string): string | null {
  const name = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = (pattern: string, flags = ""): string | null => new RegExp(pattern, flags).exec(text)?.[1] ?? null;
  switch (file) {
    case "package-lock.json": return fromPackageLock(json(text), pkg);
    case "pnpm-lock.yaml":
      return match(String.raw`^\s+['"]?${name}['"]?:\s*\n\s+specifier:[^\n]*\n\s+version:\s*'?${VERSION}`, "m") ?? match(String.raw`\n\s+['"]?/?${name}@${VERSION}`);
    case "yarn.lock": return match(String.raw`^(?:"?${name}@[^\n"]*"?(?:,\s*"?${name}@[^\n"]*"?)*):\n\s+version:?\s+"?${VERSION}`, "m");
    case "bun.lock": {
      const packages = json(text.replace(/,(\s*[}\]])/g, "$1"))["packages"];
      const entry = isObject(packages) ? packages[pkg] : null;
      return new RegExp(`^${name}@${VERSION}`).exec(Array.isArray(entry) ? String(entry[0]) : "")?.[1] ?? null;
    }
    default: return match(`${name}@${VERSION}`);
  }
}

function json(text: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

// Hoisted or nested "packages" (v2, v3), then nested "dependencies" (v1, v2).
function fromPackageLock(lock: Json, pkg: string): string | null {
  const version = (entry: unknown): string | null => (isObject(entry) && typeof entry["version"] === "string" ? entry["version"] : null);
  const packages = isObject(lock["packages"]) ? lock["packages"] : {};
  const direct = version(packages[`node_modules/${pkg}`]) ?? version(isObject(lock["dependencies"]) ? lock["dependencies"][pkg] : null);
  if (direct !== null) return direct;
  for (const [path, entry] of Object.entries(packages)) if (path.endsWith(`/node_modules/${pkg}`) && version(entry) !== null) return version(entry);
  const nested = (deps: unknown): string | null => {
    for (const [name, info] of Object.entries(isObject(deps) ? deps : {})) {
      const found = (name === pkg ? version(info) : null) ?? (isObject(info) ? nested(info["dependencies"]) : null);
      if (found !== null) return found;
    }
    return null;
  };
  return nested(lock["dependencies"]);
}

/** @returns the major version a semver range pins, or null when it allows more than one */
export function majorOfRange(range: string | null): number | null {
  const r = (range ?? "").trim();
  const one = /^[~^=v]?\s*(\d+)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.exec(r);
  if (one) return Number(one[1]);
  const span = /^>=\s*(\d+)\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\s*<\s*(\d+)/.exec(r);
  return span && Number(span[2]) === Number(span[1]) + 1 ? Number(span[1]) : null;
}

/** Read the framework's version from the repository: the lockfile first, then package.json's range. */
export function detectFramework(root: string, name: string, pkg: string): Framework {
  const notes: string[] = [];
  let manifest: Json | null = null;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
    manifest = isObject(value) ? value : null;
  } catch (error) {
    notes.push(error instanceof SyntaxError ? "package.json unreadable" : "no package.json");
  }
  const kinds = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].map((k) => manifest?.[k]);
  const declared = kinds.map((d) => (isObject(d) ? d[pkg] : null)).find((v): v is string => typeof v === "string") ?? null;
  const base: Framework = { known: false, name, package: pkg, declared, installed: null, major: null, source: "package.json", notes };
  if (manifest !== null && declared === null) return { ...base, notes: [`${pkg} is not a dependency`] };
  for (const file of LOCKFILES) {
    let text: string;
    try {
      text = fs.readFileSync(join(root, file), file === "bun.lockb" ? "latin1" : "utf8");
    } catch {
      continue;
    }
    const installed = lockedVersion(file, text, pkg);
    if (installed !== null) return { ...base, known: true, installed, major: Number.parseInt(installed, 10), source: file };
  }
  const major = majorOfRange(declared);
  if (major !== null) return { ...base, known: true, major, source: "package.json (range)", notes: [...notes, "no lockfile: exact version unknown"] };
  return { ...base, notes: [...notes, declared === null ? "version not found" : `range "${declared}" does not pin a major version`] };
}
