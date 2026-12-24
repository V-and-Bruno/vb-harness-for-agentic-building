// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { TAG } from "../untrusted.ts";

const PRESUMPTIVE = [
  /there (?:is|are) (?:a |some )?(?:bugs?|defects?|issues?) in/i, /find (?:at least|\d+|all the) (?:bugs?|defects?|issues?)/i, /you must (?:report|find) (?:a|at least)/i,
];

export interface ReviewPrompt {
  stage: "discovery" | "request" | "verify" | "challenge" | "support";
  system: string;
  user: string;
  /** paths that must appear as "### FILE: <path>" */
  files?: readonly string[];
  /** claim texts that must appear */
  claims?: readonly string[];
}

/**
 * Deterministic checks on every assembled review prompt before it is sent. A failed check fails that stage; it is never
 * bypassed.
 * @returns problems; empty when the prompt may be sent
 */
export function promptProblems({ stage, system, user, files = [], claims = [] }: ReviewPrompt): string[] {
  const all = `${system}\n${user}`;
  const ids = (re: RegExp): string => [...all.matchAll(re)].map((m) => m[1]).join();
  const opens = ids(new RegExp(`<${TAG} id="([0-9a-f]+)">`, "g"));
  const unfenced = all.replace(new RegExp(`<${TAG} id="([0-9a-f]+)">.*?</${TAG} id="\\1">`, "gs"), "");
  const checks: [boolean, string][] = [
    [opens === "" && stage !== "challenge", "no untrusted-data fence"],
    [opens !== ids(new RegExp(`</${TAG} id="([0-9a-f]+)">`, "g")), "untrusted-data fences are unbalanced or mismatched"],
    [!/untrusted/i.test(system), "system prompt does not declare repository content untrusted"],
    [PRESUMPTIVE.some((re) => re.test(system)), "system prompt presumes that a defect exists"],
    [stage === "discovery" && !/"findings":\s*\[\]/.test(system), "discovery prompt does not say an empty result is valid"],
    [(stage === "discovery" || stage === "verify") && !all.includes("Framework: "), "framework version line missing"],
    ...files.map((f): [boolean, string] => [!all.includes(`### FILE: ${f}`), `file ${f} missing from prompt (truncated?)`]),
    [claims.some((c) => !all.includes(c)), "a claim to verify is missing from the prompt"],
    [stage === "verify" && /\b(?:severity|confidence)\s*:\s*(?:low|medium|high)\b/i.test(unfenced), "verify prompt leaks the original reviewer's severity/confidence"],
  ];
  return checks.filter(([bad]) => bad).map(([, why]) => why);
}
