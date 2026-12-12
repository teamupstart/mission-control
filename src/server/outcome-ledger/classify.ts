import type { OutcomeReason, RetroReason, RetroReportResult, TaskOutcomeValue } from "@shared/outcome-ledger.ts";
import type { TaskKind } from "@shared/types.ts";
import { retroSummary } from "../retro-summary.ts";

/**
 * How each retro report result settles a row. The one statement of it: a report filed after
 * completion settles the row it attaches to through this, and a report filed before completion
 * reaches the row through `classifyCompletion`, which reads the same table.
 */
export const REPORT_SETTLEMENT: Readonly<Record<RetroReportResult, { outcome: TaskOutcomeValue; reason: OutcomeReason }>> = {
  committed: { outcome: "lesson", reason: "committed" },
  "none-approved": { outcome: "no-lesson", reason: "none-approved" },
  dismissed: { outcome: "dismissed", reason: "dismissed" },
  "nothing-to-propose": { outcome: "no-lesson", reason: "nothing-to-propose" },
};

/** How a post-merge follow-up that completed with no approved change, and no report, settles its source row. */
export const NO_CHANGE_SETTLEMENT = { outcome: "no-lesson", reason: "no-change" } as const satisfies {
  outcome: TaskOutcomeValue;
  reason: OutcomeReason;
};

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
  /** The result of a retro report waiting for this completion (filed while the task ran), if any. */
  report?: RetroReportResult | null;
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
 *  2. A retro report waiting for this completion settles the row from its result
 *     (`REPORT_SETTLEMENT`), ahead of the evidence: a real retro result is stronger than the
 *     classification. The reasons are still the evidence's, because they say why the run was
 *     worth a retro, not what it taught.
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
  const retroReasons: RetroReason[] = summary ? [...summary.reasons] : [];
  if (input.report) return { record: true, ...REPORT_SETTLEMENT[input.report], retroReasons };
  if (!summary) return { record: true, outcome: "no-lesson", reason: "clean", retroReasons };
  return { record: true, outcome: null, reason: "retro-pending", retroReasons };
}
