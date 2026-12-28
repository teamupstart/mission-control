import { useMemo, useState } from "react";
import type { WorktreeActionRequest, WorktreeOperationView, WorktreeRiskKey } from "@shared/worktrees.ts";
import { changeSelection } from "./lib/worktree-selection.ts";
import type { WorktreesState } from "./useWorktrees.ts";

export type RequestWorktreeAction = (request: WorktreeActionRequest, source: HTMLButtonElement) => void;

export interface WorktreeActions {
  /** Exactly the slots the operator ticked, across every repository. */
  selected: ReadonlySet<string>;
  /** How many of them can no longer be deleted: gone, or already covered by a cleanup. */
  unavailable: number;
  /** How many slots the last tick could not add because the selection was full. */
  refused: number;
  select: (slotIds: string[], selected: boolean) => void;
  clearSelection: () => void;
  /** Slots a queued or running cleanup already covers. No second one may be started on them. */
  pendingBySlot: ReadonlyMap<string, WorktreeOperationView>;
  pendingPaths: ReadonlySet<string>;
  /** Ask for a preview. `retryOf` names the failed operation this one retries. */
  request: (request: WorktreeActionRequest, source: HTMLButtonElement, retryOf?: string | null) => void;
  /** Rebuild the open preview's request from current state. */
  refreshPreview: () => void;
  close: () => void;
  execute: (acks: WorktreeRiskKey[]) => void;
}

/**
 * The selection and the preview's life in Settings > Worktrees, shared by both of its layouts so
 * the safety rules around a preview are written once.
 */
export function useWorktreeActions(state: WorktreesState): WorktreeActions {
  const { inventory, preview, operations } = state;
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [lastRequest, setLastRequest] = useState<WorktreeActionRequest | null>(null);
  // The failed operation the open preview is retrying. Its report - and the fixed set of
  // slots it left - stays on screen until that retry is accepted, so a cancelled or failed
  // retry never loses it.
  const [retrying, setRetrying] = useState<string | null>(null);
  // The selection is exactly what the operator ticked, and it is never narrowed behind their
  // back. A slot that vanished or picked up a cleanup of its own stays in it and is counted
  // as unavailable, so the bulk preview still names it and the server blocks the changed set;
  // only clearing, unticking, or a successful bulk Execute removes an id.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState(0);

  const pendingBySlot = useMemo(() => {
    const pending = new Map<string, WorktreeOperationView>();
    for (const operation of operations) {
      if (operation.state === "failed") continue;
      for (const target of operation.targets) if (target.provider === "mission") pending.set(target.id, operation);
    }
    return pending;
  }, [operations]);
  const pendingPaths = useMemo(() => new Set(operations
    .filter((operation) => operation.state !== "failed")
    .flatMap((operation) => operation.targets.map((target) => target.path))), [operations]);
  const unavailable = useMemo(() => {
    const destroyable = new Set(inventory?.repositories.flatMap((repo) => repo.slots)
      .filter((slot) => slot.actions.includes("destroy") && !pendingBySlot.has(slot.id))
      .map((slot) => slot.id) ?? []);
    return [...selected].filter((id) => !destroyable.has(id)).length;
  }, [selected, inventory, pendingBySlot]);

  function select(slotIds: string[], next: boolean): void {
    const change = changeSelection(selected, slotIds, next);
    setSelected(change.next);
    setRefused(change.refused);
  }

  function clearSelection(): void {
    setSelected(new Set());
    setRefused(0);
  }

  function request(next: WorktreeActionRequest, source: HTMLButtonElement, retryOf: string | null = null): void {
    setTrigger(source);
    setLastRequest(next);
    setRetrying(retryOf);
    void state.requestPreview(next);
  }

  function close(): void {
    setRetrying(null);
    state.discardPreview();
    trigger?.focus();
    setTrigger(null);
  }

  function execute(acks: WorktreeRiskKey[]): void {
    const submitted = preview?.request;
    const retried = retrying;
    void state.executePreview(acks).then((ok) => {
      if (!ok) return;
      // The retry was accepted and now has its own record; the old report has served its purpose.
      if (retried) void state.dismissOperation(retried);
      setRetrying(null);
      if (submitted?.action === "destroy" && submitted.target.kind === "slots") clearSelection();
      trigger?.focus();
      setTrigger(null);
    });
  }

  return {
    selected, unavailable, refused, select, clearSelection, pendingBySlot, pendingPaths,
    request, refreshPreview: () => { if (lastRequest) void state.requestPreview(lastRequest); }, close, execute,
  };
}
