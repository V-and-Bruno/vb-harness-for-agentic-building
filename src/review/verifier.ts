// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import { formatLookup } from "../evidence/retrieve.ts";
import { frameworkLine } from "../evidence/version.ts";
import { tokensOf } from "../model/usage.ts";
import { type Json, isObject } from "../parse.ts";
import { renderPrompt } from "../prompts.ts";
import type { DiffFile } from "../repo/diff.ts";
import { fence } from "../untrusted.ts";
import { type Claim, type ReviewContext, emit, fetchTools, replyFailure } from "./context.ts";
import type { Finding } from "./findings.ts";
import { type Decision, abstained, decide, demonstratedSeverity, isFrameworkClaim } from "./gate.ts";
import { promptProblems } from "./prompt-check.ts";
import { type FetchTools, research } from "./tools.ts";
import { CHALLENGE_SCHEMA, SUPPORT_SCHEMA, VERDICT_SCHEMA, type Verdict, excerpt, excerptCode, parseChallenge, parseSupport, parseVerdicts } from "./verify.ts";

export interface Candidate { id: string; finding: Finding }

const BATCH = 3;
const SUPPORT_PASSAGES = 2;
const FRAMEWORK_QUERY = new RegExp(["\\b(?:Astro\\.[A-Za-z.]+", "astro:[a-z-]+", "(?:client|server|is|set|transition):[a-z-]+", "getStaticPaths", "getCollection", "getEntry",
  "defineCollection", "defineConfig", "defineMiddleware", "defineAction", "import\\.meta\\.glob", "prerender", "slot)\\b"].join("|"), "g");
const KIND = { accept: "accepted", abstain: "skipped", reject: "rejected" } as const;

/**
 * The second pass and the checks after it (DESIGN.md 8): adversarial verification with fetch tools, the gate, the
 * support check for docs-backed accepts, and a challenge on every accept. Failures abstain; they never accept or reject.
 */
export class Verifier {
  readonly #ctx: ReviewContext;
  readonly #files: ReadonlyMap<string, DiffFile>;
  readonly #typecheckPassed: boolean;
  /** claims refuted in a row */
  #refuted = 0;

  constructor(ctx: ReviewContext, files: readonly DiffFile[], typecheckPassed: boolean) {
    this.#ctx = ctx;
    this.#files = new Map(files.map((f) => [f.path, f]));
    this.#typecheckPassed = typecheckPassed;
  }

  /** @throws ModelUnavailableError */
  async verify(candidates: readonly Candidate[]): Promise<Claim[]> {
    const out: Claim[] = [];
    const queue: Candidate[][] = [];
    for (let i = 0; i < candidates.length; i += BATCH) queue.push(candidates.slice(i, i + BATCH));
    for (let batch = queue.shift(); batch !== undefined; batch = queue.shift()) {
      const why = this.#stopReason();
      if (why !== null) {
        // A field run spent 68 verifier calls (48 minutes) on one task's review and found nothing. The claims left are
        // not dropped: they are recorded as abstained, with the reason, and the report lists them.
        const left = [...batch, ...queue.flat()];
        emit(this.#ctx, "review.verify", "skipped", { detail: `${why}; ${left.length} claims left unverified` });
        return [...out, ...left.map((c) => this.#conclude(c, null, abstained(why)))];
      }
      const result = await this.#askVerdicts(batch);
      if ("failed" in result) {
        if (batch.length > 1 && result.retry) {
          emit(this.#ctx, "review.verify", "split", { detail: `${result.failed}; retrying the ${batch.length} claims one at a time` });
          queue.unshift(...batch.map((c) => [c]));
        } else out.push(...batch.map((c) => this.#conclude(c, null, abstained(result.failed))));
        continue;
      }
      const missing: Candidate[] = [];
      for (const [i, candidate] of batch.entries()) {
        const verdict = result.verdicts.get(i + 1) ?? null;
        if (verdict === null && batch.length > 1) missing.push(candidate);
        else out.push(await this.#judge(candidate, verdict, result.tools));
      }
      if (missing.length > 0) {
        emit(this.#ctx, "review.verify", "split", { detail: `missing verdict for ${missing.map((c) => c.id).join(",")}; retrying individually` });
        queue.unshift(...missing.map((c) => [c]));
      }
    }
    return out;
  }

  // Why verifying should stop, or null: the run's budget is spent, or the last claims were all refuted, which says
  // discovery is guessing.
  #stopReason(): string | null {
    const { maxVerifierCalls, maxRefutedInARow } = this.#ctx.config.limits;
    if ((this.#ctx.client.calls.get("verifier") ?? 0) >= maxVerifierCalls) return `the run's verifier budget (maxVerifierCalls ${maxVerifierCalls}) is spent`;
    return this.#refuted >= maxRefutedInARow ? `${this.#refuted} claims in a row were refuted (maxRefutedInARow)` : null;
  }

  async #judge(candidate: Candidate, verdict: Verdict | null, tools: FetchTools): Promise<Claim> {
    const { finding } = candidate;
    const file = this.#files.get(finding.file);
    const seen = new Map(tools.seen);
    if (file !== undefined) seen.set(file.path, [excerptCode(file, finding.line), seen.get(file.path) ?? ""].join("\n"));
    let decision = decide({ finding, verdict, seen, evidence: (id) => this.#ctx.retriever?.get(id) ?? null, framework: this.#ctx.framework.name, typecheckPassed: this.#typecheckPassed });
    if (decision.outcome === "accept") {
      const why = this.#stopReason();
      if (why !== null) decision = abstained(why);
    }
    if (decision.outcome === "accept") decision = await this.#support(candidate, verdict?.codeQuote ?? "", decision);
    if (decision.outcome === "accept") decision = await this.#challenge(candidate, decision);
    this.#refuted = decision.outcome === "reject" ? this.#refuted + 1 : 0;
    return this.#conclude(candidate, verdict, decision);
  }

  async #askVerdicts(batch: readonly Candidate[]): Promise<{ verdicts: Map<number, Verdict>; tools: FetchTools } | { failed: string; retry: boolean }> {
    const { framework, notes } = this.#ctx;
    const system = renderPrompt("verify_system", { notes });
    const claims = batch.map(({ finding }, i) => this.#claimBlock(i + 1, finding)).join("\n\n");
    const user = renderPrompt("verify_user", { framework: frameworkLine(framework), count: batch.length, claims: fence(claims), prefetched: this.#prefetch(batch) });
    const problems = promptProblems({ stage: "verify", system, user, claims: batch.map((c) => c.finding.problem) });
    if (problems.length > 0) return { failed: `verification prompt check failed: ${problems.join("; ")}`, retry: false };
    emit(this.#ctx, "review.verify", "stage_started", { subject: batch.map((c) => c.id).join(",") });
    try {
      const { reply, tools } = await this.#investigate("verify", system, user, "verify_final", VERDICT_SCHEMA, (raw) => parseVerdicts(raw, batch.length));
      emit(this.#ctx, "review.verify", "stage_finished", { detail: `${tools.calls} lookups`, tokens: tokensOf(reply.usage), ms: reply.ms });
      return { verdicts: reply.value, tools };
    } catch (error) {
      return { failed: `verification failed: ${replyFailure(error).message}`, retry: true };
    }
  }

  // Look things up with the fetch tools, then answer one final question about what was found.
  async #investigate<T>(name: string, system: string, user: string, final: string, schema: Json, parser: (raw: unknown) => T) {
    const { client, config, label } = this.#ctx;
    const tools = fetchTools(this.#ctx);
    const history = await research({ client, role: "verifier", system, user, label: `${label}.${name}`, tools, maxCalls: config.limits.maxLookups });
    const enforced = (await client.capabilities("verifier")).structuredOutput === "json_schema";
    const reply = await client.complete("verifier", { system, user: renderPrompt(final), history }, { label: `${label}.${name}`, parser, ...(enforced ? { schema } : {}) });
    return { reply, tools };
  }

  #claimBlock(n: number, f: Finding): string {
    const file = this.#files.get(f.file);
    return [`CLAIM ${n}`, `file: ${f.file}`, `line: ${f.line}`, `claimed problem: ${f.problem}`, ...(f.mechanism === "" ? [] : [`claimed mechanism: ${f.mechanism}`]),
      ...(f.preconditions === "" ? [] : [`claimed preconditions: ${f.preconditions}`]), "excerpt (new-file line number, then + added / - removed / space unchanged):",
      file === undefined ? "(not in the change)" : excerpt(file, f.line)].join("\n");
  }

  // Version-matched docs for framework claims, fetched by trusted code so verification does not depend on the model
  // choosing to look.
  #prefetch(batch: readonly Candidate[]): string {
    const { retriever, framework } = this.#ctx;
    if (retriever === null) return "";
    const asked = new Set<string>();
    const given = new Set<string>();
    const parts: string[] = [];
    for (const { finding: f } of batch.filter((c) => isFrameworkClaim(c.finding, null, framework.name))) {
      const query = [...new Set(`${f.problem} ${f.evidence}`.match(FRAMEWORK_QUERY) ?? [])].join(" ") || f.problem.slice(0, 160);
      if (asked.has(query.toLowerCase())) continue;
      asked.add(query.toLowerCase());
      const found = retriever.lookup(query);
      const evidence = found.evidence.filter((e) => !given.has(e.id));
      evidence.forEach((e) => given.add(e.id));
      if (evidence.length > 0 || found.evidence.length === 0) parts.push(formatLookup({ ...found, evidence }));
    }
    return parts.length === 0 ? "" : fence(parts.join("\n"));
  }

  // An accept that rests on docs needs an independent call to say that the passage establishes the claim.
  async #support(c: Candidate, codeQuote: string, decision: Decision): Promise<Decision> {
    const cited = decision.citations.filter((x) => x.relation === "supports" && x.evidence.versionMatched);
    if (cited.length === 0) return decision;
    const { client, label } = this.#ctx;
    const system = renderPrompt("support_system");
    for (const { evidence: e } of cited.slice(0, SUPPORT_PASSAGES)) {
      const user = fence([`CLAIM: ${c.finding.problem}`, `CODE: ${codeQuote}`, `DOCUMENTATION (${e.docsVersion}, ${e.url ?? e.ref}):`, e.excerpt].join("\n"));
      const problems = promptProblems({ stage: "support", system, user });
      if (problems.length > 0) {
        emit(this.#ctx, "review.support", "rejected", { subject: subjectOf(c), reason: "claim.failed_checks", detail: problems.join("; ") });
        continue;
      }
      try {
        const { ok, why } = (await client.complete("verifier", { system, user }, { label: `${label}.support`, schema: SUPPORT_SCHEMA, parser: parseSupport })).value;
        if (!ok) continue;
        emit(this.#ctx, "review.support", "accepted", { subject: subjectOf(c), detail: `${e.id}: ${why}` });
        return { ...decision, reasons: [...decision.reasons, `support check: ${e.id} establishes it (${why})`] };
      } catch (error) {
        replyFailure(error); // this passage could not be checked; the next one may be
      }
    }
    emit(this.#ctx, "review.support", "rejected", { subject: subjectOf(c), reason: "support.docs_do_not_establish" });
    return withdrawn(decision, "support.docs_do_not_establish", "support check: the cited documentation is related but does not establish this claim");
  }

  // Every accept must survive a fresh conversation that argues for the code, with the same fetch tools.
  async #challenge(c: Candidate, decision: Decision): Promise<Decision> {
    const { finding: f } = c;
    const { framework, notes, retriever } = this.#ctx;
    const file = this.#files.get(f.file);
    const reject = (reason: string, why: string): Decision => {
      emit(this.#ctx, "review.challenge", "rejected", { subject: subjectOf(c), reason, detail: why });
      return withdrawn(decision, reason, why);
    };
    if (file === undefined) return reject("challenge.defence_holds", "no code excerpt to challenge against");
    const report = fence([`file: ${f.file}`, `line: ${f.line}`, `report: ${f.problem}`, "code:", excerpt(file, f.line)].join("\n"));
    const system = renderPrompt("challenge_system", { hasDocs: retriever !== null, notes });
    const user = renderPrompt("challenge_user", { framework: frameworkLine(framework), report });
    const problems = promptProblems({ stage: "challenge", system, user });
    if (problems.length > 0) return reject("challenge.defence_holds", `challenge prompt check failed: ${problems.join("; ")}`);
    try {
      const { reply } = await this.#investigate("challenge", system, user, "challenge_final", CHALLENGE_SCHEMA, (raw) => {
        if (!isObject(raw)) throw new ParseError("expected a JSON object");
        return parseChallenge(raw);
      });
      const { result, why } = reply.value;
      if (result === "abstain") return reject("verify.unseen_code", `challenge: ${why}`);
      if (result === "holds") return reject("challenge.defence_holds", `challenge: the defence holds (${why})`);
      emit(this.#ctx, "review.challenge", "accepted", { subject: subjectOf(c), detail: why });
      return { ...decision, reasons: [...decision.reasons, `challenge: survived (${why})`] };
    } catch (error) {
      return reject("challenge.defence_holds", `challenge failed: ${replyFailure(error).message}`);
    }
  }

  #conclude(c: Candidate, verdict: Verdict | null, { outcome, reason, reasons, citations }: Decision): Claim {
    emit(this.#ctx, "review.judge", KIND[outcome], { subject: subjectOf(c), detail: reasons[0] ?? "", ...(reason === null ? {} : { reason }) });
    return { ...c, outcome, reason, reasons, citations, verdict, severity: demonstratedSeverity(c.finding, verdict) };
  }
}

function withdrawn(decision: Decision, reason: string, why: string): Decision {
  return { ...decision, outcome: "abstain", reason, reasons: [why, ...decision.reasons] };
}

/** @returns how events name a claim */
export function subjectOf({ id, finding }: Candidate): string {
  return `claim ${id} (${finding.file}:${finding.line})`;
}
