import type { Session } from "@shared/types.ts";
import type { V2RunAction, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";

/** What every section of the run page gets. A section that has nothing to show returns null. */
export interface V2SectionProps {
  details: WorkflowV2RunDetails;
  /** The run's session while it is still in the dashboard. */
  session: Session | null;
  /** The action that is being sent, so its button can't be pressed twice. */
  busy: V2RunAction | null;
  act: (action: V2RunAction, body?: Record<string, unknown>) => void;
  onOpenSession: (id: string) => void;
}
