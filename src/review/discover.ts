// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import { formatLookup } from "../evidence/retrieve.ts";
import { frameworkLine } from "../evidence/version.ts";
import { BYTES_PER_TOKEN } from "../model/tokens.ts";
import type { ChatMessage } from "../model/wire.ts";
import { renderPrompt } from "../prompts.ts";
import { type DiffFile, codeLines } from "../repo/diff.ts";
import { roomFor } from "../task/gather.ts";
import { fence, filterModelSuspicious } from "../untrusted.ts";
import { type Chunk, type Prepared, prepareDiff } from "./chunks.ts";
import { type Claim, type ReviewContext, emit, replyFailure } from "./context.ts";
import { type Scope, checkRequest } from "./coverage.ts";
import { type Discovery, FINDINGS_SCHEMA, type Finding, parseDiscovery, reconcile, validateFindings } from "./findings.ts";
import { promptProblems } from "./prompt-check.ts";
import { Verifier } from "./verifier.ts";

export interface ChangeReview {
  /** from the first discovery run */
  summary: string;
  claims: Claim[];
  /** text in the change that looks like instructions to a model */
  suspicious: string[];
  /** steps that could not run, and why */
  failures: string[];
}

export interface Change {
  diff: string;
  /** e.g. "task T1" */
  subject: string;
  typecheckPassed: boolean;
  /** null skips the check against the request */
  scope: Scope | null;
}

const MAX_CHUNKS = 6;
const MAX_CHUNK_LINES = 1500;
/** The share of the reviewer's room that one chunk of diff may take. */
const DIFF_SHARE = 0.6;
const DOCS_TERMS = 4;
const DOCS_EXCERPT = 700;
const API_IN_CODE = new RegExp(["\\b(?:client|server|is|set|transition|define):[a-z][a-z-]*", "\\bAstro\\.[a-zA-Z]+", "astro:[a-z-]+", "astro\\/(?:zod|loaders|container)", "getStaticPaths",
  "getCollection", "getEntry", "defineCollection", "defineLiveCollection", "defineAction", "defineMiddleware", "import\\.meta\\.glob", "<slot\\b"].join("|"), "g");

/**
 * Review a change (a task's diff, or the run's for the final review): two independent discovery passes, each with
 * deterministic checks and one chance to correct what failed them, then reconcile, verify, and check against the request.
 * @throws ModelUnavailableError
 */
export async function reviewChange(ctx: ReviewContext, { diff, subject, typecheckPassed, scope }: Change): Promise<ChangeReview> {
  const rules = renderPrompt("review_rules", { notes: ctx.notes });
  const systems = ["review_system", "review_independent_system"].map((name) => renderPrompt(name, { rules }));
  const room = await roomFor(ctx.client, "reviewer", systems[0] ?? "", FINDINGS_SCHEMA);
  const prepared = prepareDiff(diff, { maxLines: MAX_CHUNK_LINES, maxChars: Math.max(Math.trunc(room * DIFF_SHARE * BYTES_PER_TOKEN), 2000), maxChunks: MAX_CHUNKS });
  for (const [path, why] of [...prepared.skipped, ...prepared.omitted]) emit(ctx, "review.discover", "skipped", { subject: path, detail: why });
  const files = prepared.chunks.flatMap((c) => c.files);
  const discovery = new Discoverer(ctx, prepared, subject, docsFor(ctx, files));
  const found: Finding[][] = [];
  for (const [i, system] of systems.entries()) found.push(await discovery.run(system, `discovery-${i + 1}`));
  const [first = [], second = []] = found;
  const candidates = reconcile(first, second).map((finding, i) => ({ id: `C${i + 1}`, finding }));
  emit(ctx, "review.reconcile", "stage_finished", { detail: `run1=${first.length} run2=${second.length} distinct=${candidates.length}` });
  const claims = await new Verifier(ctx, files, typecheckPassed).verify(candidates);
  const gaps = scope === null ? [] : await checkRequest(ctx, scope, prepared, subject, discovery.failures);
  return { summary: discovery.summary ?? "", claims: [...gaps, ...claims], suspicious: [...new Set(discovery.suspicious)], failures: discovery.failures };
}

class Discoverer {
  summary: string | null = null;
  readonly suspicious: string[] = [];
  readonly failures: string[] = [];
  readonly #ctx: ReviewContext;
  readonly #prepared: Prepared;
  readonly #subject: string;
  readonly #docs: string;
  /** The same fence id for a chunk in both runs, so the second can reuse the server's prompt cache. */
  readonly #nonces: string[];

  constructor(ctx: ReviewContext, prepared: Prepared, subject: string, docs: string) {
    this.#ctx = ctx;
    this.#prepared = prepared;
    this.#subject = subject;
    this.#docs = docs;
    this.#nonces = prepared.chunks.map(() => randomBytes(6).toString("hex"));
  }

  async run(system: string, name: string): Promise<Finding[]> {
    const found: Finding[] = [];
    for (const [n, chunk] of this.#prepared.chunks.entries()) {
      try {
        found.push(...(await this.#chunk(system, chunk, n, name)));
      } catch (error) {
        this.#failed(name, error);
      }
    }
    return found.map((f) => ({ ...f, foundBy: [name] }));
  }

  // One run over one chunk: ask, check, and let the model correct itself once with the facts.
  async #chunk(system: string, chunk: Chunk, n: number, name: string): Promise<Finding[]> {
    const { chunks, skipped, omitted } = this.#prepared;
    const files = chunk.files.map((f) => f.path);
    const user = renderPrompt("review_user", { framework: frameworkLine(this.#ctx.framework), docs: this.#docs, part: n + 1, parts: chunks.length, subject: this.#subject, files: files.join(", "),
      notShown: [...skipped, ...omitted].slice(0, 30).map(([path, why]) => `${path} (${why})`).join(", "), diff: fence(chunk.text, this.#nonces[n]) });
    const problems = promptProblems({ stage: "discovery", system, user, files });
    if (problems.length > 0) {
      const why = `prompt check failed: ${problems.join("; ")}`;
      this.failures.push(`${name}: ${why}`);
      emit(this.#ctx, "review.discover", "rejected", { subject: name, reason: "claim.failed_checks", detail: why });
      return [];
    }
    emit(this.#ctx, "review.discover", "stage_started", { subject: name });
    let reply = await this.#ask(system, user, [], name);
    let checked = validateFindings(reply.value.findings, chunk.files);
    this.#reject(name, checked.facts);
    if (checked.facts.length > 0) {
      const facts = checked.facts.slice(0, 12).map((fact, i) => `${i + 1}. ${fact}`).join("\n");
      try {
        reply = await this.#ask(system, renderPrompt("review_reeval", { facts: fence(facts) }), [{ role: "user", content: user }, { role: "assistant", content: reply.text }], `${name}.reevaluate`);
        checked = validateFindings(reply.value.findings, chunk.files);
        this.#reject(name, checked.facts);
      } catch (error) {
        this.#failed(`${name}.reevaluate`, error); // what passed the checks the first time stays
      }
    }
    this.summary ??= reply.value.summary;
    this.suspicious.push(...filterModelSuspicious(reply.value.suspicious, chunk.text));
    emit(this.#ctx, "review.discover", "stage_finished", { subject: name, detail: `${checked.kept.length} claims passed the checks` });
    return checked.kept;
  }

  #ask(system: string, user: string, history: ChatMessage[], label: string): Promise<{ text: string; value: Discovery }> {
    return this.#ctx.client.complete("reviewer", { system, user, history }, { label: `${this.#ctx.label}.${label}`, schema: FINDINGS_SCHEMA, parser: parseDiscovery });
  }

  #reject(name: string, facts: readonly string[]): void {
    for (const detail of facts) emit(this.#ctx, "review.discover", "rejected", { subject: name, reason: "claim.failed_checks", detail });
  }

  #failed(name: string, error: unknown): void {
    const { reason, message } = replyFailure(error);
    this.failures.push(`${name}: ${message}`);
    emit(this.#ctx, "review.discover", "rejected", { subject: name, reason, detail: message });
  }
}

// Version-matched docs for the framework APIs the changed code uses, looked up by trusted code. Context for discovery
// only, never evidence by itself.
function docsFor({ retriever }: ReviewContext, files: readonly DiffFile[]): string {
  if (retriever === null) return "";
  const code = files.flatMap((f) => codeLines(f).filter((l) => l.kind !== "-").map((l) => l.text)).join("\n");
  const terms = [...new Set((code.match(API_IN_CODE) ?? []).map((t) => t.replace(/^</, "")))].slice(0, DOCS_TERMS);
  const parts = terms.flatMap((term) => {
    const found = retriever.lookup(term);
    const best = found.evidence.find((e) => e.versionMatched);
    return best === undefined ? [] : [formatLookup({ ...found, evidence: [{ ...best, excerpt: best.excerpt.slice(0, DOCS_EXCERPT) }], notes: [] })];
  });
  return parts.length === 0 ? "" : fence(parts.join("\n"));
}
