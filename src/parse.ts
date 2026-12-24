// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "./errors.ts";
import { clip } from "./text.ts";

/** A JSON object whose fields are not yet checked. */
export type Json = Record<string, unknown>;

/** @returns whether value is a plain JSON object (not null, not an array) */
export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @returns value's own field, or fallback when the key is absent (an explicit null stays null) */
export function field(object: Json, key: string, fallback?: unknown): unknown {
  return Object.hasOwn(object, key) ? object[key] : fallback;
}

/** @throws ParseError always, as "path: expected X, got Y" */
export function fail(path: string, expected: string, value: unknown): never {
  throw new ParseError(`${path}: expected ${expected}, got ${show(value)}`);
}

/** @returns value as it is quoted in an error message, at most 60 characters */
export function show(value: unknown): string {
  if (value === undefined) return "nothing";
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${clip(text, 60)}...` : text;
}

/** @throws ParseError unless value is an object */
export function object(value: unknown, path: string): Json {
  return isObject(value) ? value : fail(path, "object", value);
}

/** @throws ParseError unless value is an array */
export function array(value: unknown, path: string): unknown[] {
  return Array.isArray(value) ? value : fail(path, "array", value);
}

/** @throws ParseError unless value is an integer, at least min when given */
export function int(value: unknown, path: string, min?: number): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && (min === undefined || value >= min)) return value;
  return fail(path, min === undefined ? "integer" : `integer >= ${min}`, value);
}

/** @throws ParseError unless value is a string with something other than whitespace in it */
export function str(value: unknown, path: string): string {
  return typeof value === "string" && value.trim() !== "" ? value : fail(path, "non-empty string", value);
}

/** @throws ParseError unless value is true or false */
export function bool(value: unknown, path: string): boolean {
  return typeof value === "boolean" ? value : fail(path, "true or false", value);
}

/** @throws ParseError unless value is one of allowed */
export function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : fail(path, `one of ${allowed.join(", ")}`, value);
}

/** @throws ParseError unless value is an array of strings */
export function strings(value: unknown, path: string): string[] {
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  return fail(path, "array of strings", value);
}

/**
 * Refuse keys that are not in allowed. Keys starting with "_" are comments and ignored.
 * @param path prefix for the message; "" at the top level
 * @throws ParseError
 */
export function knownKeys(object: Json, allowed: readonly string[], path: string): void {
  const extra = Object.keys(object).filter((k) => !allowed.includes(k) && !k.startsWith("_"));
  if (extra.length === 0) return;
  const names = extra.map((k) => join(path, k)).join(", ");
  throw new ParseError(`${names}: ${extra.length === 1 ? "unknown key" : "unknown keys"} (allowed: ${allowed.join(", ")})`);
}

/** @returns "path.key", "path[0]" for a number, or just the key at the top level */
export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path === "" ? key : `${path}.${key}`;
}

/** @returns a Map of an object's own entries, each value parsed; a Map cannot confuse a name with a prototype member */
export function mapOf<T>(value: unknown, path: string, parse: (name: string, raw: unknown) => T): Map<string, T> {
  return new Map(Object.entries(object(value, path)).map(([name, raw]) => [name, parse(name, raw)]));
}

/** @returns the value at a path such as "event.delta.text" */
export function valueAt(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, key) => (isObject(v) && Object.hasOwn(v, key) ? v[key] : undefined), value);
}
