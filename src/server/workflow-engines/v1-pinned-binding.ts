import type { WorkflowBinding } from "@shared/workflow.ts";
import type { PinnedBinding } from "./port.ts";

/** The immutable V1 binding snapshot pinned across a runtime transfer. */
export type V1TransferBinding = Pick<
  WorkflowBinding,
  | "id"
  | "workflowVersionId"
  | "sessionId"
  | "noteKey"
  | "sessionCwd"
  | "sessionRepoRoot"
  | "repoRoot"
  | "triggerMode"
  | "deliveryMode"
  | "maxRepairRounds"
>;

export function v1TransferBinding(binding: WorkflowBinding): V1TransferBinding {
  const {
    id,
    workflowVersionId,
    sessionId,
    noteKey,
    sessionCwd,
    sessionRepoRoot,
    repoRoot,
    triggerMode,
    deliveryMode,
    maxRepairRounds,
  } = binding;
  return {
    id,
    workflowVersionId,
    sessionId,
    noteKey,
    sessionCwd,
    sessionRepoRoot,
    repoRoot,
    triggerMode,
    deliveryMode,
    maxRepairRounds,
  };
}

/** Sole encoder of V1's opaque `PinnedBinding.revision` token. */
export function encodeV1PinnedBinding(binding: V1TransferBinding): PinnedBinding {
  return {
    engine: "v1",
    bindingId: binding.id,
    revision: JSON.stringify(binding),
    sessionId: binding.sessionId,
  };
}

/**
 * Sole decoder of V1's opaque `PinnedBinding.revision` token.
 * Returns `null` when any V1 pin carries a corrupt or mismatched revision.
 */
export function decodeV1PinnedBindings(pinned: readonly PinnedBinding[]): V1TransferBinding[] | null {
  const out: V1TransferBinding[] = [];
  for (const item of pinned) {
    if (item.engine !== "v1") continue;
    try {
      const parsed = JSON.parse(item.revision) as V1TransferBinding;
      if (!parsed || typeof parsed !== "object" || parsed.id !== item.bindingId) return null;
      out.push(parsed);
    } catch {
      return null;
    }
  }
  return out;
}
