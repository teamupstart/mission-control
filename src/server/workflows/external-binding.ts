import { BUILTIN_WORKFLOW_ID_PREFIX, builtinWorkflowVersionId, parseBuiltinWorkflowVersionId } from "@shared/builtin-workflow.ts";
import { WORKFLOW_LIMITS } from "@shared/workflow.ts";
import type {
  WorkflowBinding,
  WorkflowBindingClaim,
  WorkflowCaptureExpectation,
  WorkflowDeliveryMode,
  WorkflowExternalSourceKind,
  WorkflowTriggerMode,
  WorkflowVersionId,
} from "@shared/workflow.ts";

// The narrow boundary an external orchestrator crosses to start ONE Workflow run.
//
// Workflow-owned on purpose, and free of any orchestrator's persistence: nothing here may
// import an Ensemble store, and no Workflow module may learn what an ensemble is. What
// crosses the boundary is a bounded reference plus a capture expectation; what comes back
// is durable Workflow identity. That is the whole contract, and it is why a second external
// source later needs a new `WorkflowExternalSourceKind` and nothing else.

/**
 * Where one external result came from, in bounded parts the daemon supplies itself.
 *
 * Both ids are DISPLAY identity: `sourceId` names the record a later UI can link to, and
 * `resultId` distinguishes one result inside it. They are separate fields rather than one
 * pre-joined string so nothing downstream has to split the key apart again.
 */
export interface WorkflowExternalSourceRef {
  kind: WorkflowExternalSourceKind;
  sourceId: string;
  resultId: string;
}

export interface EnsureExternalBindingInput {
  source: WorkflowExternalSourceRef;
  /** The immutable published version. Resolved by the caller; re-validated by the manager. */
  workflowVersionId: WorkflowVersionId;
  /** Whose live conversation to bind. The manager resolves its noteKey server-side. */
  sessionId: string;
  triggerMode?: WorkflowTriggerMode;
  deliveryMode?: WorkflowDeliveryMode;
  maxRepairRounds?: number;
}

export interface ExternalBindingResult {
  binding: WorkflowBinding;
  claim: WorkflowBindingClaim;
  /** True only for the call that actually created the claim and its binding. */
  created: boolean;
}

export interface SubmitExternalInput {
  source: WorkflowExternalSourceRef;
  expectation: WorkflowCaptureExpectation;
  /** Current winner verified by Ensemble, required to reconnect a detached claim. */
  winnerSessionId?: string;
  /** True requests recapture. False replays a saved stale capture or mismatch.
   * Only direct Preview + Manual callers default to recapture. */
  retryFailedCapture?: boolean;
}

/** Why a session may not be claimed right now, in one sentence, or null when it may. */
export type ExternalBindingEligibility = (input: {
  sessionId: string;
  source: WorkflowExternalSourceRef;
}) => string | null;

/**
 * The blocked phases an externally sourced submission may resume capture from.
 *
 * Every one of them is produced by the capture path itself and leaves the round's evidence
 * unwritten, which is what makes resuming the SAME submission correct rather than a way to
 * paper over a run that failed for some other reason.
 */
export const CAPTURE_RESUMABLE_PHASES = [
  "external_artifact_mismatch",
  "capture_interrupted",
  "capture_error",
  "stale_capture",
  "image_evidence_capture",
] as const;

/** Preview stays pinned. Live owns just the initial capture, including incomplete retries. */
export function externalOwnsReview(delivery: WorkflowDeliveryMode, phase: string, initial: boolean): boolean {
  return delivery !== "live" || (initial && (phase === "capturing"
    || CAPTURE_RESUMABLE_PHASES.some(candidate => candidate === phase)));
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function segment(label: string, value: string): string {
  if (!SEGMENT.test(value) || value.length > WORKFLOW_LIMITS.externalSourceSegment) {
    throw new Error(`External workflow source ${label} must be a bounded id without separators`);
  }
  return value;
}

// Both engines' built-in ids. V2's differ only in their prefix, which nothing here can import.
const V2_BUILTIN_PREFIX = "builtin-workflow-v2:";

// Only the final field can be a built-in id. Its fixed prefix contains a colon,
// but the three preceding fields and the slug still cannot contain a separator.
function versionSegment(id: string): string {
  const v2 = id.startsWith(V2_BUILTIN_PREFIX);
  const known = v2 ? BUILTIN_WORKFLOW_ID_PREFIX + id.slice(V2_BUILTIN_PREFIX.length) : id;
  const builtin = parseBuiltinWorkflowVersionId(known);
  if (builtin && id.length <= WORKFLOW_LIMITS.externalSourceSegment) {
    const slug = segment("workflow slug", builtin.workflowId.slice(BUILTIN_WORKFLOW_ID_PREFIX.length));
    if (builtinWorkflowVersionId(slug, builtin.version) === known) return id;
  }
  return segment("workflow version id", id);
}

/**
 * Derive the opaque, stable idempotency key for one external result.
 *
 * Every variable segment is validated to exclude the separator, so two different references cannot
 * spell the same key by putting a colon inside an id. The daemon derives this itself and no
 * reader parses it back: the ids a UI needs are stored beside it in their own columns.
 */
export function externalSourceKey(
  source: WorkflowExternalSourceRef,
  workflowVersionId: WorkflowVersionId,
): string {
  const key = [
    segment("kind", source.kind),
    segment("id", source.sourceId),
    "result",
    segment("result id", source.resultId),
    "workflow",
    versionSegment(workflowVersionId),
  ].join(":");
  if (key.length > WORKFLOW_LIMITS.externalSourceKey) {
    throw new Error("External workflow source key exceeds its durable bound");
  }
  return key;
}
