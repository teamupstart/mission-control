import type { WorkflowLlmPurpose } from "@shared/workflow.ts";
import type { JobExecution } from "../llm/jobs.ts";
import type { ProviderFailureKind } from "../llm/provider-failure.ts";
import type { PullRequestDraftPreflightFailure } from "./context.ts";

// How a capture-time model call that produced nothing is described: the ledger code written to
// `workflow_llm_calls`, and the cause a blocked capture shows on the dashboard. Kept apart from
// the manager so both stay small, pure and testable without a running workflow.

/**
 * The ledger code for a capture-time model call that failed before it answered.
 *
 * A provider's own verdict is kept, the way Persona calls keep theirs, so `workflow_llm_calls`
 * says "rate limited" or "out of quota" rather than one `_infrastructure` code for everything.
 */
export function contextCallFailureCode(purpose: WorkflowLlmPurpose, providerFailure: ProviderFailureKind | undefined): string {
  switch (providerFailure) {
    case "retryable": return `${purpose}_provider_retryable`;
    case "token_exhausted": return `${purpose}_token_exhausted`;
    case "turn_limit": return `${purpose}_turn_limit`;
    case "authentication": return "provider_authentication_required";
    default: return `${purpose}_infrastructure`;
  }
}

/** What the capture error says about a Preflight that produced no assessment. */
export function preflightFailureCause(
  failure: PullRequestDraftPreflightFailure | null,
  execution: JobExecution | null,
): string | null {
  if (!failure) return null;
  const provider = execution ? `${execution.runner} ${execution.model}` : null;
  const stage = failure.stage === "attribution_audit" ? "the attribution audit" : "the assessment";
  const kind = failure.providerFailure === "token_exhausted" ? " (provider usage exhausted)"
    : failure.providerFailure === "authentication" ? " (provider sign-in required)"
      : failure.providerFailure === "retryable" ? " (provider capacity or rate limit)"
        : failure.providerFailure === "turn_limit" ? " (provider turn limit)" : "";
  return `${stage}${provider ? ` on ${provider}` : ""} failed${kind}: ${failure.reason}`;
}
