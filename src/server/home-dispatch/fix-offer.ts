import { workflowStageLedgerEnabled } from "../workflows/stage-ledger.ts";
import { SCOPED_STAGE_FIX_CONTRACT, SCOPED_STAGE_FIX_UPDATE, type HomeDispatchFix } from "@shared/home-dispatch.ts";
import { canMessage } from "@shared/pane.ts";
import { HEADLESS_MODE_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKFLOW_LIMITS, type WorkflowRunDetail, type WorkflowRunSummary } from "@shared/workflow.ts";
import { recoveryChoicesFor, recoveryRequestId, workflowAttentionMoves, type WorkflowAttentionMove, type RecoveryChoice } from "@shared/workflow-recovery-moves.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Both the inbox and the POST resolve the same offer. Only the daemon sees the actual request.
export const fixOfferSource = { choicesFor: recoveryChoicesFor };

type Offer = { fix: HomeDispatchFix; request: WorkflowAttentionMove["request"] };
type FixDeps = Pick<HomeDispatchDeps, "workflows" | "registry">;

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

export function offeredMoves(deps: FixDeps, detail: WorkflowRunDetail, cards: boolean, contract?: string): Offer[] {
  if (!cards) {
    return (fixOfferSource.choicesFor(detail)?.choices ?? []).map(choice => ({
      fix: fixOf(detail, choice), request: choice.mode === "session" ? choice.request : null,
    }));
  }
  const { attention, publishable } = detail.summary;
  if (!attention) return [];
  const owner = detail.binding.sessionId && deps.registry.getSession(detail.binding.sessionId);
  return workflowAttentionMoves(detail, { publishable: publishable ?? null, canMessage: !!owner && canMessage(owner),
    stageLedger: workflowStageLedgerEnabled() })
    .map(({ id, label, input, request, link, explanation }, index): Offer => {
      const fix: HomeDispatchFix = {
        id, label, input, role: index === 0 ? "primary" : "alternative",
        explanation: explanation ?? "", confirmation: null, runnable: false,
      };
      if (request?.action === "skip-stage") {
        fix.contract = SCOPED_STAGE_FIX_CONTRACT;
        if (contract !== fix.contract) {
          fix.reason = SCOPED_STAGE_FIX_UPDATE;
          return { fix, request: null };
        }
      }
      if (input === "evidence-packet" || !request) {
        fix.reason = input === "evidence-packet"
          ? "The pane cannot compose the evidence packet this fix needs."
          : "Open Settings in Mission Control.";
        if (link) fix.link = link;
        return { fix, request: null };
      }
      // Fixed session messages have no HTTP replay key. Give the pane a stop-scoped identity
      // for stale checks and replay without adding a parameter to the message route.
      fix.requestId = recoveryRequestId(attention.stopKey, id, request);
      fix.runnable = true;
      if (input === "grant-count") fix.grant = grantRange(detail);
      return { fix, request };
    });
}

/** Skip the detail read for every run without an offer. */
export function fixesFor(
  deps: FixDeps,
  run: Pick<WorkflowRunSummary, "id" | "status" | "attention"> & Partial<Pick<WorkflowRunSummary, "updatedAt">>,
  sharedDetail?: WorkflowRunDetail | null,
  contract?: string,
): { runId: string; fixes: HomeDispatchFix[] } | null {
  if (!featureEnabled(HEADLESS_MODE_FLAG_ID)) return null;
  const cards = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID);
  if (cards ? !run.attention : run.status !== "blocked") return null;
  const found = sharedDetail === undefined ? deps.workflows?.run(run.id) : null;
  const detail = sharedDetail ?? (found?.kind === "found" ? found.detail : null);
  if (!detail || (run.attention && (run.attention.stopKey !== detail.summary.attention?.stopKey
    || (workflowStageLedgerEnabled() && "updatedAt" in run && run.updatedAt !== detail.summary.updatedAt)))) return null;
  const fixes = offeredMoves(deps, detail, cards, contract).map(({ fix }) => fix);
  return fixes.length ? { runId: run.id, fixes } : null;
}
