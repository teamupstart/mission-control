import assert from "node:assert/strict";
import test from "node:test";
import { contextCallFailureCode, scrubRunnerError } from "../src/server/workflows/context-call-failure.ts";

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

test("runner errors redact credentials", () => {
  assert.equal(scrubRunnerError("Bearer abc.def; https://u:p@h"), "Bearer [redacted]; https://[redacted]@h");
});
