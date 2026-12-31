import type { WorkflowSummary } from "../workflow.ts";

/** What `POST /api/workflows/:id/copy-to-v2` answers with. */
export interface CopyToV2Result {
  /** The V2 workflow to open: the new copy, or the V2 version of a built-in. */
  summary: WorkflowSummary;
  /** A built-in isn't copied. Its V2 version ships with Mission Control. */
  builtin: boolean;
  /** What V2 doesn't have, one sentence for each thing the copy goes without. */
  leftOut: string[];
  /** Personas and actions edited since the original was published. The copy has them as they are now. */
  changed: string[];
  /** Why the copy is only a draft although its original is published, or null. */
  unpublished: string | null;
}
