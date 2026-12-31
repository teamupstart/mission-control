import { V2_SUBMIT_LIMITS } from "@shared/workflow-v2/requests.ts";
import type { EnsembleExternalWorkflowPort, WorkflowRuntimeMutation } from "../workflow-engines/port.ts";
import { deliveryModeIssue, type V2Bindings } from "./bindings.ts";
import type { V2Engine } from "./engine.ts";
import { externalSourceKey, type WorkflowLibrary } from "./library.ts";
import type { BindingRow } from "./store.ts";

// An ensemble hands its winner over. It has put the winner's checkout back to the chosen commit
// already, and V2 reviews what is there: a winner that moved on is reviewed as it is now, so
// nothing here compares commits, and no hand-over ever fails because of one.
//
// The ensemble names each hand-over with a key. The binding made for it remembers the key, and so
// does the round it starts, so asking twice, or again after a restart, finds the same run.

type Refusal = Extract<WorkflowRuntimeMutation<never>, { ok: false }>;
const refuse = (reason: Refusal["reason"], message: string): Refusal => ({ ok: false, reason, message });

const CLAIM = "ensemble";

export function createEnsembleHandoff({ engine, bound, workflows }: {
  engine: V2Engine; bound: V2Bindings; workflows: WorkflowLibrary;
}): EnsembleExternalWorkflowPort {
  const { store } = engine;

  const claimOf = (sourceKey: string): BindingRow | null => {
    const claim = store.events.first("kind = ? AND json_extract(data_json, '$.sourceKey') = ?", CLAIM, sourceKey);
    return claim && store.bindings.get(claim.bindingId);
  };

  /**
   * The run that reviews the winner. It is the ensemble's own, or one that the session started
   * itself in the moment between the binding and the hand-over: that has the same work in it.
   */
  const handedOver = (binding: BindingRow): { run: { id: string }; submission: { id: string } } | null => {
    const run = store.runs.first("binding_id = ? ORDER BY created_at, rowid", binding.id);
    const round = run && store.roundOf(run.id, 1);
    return round ? { run: { id: run.id }, submission: { id: round.id } } : null;
  };

  return {
    reviewsWithoutDelivery: true,

    acceptedExternalReceipt(bindingId, sourceKey) {
      const binding = claimOf(sourceKey);
      const accepted = binding?.id === bindingId ? handedOver(binding) : null;
      return accepted && { runId: accepted.run.id, submissionId: accepted.submission.id };
    },

    skipExternalHandoff(_bindingId, sourceKey) {
      const binding = claimOf(sourceKey);
      if (!binding) return { ok: true, value: null };
      // Also after you unbound it: the review did start, and the ensemble has to hear that.
      if (handedOver(binding)) {
        return refuse("conflict", "The review of this result has started already. Retry finalization to go on with it.");
      }
      if (binding.state === "archived") return { ok: true, value: null };
      const removed = bound.remove(binding.id);
      return removed.ok ? { ok: true, value: null } : removed;
    },

    ensureExternalBinding({ source, workflowVersionId, sessionId }) {
      const sourceKey = externalSourceKey(source, workflowVersionId);
      const claimed = claimOf(sourceKey);
      if (claimed) return { ok: true, value: { binding: bound.wire(claimed), created: false }, idempotent: true };
      return store.write(() => {
        // The ensemble was started with this version, so the flag no longer has a say in it.
        const made = bound.create({ workflowVersionId, sessionId }, true);
        if (!made.ok) return made;
        store.event(made.value.id, null, CLAIM, "An ensemble chose this session's work.", engine.now(), { sourceKey });
        return { ok: true, value: { binding: made.value, created: true } };
      });
    },

    async submitExternal(bindingId, { source, summary }) {
      const binding = store.bindings.get(bindingId);
      if (!binding) return refuse("not_found", "No such workflow binding");
      const sourceKey = externalSourceKey(source, binding.workflowVersionId);
      if (claimOf(sourceKey)?.id !== bindingId) return refuse("conflict", "This workflow was bound for another result.");
      const already = handedOver(binding);
      if (already) return { ok: true, value: already, idempotent: true };
      if (binding.state !== "active") return refuse("inactive_binding", "The workflow was unbound from the winning session. Skip the workflow handoff.");
      if (!engine.sessionOf(binding)) return refuse("session_unavailable", "The winning session is gone. Reconnect it and retry, or skip the workflow handoff.");
      const text = summary ?? "An ensemble chose this session's work.";
      engine.startRound(binding, sourceKey as `ensemble:${string}`, text.slice(0, V2_SUBMIT_LIMITS.summaryChars));
      return { ok: true, value: handedOver(binding)! };
    },

    // Only a capture that didn't match its commit is restored, and V2 has none. The ensemble
    // resets a checkout when this is null, so it never is.
    externalRestoreIssue: () => "This workflow reviews the winner's checkout as it is. Retry finalization without restoring it.",

    version: (workflowId, version) => workflows.getWorkflowVersion(workflowId, version),
    externalBindingIssue: ({ deliveryMode }, repoRoot) => deliveryModeIssue(deliveryMode, repoRoot, repoRoot),
    workflowName: (workflowId) => workflows.getWorkflow(workflowId)?.name ?? null,
  };
}
