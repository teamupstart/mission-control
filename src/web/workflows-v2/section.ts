import type { Session } from "@shared/types.ts";
import type { V2RunAction, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";

/** Do something to the run. Answers whether it worked, so a dialog knows whether to close. */
export type V2Act = (action: V2RunAction, body?: Record<string, unknown>) => Promise<boolean>;

/** What every section of the run page gets. A section that has nothing to show returns null. */
export interface V2SectionProps {
  details: WorkflowV2RunDetails;
  /** The run's session while it is still in the dashboard. */
  session: Session | null;
  /** The action that is being sent, so its button can't be pressed twice. */
  busy: V2RunAction | null;
  /** Why the last action didn't work. The page shows it, and so does a dialog that covers the page. */
  refused: string | null;
  /** Forget it. Call this when a dialog opens, so it never shows why something else didn't work. */
  clearRefused: () => void;
  act: V2Act;
  onOpenSession: (id: string) => void;
}

/** Where a stored diff or an evidence item is served from. */
export function fileUrl(runId: string, key: string): string {
  return `/api/workflows-v2/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(key)}`;
}
