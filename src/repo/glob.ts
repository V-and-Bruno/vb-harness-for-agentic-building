// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Glob matching for config patterns such as "**/*.lock", ".env*" and "src/{a,b}/*.ts". "*" and "?" stay inside one
// path segment, "**/" spans any number of folders, and dotfiles always match. Case is ignored on Windows and macOS,
// whose file systems ignore it too: a pattern that protects a file must protect every spelling of its name.

const cache = new Map<string, RegExp>();
const IGNORE_CASE = process.platform === "win32" || process.platform === "darwin";

/** @returns whether a "/"-separated relative path matches pattern as a whole */
export function globMatch(pattern: string, path: string): boolean {
  let re = cache.get(pattern);
  if (re === undefined) {
    re = new RegExp(`^(?:${translate(pattern)})$`, IGNORE_CASE ? "iu" : "u");
    cache.set(pattern, re);
  }
  return re.test(path);
}

function translate(pattern: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern.charAt(i);
    const segmentStart = i === 0 || pattern.charAt(i - 1) === "/";
    if (c === "*" && segmentStart && pattern.startsWith("**/", i)) {
      out += "(?:[^/]+/)*";
      i += 2;
    } else if (c === "*") {
      while (pattern.charAt(i + 1) === "*") i += 1;
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end === -1) {
        out += "\\[";
        continue;
      }
      const body = pattern.slice(i + 1, end);
      const negate = body.startsWith("!") || body.startsWith("^");
      const members = (negate ? body.slice(1) : body).replace(/[\\\]^[&~|(){}/]/g, "\\$&");
      out += `(?!/)[${negate ? "^" : ""}${members}]`;
      i = end;
    } else if (c === "{" && pattern.indexOf("}", i) !== -1) {
      out += "(?:";
      depth += 1;
    } else if (c === "}" && depth > 0) {
      out += ")";
      depth -= 1;
    } else if (c === "," && depth > 0) {
      out += "|";
    } else if (c === "\\" && i + 1 < pattern.length) {
      i += 1;
      out += escape(pattern.charAt(i));
    } else {
      out += escape(c);
    }
  }
  return out + ")".repeat(depth);
}

function escape(c: string): string {
  return /[\^$\\.*+?()[\]{}|/]/.test(c) ? `\\${c}` : c;
}
