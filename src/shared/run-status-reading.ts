/**
 * The part of `GET /dispatch/runs/:taskId` that a client with no schema library reads: the outcome and
 * the strings a notice shows. `RunStatusSchema` (`home-dispatch-run.ts`) takes its outcome list from
 * here, so a new outcome is added in one place and a reader cannot silently drop it. Browser safe, and
 * small on purpose: the mod's bundle is size capped and cannot take zod's schemas for this.
 */
export const RUN_STATUS_OUTCOMES = ["starting", "running", "refused", "finished"] as const;
export type RunStatusOutcome = (typeof RUN_STATUS_OUTCOMES)[number];

export interface RunStatusReading {
  outcome: RunStatusOutcome;
  /** The daemon's reason, as it gave it, when it gave one. */
  reason?: string;
  callSign?: string;
  title: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The reading of a status answer, or `null` when it is not one this build knows. */
export function readRunStatus(value: unknown): RunStatusReading | null {
  if (value === null || typeof value !== "object") return null;
  const status = value as { outcome?: unknown; reason?: unknown; task?: unknown };
  const outcome = RUN_STATUS_OUTCOMES.find((known) => known === status.outcome);
  if (outcome === undefined) return null;
  const task = status.task !== null && typeof status.task === "object" ? (status.task as { title?: unknown; callSign?: unknown }) : {};
  const reason = text(status.reason);
  const callSign = text(task.callSign);
  return { outcome, title: text(task.title) ?? "", ...(reason === undefined ? {} : { reason }), ...(callSign === undefined ? {} : { callSign }) };
}
