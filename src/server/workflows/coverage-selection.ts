import { WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import { selectWorkflowCoverageClaims, type WorkflowCoverageSelection, type WorkflowSubmission } from "@shared/workflow.ts";
import type { WorkflowStore } from "./store.ts";

type SubmissionHistory = Pick<WorkflowStore, "getSubmission" | "listSubmissions" | "reviewStartRound">;
export type CoverageHistory = SubmissionHistory & Pick<WorkflowStore, "listSubmissionCoverage" | "retiredSubmissionCoverageIds">;

export function previousEvidenceSubmission(store: SubmissionHistory, submission: WorkflowSubmission): WorkflowSubmission | null {
  const previous = submission.parentSubmissionId
    ? store.getSubmission(submission.parentSubmissionId)
    : store.listSubmissions(submission.runId).filter((row) => row.round < submission.round
      || (row.round === submission.round && row.segment < submission.segment)).at(-1) ?? null;
  return previous?.runId === submission.runId && previous.round >= store.reviewStartRound(submission.runId)
      && (previous.round < submission.round || (previous.round === submission.round && previous.segment < submission.segment))
    ? previous : null;
}

/** Nearest earlier submission that actually captured evidence, skipping uncaptured failed shells. */
export function previousCapturedEvidenceSubmission(
  store: SubmissionHistory,
  submission: WorkflowSubmission,
): WorkflowSubmission | null {
  let cursor = previousEvidenceSubmission(store, submission);
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id) && cursor.status === "failed" && !cursor.repositoryFingerprint) {
    visited.add(cursor.id);
    cursor = previousEvidenceSubmission(store, cursor);
  }
  return cursor && !visited.has(cursor.id) ? cursor : null;
}

/** Replay legacy declaration provenance, never timestamps or an inferred semantic winner. */
export function submissionCoverageSelection(store: CoverageHistory, submission: WorkflowSubmission, target?: WorkflowSubmission): WorkflowCoverageSelection | undefined {
  const chain: WorkflowSubmission[] = [];
  const visited = new Set<string>();
  let cursor: WorkflowSubmission | null = submission;
  let previous: WorkflowCoverageSelection | undefined;
  while (cursor) {
    if (visited.has(cursor.id) || chain.length >= 128) return undefined;
    visited.add(cursor.id);
    const parsed = WorkflowContextSnapshotSchema.safeParse(cursor.context);
    if (!parsed.success) return undefined;
    if (parsed.data.coverageSelection) {
      const directSource = previousEvidenceSubmission(store, cursor);
      const capturedSource = previousCapturedEvidenceSubmission(store, cursor);
      const recordedSourceId = parsed.data.coverageSelection.sourceSubmissionId;
      if (recordedSourceId !== (capturedSource?.id ?? null) && recordedSourceId !== (directSource?.id ?? null)) {
        return undefined;
      }
      previous = parsed.data.coverageSelection;
      break;
    }
    chain.push(cursor);
    const directParent = previousEvidenceSubmission(store, cursor);
    if (cursor.parentSubmissionId && !directParent) return undefined;
    cursor = previousCapturedEvidenceSubmission(store, cursor);
  }
  for (const row of chain.reverse()) {
    const context = WorkflowContextSnapshotSchema.parse(row.context);
    previous = selectWorkflowCoverageClaims({
      canonicalCriteria: context.canonicalCriteria,
      criterionMappings: context.criterionMappings,
      coverage: store.listSubmissionCoverage(row.id),
      previous,
      sourceSubmissionId: previousCapturedEvidenceSubmission(store, row)?.id ?? null,
    });
  }
  if (!previous || !target) return previous;
  const retired = store.retiredSubmissionCoverageIds(submission.id, target.id);
  return { ...previous, criteria: previous.criteria.map(row => ({
    ...row, matchedClientCriterionIds: row.matchedClientCriterionIds.filter(id => !retired.has(id)),
  })) };
}
