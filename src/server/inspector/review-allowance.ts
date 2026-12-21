import { INSPECTOR_REVIEW_RECOVERY_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { INSPECTOR_LIMITS, inspectorPosture } from "@shared/inspector.ts";
import type { GrantInspectorReviews, InspectorReviewGrant } from "@shared/protocol.ts";
import type { InspectorPr } from "@shared/types.ts";
import { getInspectorPr, getInspectorReviewGrant, insertInspectorReviewGrant, inTransaction, updateInspectorPr } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getInspectorConfig, inspectorCheckout } from "./config.ts";
import { authenticatedLogin, fetchPrRefs } from "./github.ts";

function inspectorRecoveryEnabled(): boolean {
  return featureEnabled(INSPECTOR_REVIEW_RECOVERY_FLAG_ID);
}

export function inspectorRecoveryConsent(pr: InspectorPr): boolean {
  return inspectorRecoveryEnabled() && inspectorPosture(getInspectorConfig(), pr.cwd, pr.repoRoot) === "live";
}

export function inspectorReviewLimitError(limit: number): string {
  return `stopped after ${limit} rounds`;
}

export function inspectorReviewBudget(prKey: string) {
  const grant = getInspectorReviewGrant("pr", prKey);
  return { grant, limit: INSPECTOR_LIMITS.maxRounds + (grant?.additionalReviews ?? 0) };
}

export function inspectorReviewAllowance(prKey: string) {
  const pr = getInspectorPr(prKey);
  if (!pr) return null;
  const { grant, limit } = inspectorReviewBudget(prKey);
  return {
    prKey, state: pr.state, observedState: pr.observedState, observedHeadSha: pr.observedHeadSha,
    completedReviews: pr.round, defaultLimit: INSPECTOR_LIMITS.maxRounds, limit,
    remainingReviews: Math.max(0, limit - pr.round), exhausted: pr.round >= limit,
    recoveryEnabled: inspectorRecoveryEnabled(), recoveryConsent: inspectorRecoveryConsent(pr), grant,
  };
}

type GrantRefusal = { ok: false; status: 404 | 409 | 502; error: string };
type GrantResult = { ok: true; grant: InspectorReviewGrant; idempotent: boolean } | GrantRefusal;

function grantRefusal(status: GrantRefusal["status"], error: string): GrantRefusal {
  return { ok: false, status, error };
}

function checkGrant(input: GrantInspectorReviews): GrantResult | { pr: InspectorPr; dir: string } {
  const prior = getInspectorReviewGrant("request", input.requestId);
  if (prior) {
    return prior.prKey === input.prKey && prior.expectedHeadSha === input.expectedHeadSha &&
      prior.additionalReviews === input.additionalReviews && prior.reason === input.reason
      ? { ok: true, grant: prior, idempotent: true }
      : grantRefusal(409, "This request ID already identifies a different grant");
  }
  if (!inspectorRecoveryEnabled()) return grantRefusal(404, "Inspector review recovery is turned off in Settings > Feature flags");
  const pr = getInspectorPr(input.prKey);
  if (!pr) return grantRefusal(404, "No adopted pull request with that key");
  if (pr.state !== "open" || (pr.observedState !== null && pr.observedState !== "OPEN")) {
    return grantRefusal(409, "The adopted pull request is closed");
  }
  if (getInspectorReviewGrant("pr", pr.key)) return grantRefusal(409, "This pull request already received its one recovery grant");
  if (pr.round !== INSPECTOR_LIMITS.maxRounds) return grantRefusal(409, "The default review allowance must be exhausted");
  if (!inspectorRecoveryConsent(pr)) return grantRefusal(409, "Recovery requires Live Inspector consent for this repository");
  const dir = inspectorCheckout(pr);
  if (!dir) return grantRefusal(409, "The owning checkout is unavailable");
  return { pr, dir };
}

/** Called by the operator route after caller and body validation. A grant schedules no work. */
export async function grantInspectorReviews(input: GrantInspectorReviews): Promise<GrantResult> {
  const initial = checkGrant(input);
  if ("ok" in initial) return initial;
  const { pr, dir } = initial;
  if (!await authenticatedLogin(dir)) return grantRefusal(502, "Could not confirm the GitHub account");
  const remote = await fetchPrRefs(dir, pr.owner, pr.repo, pr.number);
  if (!remote.ok || !remote.value) return grantRefusal(502, "Could not confirm the pull request on GitHub");
  if (remote.value.state !== "OPEN") return grantRefusal(409, "The pull request is closed on GitHub");
  if (remote.value.headSha !== input.expectedHeadSha) return grantRefusal(409, "The pull request head changed; check its current head before granting reviews");

  return inTransaction(() => {
    const current = checkGrant(input);
    if ("ok" in current) return current;
    if (current.dir !== dir || current.pr.cwd !== pr.cwd || current.pr.repoRoot !== pr.repoRoot) {
      return grantRefusal(409, "The owning checkout changed; check the pull request again");
    }
    const grantedAt = Date.now();
    const grant: InspectorReviewGrant = { ...input, grantedAt, grantedBy: "operator" };
    insertInspectorReviewGrant(grant);
    // Wake only a backoff earned by the default cap. Failed auth, model and GitHub calls
    // retain their normal retry times. The worker re-observes before doing any review work.
    if (current.pr.lastError === inspectorReviewLimitError(INSPECTOR_LIMITS.maxRounds)) {
      updateInspectorPr(pr.key, { lastError: null, nextAttemptAt: null, failCount: 0, lastFailKind: null }, grantedAt);
    }
    return { ok: true, grant, idempotent: false };
  });
}
