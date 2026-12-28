import { Clock, TriangleAlert, UserRound, X, type LucideIcon } from "lucide-react";
import type { WorkflowAttention } from "@shared/workflow-attention.ts";
import { Icon } from "./Icon.tsx";

/** What a stopped run asks of the operator: the words, the tone and the icon, in the list and the pane. */
const NEEDS: Record<WorkflowAttention["need"], { label: string; tone: "danger" | "owed" | "stalled"; icon: LucideIcon }> = {
  hard: { label: "Needs a decision", tone: "danger", icon: TriangleAlert },
  failed: { label: "Failed", tone: "danger", icon: X },
  owed: { label: "Your turn", tone: "owed", icon: UserRound },
  stall: { label: "Stalled", tone: "stalled", icon: Clock },
};

export function workflowNeed(need: WorkflowAttention["need"]): (typeof NEEDS)[WorkflowAttention["need"]] {
  return NEEDS[need];
}

/** The need's icon in its tone. `labelled` adds its words for a place that does not print them. */
export function WorkflowNeedIcon({ need, labelled = false }: { need: WorkflowAttention["need"]; labelled?: boolean }): React.JSX.Element {
  const { icon, label, tone } = NEEDS[need];
  return (
    <span className={`workflow-need is-${tone}`}>
      <Icon icon={icon} />
      {labelled && <span className="sr-only">{label}</span>}
    </span>
  );
}
