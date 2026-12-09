import type { OutcomeReason, RetroReason, TaskOutcomeValue } from "@shared/outcome-ledger.ts";
import type { TaskKind } from "@shared/types.ts";
import { retroSummary } from "../retro-summary.ts";

/** What the ledger knows about a completion when it classifies it. */
export interface ClassifyInput {
  kind: TaskKind;
  /** A tour's own demo task (`isTourDemoTask`). */
  tourDemo: boolean;
  /** A post-merge retro follow-up task (`retroFollowupForTask`). Its report settles its source's row. */
  retroFollowup: boolean;
  /** Any of the durable correction signals, or the live registry flag. */
  corrections: boolean;
  /** Resolved Inspector findings on the completing episode's pull requests. */
  resolvedFindings: number;
}

export type SkipReason = "resident" | "tour-demo" | "retro-followup";

export type Classification =
  | { record: false; skip: SkipReason }
  | {
      record: true;
      outcome: TaskOutcomeValue | null;
      reason: OutcomeReason;
      retroReasons: RetroReason[];
    };

/**
 * Whether a completion gets a ledger row, and what it says.
 *
 * Pure. The rules run in a fixed order:
 *
 *  1. Exclusions. A resident's retro changes standing instructions, not repository memory; a
 *     tour's demo task never counts; a post-merge retro follow-up settles its SOURCE task's row
 *     instead of getting one of its own.
 *  2. (Phase 2 adds the retro report here, ahead of the evidence: a real retro result is
 *     stronger than the classification. Nothing below moves when it does.)
 *  3. The evidence, combined by `retroSummary()` (`src/server/retro-summary.ts`) - the same
 *     function the dashboard's Run retro offer uses - so the ledger and the offer cannot disagree about why a run is worth a
 *     retro. No summary is a clean run, recorded as `no-lesson` with no model turn.
 *     A summary is `retro-pending`, with its reasons, until a retro reports.
 */
export function classifyCompletion(input: ClassifyInput): Classification {
  if (input.kind === "resident") return { record: false, skip: "resident" };
  if (input.tourDemo) return { record: false, skip: "tour-demo" };
  if (input.retroFollowup) return { record: false, skip: "retro-followup" };

  const summary = retroSummary({ corrections: input.corrections, resolvedFindings: input.resolvedFindings });
  if (!summary) return { record: true, outcome: "no-lesson", reason: "clean", retroReasons: [] };
  return { record: true, outcome: null, reason: "retro-pending", retroReasons: [...summary.reasons] };
}
