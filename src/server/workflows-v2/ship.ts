import { NO_MISTAKES_REVIEW_WORKFLOW_ID, v2TwinOf } from "@shared/builtin-workflow.ts";
import type { Session } from "@shared/types.ts";
import { noteKeyFor } from "../registry.ts";
import type { WorkflowRuntimeMutation } from "../workflow-engines/port.ts";
import { deliveryModeIssue, type V2Bindings } from "./bindings.ts";
import type { V2Engine } from "./engine.ts";

const REVIEW = v2TwinOf(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
const SUMMARY = "The operator asked for this review with Ship it.";

type Refusal = Extract<WorkflowRuntimeMutation<never>, { ok: false }>;

/**
 * **Ship it** on V2: bind No-Mistakes Review, if this conversation has no workflow yet, and start
 * its review now. The later reviews wait for you too, as V1's do, because you started this one.
 */
export function shipReview(
  engine: V2Engine, bound: V2Bindings, session: Session, requestId: string,
): WorkflowRuntimeMutation<{ run: { id: string } }> {
  const { store } = engine;
  const version = engine.deps.workflows.getWorkflow(REVIEW)?.currentVersionId;
  if (!version) return { ok: false, reason: "not_found", message: "The built-in No-Mistakes Review workflow is unavailable" } satisfies Refusal;
  const current = store.activeBindingFor(noteKeyFor(session));
  if (current && engine.named(current.workflowVersionId).version?.workflowId !== REVIEW) {
    return { ok: false, reason: "conflict", message: "This conversation already has a different workflow binding. Run it from Workflows." } satisfies Refusal;
  }
  let bindingId = current?.id;
  if (!bindingId) {
    const made = bound.create({
      workflowVersionId: version, sessionId: session.id, triggerMode: "manual",
      deliveryMode: deliveryModeIssue("live", session.cwd, session.repoRoot) ? "preview" : "live",
    });
    if (!made.ok) return made;
    bindingId = made.value.id;
  }
  const binding = store.bindings.get(bindingId)!;
  const open = store.openRunOf(bindingId);
  // Asked twice, or a review is already going: there is nothing more to start.
  const going = store.requested(bindingId, requestId) || (open !== null && open.state !== "working");
  const last = going ? open ?? store.latestRunOf(bindingId) : null;
  if (last) {
    // Remembered, so sending this request again after the review ended starts no second one.
    if (!store.requested(bindingId, requestId)) store.request(bindingId, last.id, requestId, engine.now());
    return { ok: true, value: { run: { id: last.id } }, idempotent: true };
  }
  const run = engine.startRound(binding, "operator", binding.pendingSubmission?.summary ?? SUMMARY);
  store.request(bindingId, run.id, requestId, engine.now());
  return { ok: true, value: { run: { id: run.id } } };
}
