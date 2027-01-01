// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

/**
 * Reason codes for rejected or thrown-away output (DESIGN.md 10.3), with the human text the UI shows.
 * New codes are added here and to the tests together.
 */
export const REASON_TEXT: ReadonlyMap<string, string> = new Map([
  ["model.invalid_json", "reply was not valid JSON"],
  ["model.schema_mismatch", "reply had the wrong shape"],
  ["model.empty", "reply was empty"],
  ["model.thinking_exhausted", "ran out of room while thinking"],
  ["model.truncated", "reply was cut off"],
  ["model.context_overflow", "request did not fit the context"],
  ["model.unavailable", "model server unavailable"],
  ["harness.crashed", "the harness stopped on an internal error"],
  ["agent.tool_error", "an agent tool call failed"],
  ["agent.steps_exhausted", "the agent ran out of steps before finishing"],
  ["agent.rounds_exhausted", "the checks still failed after the agent's last round"],
  ["agent.stuck", "the agent kept repeating one step that did not work"],
  ["agent.no_finish", "the agent stopped without finishing"],
  ["agent.example_mismatch", "the code does not give a result the request asks for"],
  ["agent.no_acceptance_test", "the acceptance test was not written"],
  ["plan.empty", "plan has no tasks"],
  ["plan.too_many_files", "task touches too many files"],
  ["plan.missing_path", "plan names a file that does not exist"],
  ["plan.path_exists", "plan creates a file that already exists"],
  ["plan.protected_path", "plan touches a protected path"],
  ["plan.cycle", "tasks depend on each other in a cycle"],
  ["plan.no_acceptance", "task has no gate or test to prove it"],
  ["plan.no_changes", "task changes no files"],
  ["plan.beside_home_page", "plan leaves the new home page empty and writes another one"],
  ["plan.misses_request", "plan leaves out a file the request names"],
  ["plan.repeated_question", "planner asked what the user already answered"],
  ["plan.question_limit", "planner asked again instead of deciding"],
  ["untrusted.instruction_like", "instruction-like text in repository content"],
  ["plan.too_large_for_context", "task too large for the context"],
  ["plan.unknown_gate", "plan names a gate the stack does not define"],
  ["plan.gate_unavailable", "plan names a gate that cannot run in this repository"],
  ["plan.not_a_test_file", "plan names a test that is not a test file"],
  ["plan.conflicting_path", "plan both modifies and deletes the same file"],
  ["edit.search_not_found", "edit search text not found"],
  ["edit.search_ambiguous", "edit search text matched more than once"],
  ["edit.undeclared_path", "edit to a file the task does not declare"],
  ["edit.protected_path", "edit to a protected path"],
  ["edit.outside_worktree", "edit outside the worktree"],
  ["edit.create_exists", "create over an existing file"],
  ["edit.invalid_encoding", "file is not valid UTF-8 text"],
  ["task.no_changes", "the task made no changes"],
  ["fix.same_errors_twice", "fix left the same errors"],
  ["fix.rounds_exhausted", "fix rounds used up"],
  ["claim.failed_checks", "claim failed basic checks"],
  ["request.gap", "the change does not do something the request asks for"],
  ["request.nothing_to_check", "the change had nothing to compare with the request"],
  ["verify.refuted_by_code", "claim refuted by code"],
  ["verify.contradicted_by_docs", "claim contradicted by docs"],
  ["verify.no_evidence", "no evidence for the claim"],
  ["verify.unseen_code", "depends on code not shown"],
  ["verify.requires_type_violation", "needs a value its type forbids"],
  ["verify.abstained", "verifier abstained"],
  ["support.docs_do_not_establish", "docs do not establish the claim"],
  ["challenge.defence_holds", "defence holds"],
  ["confirm.test_passes", "confirming test passes"],
  ["confirm.test_not_writable", "confirming test could not be written"],
  ["confirm.no_gate", "stack has no runnable test gate"],
  ["confirm.fallback_limit", "enough built-in checks ran for this review"],
  ["confirm.test_non_assertion", "confirming test crashed instead of showing a wrong result"],
  ["confirm.no_test", "fixer wrote no confirming test"],
  ["confirm.apply_rejected", "confirming test edit was rejected"],
  ["confirm.test_timeout", "confirming test timed out"],
  ["confirm.test_skipped", "confirming test was skipped"],
  ["confirm.test_load_error", "confirming test failed to load or compile"],
  ["confirm.error", "confirming test hit an error"],
]);
/** gate.<what>:<gate name>, e.g. gate.failed:typecheck */
const GATE = /^gate\.(failed|timeout|skipped):([A-Za-z0-9_.-]{1,40})$/;
const GATE_TEXT = { failed: "failed", timeout: "timed out", skipped: "could not run" } as const;

/** @returns whether code is a known reason code */
export function isReason(code: string): boolean {
  return REASON_TEXT.has(code) || GATE.test(code);
}

/** @returns human text for the UI and report. @throws TypeError on an unknown code */
export function reasonText(code: string): string {
  const text = REASON_TEXT.get(code);
  if (text !== undefined) return text;
  const m = GATE.exec(code);
  if (m === null) throw new TypeError(`unknown reason code ${JSON.stringify(code)}`);
  return `${m[2]} ${GATE_TEXT[m[1] as keyof typeof GATE_TEXT]}`;
}
