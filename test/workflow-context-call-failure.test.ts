import assert from "node:assert/strict";
import test from "node:test";
import { contextCallFailureCode, preflightFailureCause } from "../src/server/workflows/context-call-failure.ts";
import { PullRequestDraftPreflightUnavailable } from "../src/server/workflows/pull-request-writing.ts";

// A capture-time call that produced nothing used to be `<purpose>_infrastructure` in the ledger
// and "could not verify the reviewed content" on the dashboard, whatever actually happened.

test("a failed capture-time call keeps the provider's own verdict in its ledger code", () => {
  assert.equal(contextCallFailureCode("pull_request_draft_preflight", undefined), "pull_request_draft_preflight_infrastructure");
  assert.equal(contextCallFailureCode("pull_request_draft_preflight", "retryable"), "pull_request_draft_preflight_provider_retryable");
  assert.equal(contextCallFailureCode("context_reconciliation", "token_exhausted"), "context_reconciliation_token_exhausted");
  assert.equal(contextCallFailureCode("context_compaction", "turn_limit"), "context_compaction_turn_limit");
  // One shared code for a sign-in, the same one Inspector and Persona calls record.
  assert.equal(contextCallFailureCode("context_compaction", "authentication"), "provider_authentication_required");
});

test("a Preflight capture error names the step, the provider and model, the failure kind and the runner's error", () => {
  const gemini = { runner: "gemini" as const, model: "gemini-4-hydrogen-high" };
  assert.equal(preflightFailureCause(null, gemini), null, "no reported failure leaves the generic message");

  const empty = preflightFailureCause({
    stage: "assessment",
    cause: "transport",
    reason: "Workflow pull request draft Preflight failed: Error: gemini returned an empty response",
  }, gemini);
  assert.equal(empty, "the assessment on gemini gemini-4-hydrogen-high failed: Workflow pull request draft Preflight failed: Error: gemini returned an empty response");
  assert.equal(
    new PullRequestDraftPreflightUnavailable(empty).message,
    "Pull request draft Preflight could not verify the reviewed content: the assessment on gemini gemini-4-hydrogen-high failed: Workflow pull request draft Preflight failed: Error: gemini returned an empty response. Retry the review.",
  );

  const kinds = [
    ["retryable", " (provider capacity or rate limit)"],
    ["token_exhausted", " (provider usage exhausted)"],
    ["authentication", " (provider sign-in required)"],
    ["turn_limit", " (provider turn limit)"],
  ] as const;
  for (const [providerFailure, suffix] of kinds) {
    assert.equal(
      preflightFailureCause({ stage: "assessment", cause: "transport", providerFailure, reason: "agy: refused" }, gemini),
      `the assessment on gemini gemini-4-hydrogen-high failed${suffix}: agy: refused`,
    );
  }

  assert.equal(
    preflightFailureCause({ stage: "attribution_audit", cause: "parse", reason: "The attribution audit covered 1 of 2 findings." }, null),
    "the attribution audit failed: The attribution audit covered 1 of 2 findings.",
    "an audit failure names the audit, and an unknown execution is left out rather than guessed",
  );
});
