import type { HomeDispatchFix } from "@shared/home-dispatch.ts";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKFLOW_LIMITS, type WorkflowRunDetail, type WorkflowRunSummary } from "@shared/workflow.ts";
import { recoveryChoicesFor, type RecoveryChoice } from "@shared/workflow-recovery-moves.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// What a blocked workflow run offers a headless client. Its own module so the inbox can list the
// fixes and the fix route can run one without either importing the other.
// The offer is the dashboard's own recovery logic (`recoveryChoicesFor`, which the session recovery
// preview reads too); nothing here words, orders or re-derives a move.

/** The rounds a grant may add: at least one, at most what the workflow's limit leaves. */
export function grantRange(detail: WorkflowRunDetail): { suggested: number; min: number; max: number } {
  return {
    suggested: detail.summary.recovery?.grantRounds ?? 0,
    min: 1,
    max: Math.max(0, WORKFLOW_LIMITS.repairRoundsMax - detail.summary.maxRepairRounds),
  };
}

function fixOf(detail: WorkflowRunDetail, choice: RecoveryChoice): HomeDispatchFix {
  const { confirmation } = choice;
  return {
    id: choice.id,
    role: choice.role,
    label: choice.label,
    explanation: choice.explanation,
    confirmation: confirmation
      ? {
          title: confirmation.title,
          body: confirmation.body,
          confirmLabel: confirmation.confirmLabel,
          confirmHint: confirmation.confirmHint,
          ...(confirmation.danger !== undefined ? { danger: confirmation.danger } : {}),
          ...(confirmation.requirePhrase !== undefined ? { requirePhrase: confirmation.requirePhrase } : {}),
        }
      : null,
    ...(choice.mode === "session"
      ? { requestId: choice.request.parameters.requestId, runnable: true }
      : { runnable: false, reason: choice.reason }),
    ...(choice.kind === "grant-rounds" ? { grant: grantRange(detail) } : {}),
  };
}

/**
 * The fixes a run offers a headless client, or `null` when it offers none.
 *
 * Read only for a run whose summary says it is blocked: every other status offers nothing
 * (`recoveryChoicesFor` returns null for it), so the run's detail is never loaded for them and an
 * inbox read of a busy fleet costs what it did before.
 */
export function fixesFor(
  deps: Pick<HomeDispatchDeps, "workflows">,
  run: Pick<WorkflowRunSummary, "id" | "status">,
): { runId: string; fixes: HomeDispatchFix[] } | null {
  if (run.status !== "blocked" || !featureEnabled(HEADLESS_MODE_FLAG_ID)) return null;
  const found = deps.workflows?.run(run.id);
  if (found?.kind !== "found") return null;
  const offer = recoveryChoicesFor(found.detail);
  return offer ? { runId: run.id, fixes: offer.choices.map((choice) => fixOf(found.detail, choice)) } : null;
}
