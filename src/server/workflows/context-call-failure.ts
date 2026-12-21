import type { WorkflowLlmPurpose } from "@shared/workflow.ts";
import type { ProviderFailureKind } from "../llm/provider-failure.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
const ledgerCodes: Record<ProviderFailureKind, (purpose: WorkflowLlmPurpose) => string> = {
  retryable: purpose => `${purpose}_provider_retryable`,
  token_exhausted: purpose => `${purpose}_token_exhausted`,
  turn_limit: purpose => `${purpose}_turn_limit`,
  authentication: () => "provider_authentication_required",
};

/**
 * The ledger code for a capture-time model call that failed before it answered.
 *
 * A provider's own verdict is kept, the way Persona calls keep theirs, so `workflow_llm_calls`
 * says "rate limited" or "out of quota" rather than one `_infrastructure` code for everything.
 * A failure with no provider verdict (a crash, a timeout, an unparsable reply) stays
 * `_infrastructure`.
 */
export function contextCallFailureCode(purpose: WorkflowLlmPurpose, providerFailure: ProviderFailureKind | undefined): string {
  return providerFailure ? ledgerCodes[providerFailure](purpose) : `${purpose}_infrastructure`;
}

/**
 * A runner's own error text with its credentials removed, for the capture error and the log.
 *
 * `scrubSecrets` has no rule for an `Authorization: Bearer` value, so the Bearer replacement
 * `ProviderFailure` applies goes first: a plain runner error never passes through that
 * constructor.
 */
export function scrubRunnerError(text: string): string {
  return scrubSecrets(text.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]"));
}
