import type { WorkflowLlmPurpose } from "@shared/workflow.ts";
import type { JobExecution } from "../llm/jobs.ts";
import type { ProviderFailureKind } from "../llm/provider-failure.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
import type { PullRequestDraftPreflightFailure } from "./context.ts";

// How a capture-time model call that produced nothing is described: the ledger code written to
// `workflow_llm_calls`, the cause a blocked capture shows on the dashboard, and whether Preflight
// retries it. Kept apart from the manager so all three stay small, pure and testable without a
// running workflow.

interface ProviderFailureClass {
  /** The `workflow_llm_calls` error code for a call of `purpose` that failed this way. */
  ledgerCode: (purpose: WorkflowLlmPurpose) => string;
  /** What the capture error adds after "failed", so an operator can tell the kinds apart. */
  label: string;
  /** Whether a few seconds' wait could clear it, so Preflight spends its one retry on it. */
  transient: boolean;
}

/**
 * Every provider failure kind, classified once. A `Record` over the union, so a new kind fails
 * the typecheck here until it has a ledger code, a label and a retry decision, instead of
 * quietly falling through to the defaults below.
 */
const PROVIDER_FAILURE_CLASSES: Record<ProviderFailureKind, ProviderFailureClass> = {
  retryable: {
    ledgerCode: (purpose) => `${purpose}_provider_retryable`,
    label: "provider capacity or rate limit",
    transient: true,
  },
  token_exhausted: {
    ledgerCode: (purpose) => `${purpose}_token_exhausted`,
    label: "provider usage exhausted",
    transient: false,
  },
  turn_limit: {
    ledgerCode: (purpose) => `${purpose}_turn_limit`,
    label: "provider turn limit",
    transient: false,
  },
  authentication: {
    ledgerCode: () => "provider_authentication_required",
    label: "provider sign-in required",
    transient: false,
  },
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
  return providerFailure ? PROVIDER_FAILURE_CLASSES[providerFailure].ledgerCode(purpose) : `${purpose}_infrastructure`;
}

/**
 * Whether a transport failure is worth one more Preflight call. With no provider verdict it is a
 * crash, a timeout or an empty turn, which is the failure the retry exists for.
 */
export function transientProviderFailure(providerFailure: ProviderFailureKind | undefined): boolean {
  return providerFailure ? PROVIDER_FAILURE_CLASSES[providerFailure].transient : true;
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

/**
 * What the capture error says about a Preflight that produced no assessment.
 *
 * Scrubbed here, once, because this is where the runner's own error text joins the message
 * every surface shows: the run's gate state, the dashboard and the submit reply. A runner error
 * that is not a provider failure (a proxy URL with credentials in a crash, say) is otherwise
 * kept verbatim.
 */
export function preflightFailureCause(
  failure: PullRequestDraftPreflightFailure | null,
  execution: JobExecution | null,
): string | null {
  if (!failure) return null;
  const provider = execution ? `${execution.runner} ${execution.model}` : null;
  const stage = failure.stage === "attribution_audit" ? "the attribution audit" : "the assessment";
  const kind = failure.providerFailure ? ` (${PROVIDER_FAILURE_CLASSES[failure.providerFailure].label})` : "";
  return scrubRunnerError(`${stage}${provider ? ` on ${provider}` : ""} failed${kind}: ${failure.reason}`);
}
