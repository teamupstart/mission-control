import { useEffect, useRef, useState } from "react";
import type { WorktreeActionPreview, WorktreeRiskKey } from "@shared/worktrees.ts";

export interface ActionDialogState {
  dialog: React.RefObject<HTMLDivElement | null>;
  isAcknowledged: (key: WorktreeRiskKey) => boolean;
  acknowledge: (key: WorktreeRiskKey, checked: boolean) => void;
  /** Every acknowledgement this preview asks for is ticked. */
  acknowledged: boolean;
  /** The ticked keys this preview asks for, which is what Execute sends. */
  acknowledgements: WorktreeRiskKey[];
}

/**
 * What every worktree preview dialog shares: focus starts inside it and Tab stays there, and a
 * rebuilt preview starts with nothing acknowledged, because its risks may be different ones.
 */
export function useActionDialog(preview: WorktreeActionPreview): ActionDialogState {
  const dialog = useRef<HTMLDivElement>(null);
  const [acks, setAcks] = useState<Set<WorktreeRiskKey>>(new Set());
  const acknowledgementSignature = preview.requiredAcknowledgements.join(",");
  useEffect(() => {
    setAcks(new Set());
  }, [preview.token, acknowledgementSignature]);
  useEffect(() => {
    const root = dialog.current;
    if (!root) return;
    const focusable = () => [...root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), summary, [tabindex="0"]')];
    focusable()[0]?.focus();
    function trap(event: KeyboardEvent): void {
      if (event.key !== "Tab") return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    root.addEventListener("keydown", trap);
    return () => root.removeEventListener("keydown", trap);
  }, []);
  return {
    dialog,
    isAcknowledged: (key) => acks.has(key),
    acknowledge: (key, checked) => setAcks((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    }),
    acknowledged: preview.requiredAcknowledgements.every((key) => acks.has(key)),
    acknowledgements: [...acks].filter((key) => preview.requiredAcknowledgements.includes(key)),
  };
}
