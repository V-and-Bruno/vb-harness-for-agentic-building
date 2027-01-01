// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Results the request asks for, worked out before the code exists. In a trial of eight small builds, every wrong one was
// called done: the agent had tried its code, but compared it with its own formula, or only looked at what it printed. So
// another conversation names a few calls and their results from the request, a second one works out the same results
// without seeing the first, and only those on which both agree count. The harness runs them itself, behind Node's lock.

import { ContextOverflowError, ModelOutputError, ParseError } from "../errors.ts";
import { realpath } from "../fsx.ts";
import type { Runner } from "../gates/runner.ts";
import type { Client } from "../model/client.ts";
import * as parse from "../parse.ts";
import { type Json, isObject } from "../parse.ts";
import { readable } from "../agent/try-code.ts";
import { renderPrompt } from "../prompts.ts";

/** One call and the result it must give. Both come from a model, and are data: the harness writes the code that runs them. */
export interface Example { file: string; name: string; args: unknown[]; expected: unknown }
export interface Mismatch { example: Example; got: string }
export interface Tried { matched: number; mismatches: Mismatch[]; /** why none could be tried */ skipped: string | null }

/** In a task's folder: the results that did not match when its work was taken. */
export const OPEN_EXAMPLES = "open-examples.json";
const MAX_EXAMPLES = 6;
const MAX_VALUE_CHARS = 2000;
const TIMEOUT_SEC = 20;
const NAME = /^[A-Za-z_$][\w$]{0,79}$/;
/** In front of the results, as the project's own code may print too. */
const MARK = "harness-examples:";
const CODE_FILE = /\.[cm]?[jt]s$/i;
const TEST_FILE = /(?:^|[/.])(?:test|tests|spec|__tests__)[/.]/i;

const TEXT = { type: "string" };
// "how" stands before the result: a model that answers without thinking first gets a place to work it out.
const SCHEMA: Json = { type: "object", required: ["examples"], properties: { examples: { type: "array", items: { type: "object",
  required: ["file", "name", "args", "how", "expected"], properties: { file: TEXT, name: TEXT, args: TEXT, how: TEXT, expected: TEXT } } } } };
const AGAIN_SCHEMA: Json = { type: "object", required: ["results"], properties: { results: { type: "array", items: { type: "object",
  required: ["id", "how", "expected"], properties: { id: { type: "integer" }, how: TEXT, expected: TEXT } } } } };

/** @returns the files of a task whose functions Node can call */
export function callable(files: readonly string[]): string[] {
  return files.filter((f) => CODE_FILE.test(f) && !/\.d\.[cm]?ts$/i.test(f) && !TEST_FILE.test(f));
}

/** A value a model wrote as JSON text. Plain text that is not JSON is meant as text. */
function valueOf(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  if (raw.trim() === "undefined") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** One text for equal values: the order of keys does not matter, the kind of value does (22.5 is not "22.5"). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v)) ?? "null";
}

/** @throws ParseError. An example that names another file, or is not a plain call, is left out */
export function parseExamples(raw: unknown, files: readonly string[]): Example[] {
  const list = parse.array(parse.object(raw, "reply")["examples"], "examples").map((e, i): Example | null => {
    const h = parse.object(e, `examples[${i}]`);
    const file = parse.str(h["file"], `examples[${i}].file`).replace(/^\.\//, "");
    const name = parse.str(h["name"], `examples[${i}].name`);
    const args = valueOf(h["args"]);
    if (!("expected" in h)) throw new ParseError(`examples[${i}].expected: missing`);
    const expected = valueOf(h["expected"]);
    if (!files.includes(file) || !NAME.test(name) || !Array.isArray(args) || canonical([args, expected]).length > MAX_VALUE_CHARS) return null;
    return { file, name, args, expected };
  });
  const seen = new Set<string>();
  return list.filter((e): e is Example => {
    const key = e === null ? "" : callText(e);
    return e !== null && !seen.has(key) && seen.add(key) !== undefined;
  }).slice(0, MAX_EXAMPLES);
}

/** @returns the call as people write it, for prompts and reports */
export function callText(e: Example): string {
  return `${e.name}(${e.args.map(canonical).join(", ")}) in ${e.file}`;
}

/** @returns one line for each example */
export function exampleLines(examples: readonly Example[]): string {
  return examples.map((e) => `- ${callText(e)} must give ${canonical(e.expected)}`).join("\n");
}

export interface DeriveOptions { client: Client; label: string; request: string; task: string; /** the code as it is now, fenced */ code: string; files: readonly string[] }

/** @returns the examples on which two separate readings of the request agree; none when a model cannot give them. */
export async function deriveExamples(o: DeriveOptions): Promise<{ examples: Example[]; disagreed: number }> {
  const { client, label, request, task, code, files } = o;
  const shown = { request, task, code };
  try {
    const first = (await client.complete("tester", { system: renderPrompt("examples_system", { files: files.join(", "), most: MAX_EXAMPLES }), user: renderPrompt("examples_user", { ...shown, calls: null }) },
      { label: `${label}.examples`, schema: SCHEMA, parser: (raw) => parseExamples(raw, files) })).value;
    if (first.length === 0) return { examples: [], disagreed: 0 };
    const calls = first.map((e, i) => `${i + 1}. ${callText(e)}`).join("\n");
    const again = (await client.complete("tester", { system: renderPrompt("examples_again_system"), user: renderPrompt("examples_user", { ...shown, calls }) },
      { label: `${label}.examples-again`, schema: AGAIN_SCHEMA, parser: parseAgain })).value;
    const examples = first.filter((e, i) => again.has(i + 1) && canonical(again.get(i + 1)) === canonical(e.expected));
    return { examples, disagreed: first.length - examples.length };
  } catch (error) {
    // Examples are a help: a model that cannot give them costs the task nothing.
    if (error instanceof ModelOutputError || error instanceof ContextOverflowError) return { examples: [], disagreed: 0 };
    throw error;
  }
}

function parseAgain(raw: unknown): Map<number, unknown> {
  return new Map(parse.array(parse.object(raw, "reply")["results"], "results").map((r, i) => {
    const h = parse.object(r, `results[${i}]`);
    return [parse.int(h["id"], `results[${i}].id`), valueOf(h["expected"])] as const;
  }));
}

/** The module that makes the calls. Everything a model wrote enters it as JSON text. */
function moduleFor(examples: readonly Example[]): string {
  const files = [...new Set(examples.map((e) => e.file))];
  return [
    ...files.map((f, i) => `import * as m${i} from ${JSON.stringify(`./${f}`)};`),
    `const modules = [${files.map((_f, i) => `m${i}`).join(", ")}];`,
    `const calls = ${JSON.stringify(examples.map((e) => ({ module: files.indexOf(e.file), name: e.name, args: e.args })))};`,
    'const plain = (v) => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" || (typeof x === "number" && !Number.isFinite(x)) ? String(x) : x)) ?? "null");',
    "const results = [];",
    "for (const c of calls) {",
    "  const fn = modules[c.module][c.name] ?? modules[c.module].default?.[c.name];",
    '  if (typeof fn !== "function") { results.push({ missing: true }); continue; }',
    "  try { results.push({ got: plain(await fn(...c.args)) }); } catch (error) { results.push({ threw: String(error).slice(0, 200) }); }",
    "}",
    `console.log("\\n" + ${JSON.stringify(MARK)} + JSON.stringify(results));`,
  ].join("\n");
}

/**
 * Make the calls and compare. A function the request names must be there; any other that is missing was the example's guess.
 * Code that cannot be loaded by Node alone (a framework's imports) is not the task's mistake: nothing was tried then.
 */
export async function tryExamples(o: { runner: Runner; root: string; examples: readonly Example[]; protectedPaths: readonly string[]; request: string }): Promise<Tried> {
  const none = (skipped: string): Tried => ({ matched: 0, mismatches: [], skipped });
  const grants = readable(o.root, o.protectedPaths);
  if (grants === null) return none("too many files to open one by one");
  const r = await o.runner.runLocked(realpath(o.root), moduleFor(o.examples), grants, TIMEOUT_SEC);
  const line = r.output.split(/\r?\n/).filter((l) => l.startsWith(MARK)).at(-1);
  if (line === undefined) return none(r.timedOut ? `no result after ${TIMEOUT_SEC} seconds` : `the code could not be loaded: ${/^\w*Error.*$/m.exec(r.output)?.[0]?.slice(0, 160) ?? "no output"}`);
  const results = readResults(line.slice(MARK.length));
  if (results.length !== o.examples.length) return none("the results could not be read");
  const mismatches: Mismatch[] = [];
  let matched = 0;
  o.examples.forEach((example, i) => {
    const result = results[i] ?? {};
    if (result["missing"] === true) {
      if (o.request.includes(example.name)) mismatches.push({ example, got: `nothing: ${example.file} exports no function ${example.name}` });
    } else if (typeof result["threw"] === "string") mismatches.push({ example, got: `an error: ${result["threw"]}` });
    else if (canonical(result["got"]) === canonical(example.expected)) matched += 1;
    else mismatches.push({ example, got: canonical(result["got"]).slice(0, 300) });
  });
  return { matched, mismatches, skipped: matched + mismatches.length === 0 ? "the functions are not there" : null };
}

function readResults(text: string): Json[] {
  try {
    return parse.array(JSON.parse(text), "results").map((r) => parse.object(r, "result"));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ParseError) return [];
    throw error;
  }
}

/** @returns one line for each example the code does not match */
export function mismatchLines(mismatches: readonly Mismatch[]): string {
  return mismatches.map(({ example, got }) => `- ${callText(example)} must give ${canonical(example.expected)}, but gives ${got}`).join("\n");
}
