// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { slash } from "../fsx.ts";
import { type Diagnostic, type ParserName, diagnosticKey } from "./gate.ts";

const FALLBACK_LINES = 60;
/** Terminal colour codes: tools colour the very words the patterns look for. */
export const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

const TEST_FILE = String.raw`(?<file>.+?\.(?:test|spec)\.[cm]?[jt]sx?)`;
const AT = String.raw`(?<file>.+?):(?<line>\d+):(?<col>\d+)`;
// "src/a.ts(3,5): error TS2322: msg" (tsc) and "src/a.astro:3:5 - error ts(2322): msg" (pretty)
const TSC = new RegExp(String.raw`^\s*(?<file>(?:[A-Za-z]:)?[^\s:][^:]*?)(?:\((?<line>\d+),(?<col>\d+)\)|:(?<line2>\d+):(?<col2>\d+))\s*[:-]\s*` +
  String.raw`(?<sev>error|warning|hint)\s+(?<code>TS\d+|ts\(\d+\))?:?\s*(?<msg>.+)$`);
// eslint "stylish": a file line, then "  3:5  error  message  rule-id"
const ESLINT_ROW = /^\s+(?<line>\d+):(?<col>\d+)\s+(?<sev>error|warning)\s+(?<msg>.+?)(?:\s{2,}(?<code>[@\w/-]+))?\s*$/;
const ESLINT_FILE = /^(?:[A-Za-z]:[\\/]|[/.~]|\S*[\\/]\S+|\S+\.[A-Za-z0-9]{1,8})$/;
// " FAIL  |project| tests/unit/x.test.ts > suite > case 12ms"
const VITEST = new RegExp(String.raw`^\s*(?:FAIL|×|✗)\s+(?:\|[^|]+\|\s+)?${TEST_FILE}(?:\s*(?:>|\[)\s*(?<name>.+?))?(?:\s+\d+(?:\.\d+)?\s?(?:ms|s))?\s*$`);
// "  1) [chromium] › tests/e2e/a.spec.ts:12:5 › page loads"
const PLAYWRIGHT = new RegExp(String.raw`^\s*\d+\)\s+(?:\[[^\]]+\]\s+[›>]\s+)?${AT}\s+[›>]\s+(?<name>.+?)\s*$`);
const JEST_FILE = new RegExp(String.raw`^\s*FAIL\s+${TEST_FILE}\s*$`);
const JEST_CASE = /^\s*●\s+(?<name>.+?)\s*$/;
const ASSERTION = /^\s*(?:→\s*|AssertionError:|Error:|TypeError:|ReferenceError:|Expected:|Received:|Timeout\b|expected\b)/;
const MINITEST = /^\s*(?<name>\S+#\S+)\s+\[(?<file>.+?):(?<line>\d+)\]:\s*$/;
const RSPEC = /^\s*rspec\s+(?<file>.+?_spec\.rb):(?<line>\d+)\s+#\s+(?<msg>.+?)\s*$/;
const PYTEST = /^\s*FAILED\s+(?<file>.+?\.py)::(?<name>\S+)(?:\s+-\s+(?<msg>.+))?\s*$/;
const GO_FAIL = /^\s*---\s+FAIL:\s+(?<name>\S+)/;
const GO_AT = /^\s+(?<file>[^\s:]+\.go):(?<line>\d+):\s*(?<msg>.+?)\s*$/;
const CARGO_ERROR = /^(?<sev>error|warning)(?:\[(?<code>[A-Z]\d+)\])?:\s+(?<msg>.+?)\s*$/;
const CARGO_AT = new RegExp(String.raw`^\s*-->\s+${AT}\s*$`);
const CARGO_TEST = /^test\s+(?<name>\S+)\s+\.\.\.\s+FAILED\s*$/;
const RUBOCOP = new RegExp(String.raw`^\s*${AT}:\s+(?<sev>[CWERF]):\s+(?:(?<code>[\w/]+):\s+)?(?<msg>.+?)\s*$`);
const RUFF = new RegExp(String.raw`^\s*${AT}:\s+(?<code>[A-Z]+\d+)\s+(?:\[\*\]\s+)?(?<msg>.+?)\s*$`);
const MYPY = /^\s*(?<file>.+?):(?<line>\d+)(?::(?<col>\d+))?:\s+(?<sev>error|warning|note):\s+(?<msg>.+?)(?:\s+\[(?<code>[^\]]+)\])?\s*$/;
const PYRIGHT = new RegExp(String.raw`^\s*${AT}\s+-\s+(?<sev>error|warning|information):\s+(?<msg>.+?)(?:\s+\((?<code>report\w+)\))?\s*$`);

type Groups = Record<string, string | undefined>;
type Parser = (lines: readonly string[], rel: (path: string) => string) => Diagnostic[];

const PARSER_OF: Record<ParserName, Parser> = {
  tsc, astro_check: tsc, eslint, jest, minitest, cargo, go_test: goTest,
  vitest: (lines, rel) => perLine(lines, VITEST, (m, i) => failure(rel, m, [(m["name"] ?? "").replace(/\s*\]\s*$/, "").trim(), assertionAfter(lines, i)].filter(Boolean).join(" — "))),
  playwright: (lines, rel) => perLine(lines, PLAYWRIGHT, (m, i) => failure(rel, m, [m["name"], assertionAfter(lines, i)].filter(Boolean).join(" — "))),
  rspec: (lines, rel) => perLine(lines, RSPEC, (m) => failure(rel, m, m["msg"] ?? "")),
  pytest: (lines, rel) => perLine(lines, PYTEST, (m) => failure(rel, m, [m["name"], m["msg"]].filter(Boolean).join(": "))),
  rubocop: (lines, rel) => perLine(lines, RUBOCOP, (m) => problem(rel, m, m["code"] ?? m["sev"] ?? null, /[EF]/.test(m["sev"] ?? "") ? "error" : "warning")),
  ruff: (lines, rel) => perLine(lines, RUFF, (m) => problem(rel, m, m["code"] ?? null, "error")),
  mypy: (lines, rel) => perLine(lines, MYPY, (m) => (m["sev"] === "note" ? null : problem(rel, m, m["code"] ?? "mypy"))),
  pyright: (lines, rel) => perLine(lines, PYRIGHT, (m) => problem(rel, m, m["code"] ?? "pyright", m["sev"] === "information" ? "hint" : m["sev"])),
};

/**
 * Gate output to diagnostics. Output a parser cannot read becomes its last 60 lines as one diagnostic (DESIGN.md 6).
 * @param text combined output of the gate
 * @param root worktree root, to make paths relative
 * @returns never empty for non-empty output
 */
export function parseDiagnostics(parser: ParserName | null, text: string, root: string): Diagnostic[] {
  const clean = text.replace(ANSI, "").replace(/\r\n?/g, "\n");
  const top = `${slash(root).replace(/\/$/, "")}/`.toLowerCase();
  const rel = (path: string): string => {
    const p = slash(path.trim());
    return (p.toLowerCase().startsWith(top) ? p.slice(top.length) : p).replace(/^\.\//, "");
  };
  const found = parser === null ? [] : PARSER_OF[parser](clean.split("\n"), rel);
  if (found.length > 0) return found;
  const tail = clean.trim().split("\n").slice(-FALLBACK_LINES).join("\n").trim();
  return tail === "" ? [] : [{ file: null, line: null, col: null, code: "output", message: tail, severity: "error" }];
}

const number = (text: string | undefined): number | null => (text === undefined ? null : Number(text));

function problem(rel: (p: string) => string, m: Groups, code: string | null, severity = m["sev"] ?? "error"): Diagnostic {
  return { file: rel(m["file"] ?? ""), line: number(m["line"] ?? m["line2"]), col: number(m["col"] ?? m["col2"]), code, message: (m["msg"] ?? "").trim(), severity };
}

function failure(rel: (p: string) => string, m: Groups, message: string): Diagnostic {
  return { ...problem(rel, { ...m, sev: "error" }, "test"), message };
}

function perLine(lines: readonly string[], pattern: RegExp, make: (m: Groups, index: number) => Diagnostic | null): Diagnostic[] {
  const out = new Map<string, Diagnostic>();
  lines.forEach((line, i) => {
    const m = pattern.exec(line)?.groups;
    const d = m ? make(m, i) : null;
    // The same failure is often listed twice; two problems with one message on different lines are two.
    if (d !== null) out.set(d.code === "test" ? diagnosticKey(d) : `${diagnosticKey(d)}:${d.line}:${d.col}:${i}`, d);
  });
  return [...out.values()];
}

function tsc(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  const out: Diagnostic[] = [];
  let more = 5; // lines of explanation taken for the last problem
  for (const line of lines) {
    const m = TSC.exec(line)?.groups;
    const last = out.at(-1);
    if (m) {
      out.push(problem(rel, m, m["code"] ?? null));
      more = 0;
    } else if (last && more < 5 && /^ {2,}\S/.test(line)) {
      if (last.message.length > 600) continue;
      last.message += ` ${line.trim()}`;
      more += 1;
    } else {
      more = 5;
    }
  }
  return out;
}

function eslint(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  const out: Diagnostic[] = [];
  let file: string | null = null;
  for (const line of lines) {
    const m = ESLINT_ROW.exec(line)?.groups;
    if (m) {
      if (file !== null) out.push(problem(rel, { ...m, file }, m["code"] ?? null));
      continue;
    }
    const text = line.trim();
    if (/^\S/.test(line) && !/^(?:✖|Warning:|Error:)|:$/.test(text) && ESLINT_FILE.test(text)) file = text;
  }
  return out;
}

function jest(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  const out = new Map<string, Diagnostic>();
  let file: string | null = null;
  lines.forEach((line, i) => {
    const suite = JEST_FILE.exec(line)?.groups;
    const test = JEST_CASE.exec(line)?.groups;
    if (!suite && !test) return;
    if (suite) file = rel(suite["file"] ?? "");
    const detail = assertionAfter(lines, i);
    const message = suite ? (detail ?? "test suite failed") : [test?.["name"], detail].filter(Boolean).join(" — ");
    const d = { file, line: null, col: null, code: "test", message, severity: "error" };
    out.set(diagnosticKey(d), d);
  });
  return [...out.values()];
}

function minitest(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  return perLine(lines, MINITEST, (m, i) => {
    const text = lines.slice(i + 1, i + 4).map((l) => l.trim()).filter(Boolean).join(" ");
    return failure(rel, m, [m["name"], text].filter(Boolean).join(": "));
  });
}

function goTest(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  const out = new Map<string, Diagnostic>();
  let test: string | undefined;
  for (const line of lines) {
    const failed = GO_FAIL.exec(line)?.groups?.["name"];
    const at = GO_AT.exec(line)?.groups;
    let d: Diagnostic;
    if (failed) {
      test = failed;
      d = { file: null, line: null, col: null, code: "test", message: `${test} failed`, severity: "error" };
    } else if (at) {
      d = failure(rel, at, [test, at["msg"]].filter(Boolean).join(": "));
    } else continue;
    out.set(diagnosticKey(d), d);
  }
  return [...out.values()];
}

function cargo(lines: readonly string[], rel: (p: string) => string): Diagnostic[] {
  const out = new Map<string, Diagnostic>();
  let pending: Groups | null = null;
  for (const line of lines) {
    const error = CARGO_ERROR.exec(line)?.groups;
    const at = CARGO_AT.exec(line)?.groups;
    const test = CARGO_TEST.exec(line)?.groups?.["name"];
    let d: Diagnostic | null = null;
    if (error) pending = error;
    else if (pending && at) {
      d = problem(rel, { ...pending, file: at["file"], line: at["line"], col: at["col"] }, pending["code"] ?? "cargo");
      pending = null;
    } else if (test) d = { file: null, line: null, col: null, code: "test", message: `${test} failed`, severity: "error" };
    if (d !== null) out.set(diagnosticKey(d), d);
  }
  return [...out.values()];
}

// The first assertion or error line soon after a failed test's heading.
function assertionAfter(lines: readonly string[], index: number): string | null {
  for (const line of lines.slice(index + 1, index + 7)) {
    if (VITEST.test(line) || PLAYWRIGHT.test(line) || JEST_CASE.test(line)) return null;
    if (ASSERTION.test(line)) return line.trim().slice(0, 240);
  }
  return null;
}
