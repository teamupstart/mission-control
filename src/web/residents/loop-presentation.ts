import { residentAwakeAt, residentSleepingUntil, residentWakeOpeningLabel } from "@shared/resident-schedule.ts";
import { residentLoops, type ResidentLoopStatus, type ResidentRunSummary } from "@shared/residents.ts";
import { reportBucket } from "@shared/session.ts";
import type { Session } from "@shared/types.ts";
import type { ResidentControlAction } from "./api.ts";
import type { ResidentSessionMark } from "./marker.ts";

export type ResidentLoopDetails = ResidentLoopStatus & Partial<Pick<ResidentRunSummary, "compaction" | "settings">>;

export const RESIDENT_LOOP_CONTROLS_LABEL = "Resident controls";

/** The same status text feeds the card and the fleet filter. */
export function residentLoopPresentation(loop: ResidentLoopDetails, session: Session | null | undefined, now: number) {
  const held = loop.loopState !== "paused" && session != null && reportBucket(session) === "needs-you";
  // On call (loop off): no cadence, iteration count or next wake to tell. Between turns it
  // stands by until the operator writes, answers or resolves a review.
  if (loop.settings && !residentLoops(loop.settings.loop)) return onCallPresentation(loop, held);
  // A wake can be held until the next window while the resident is still awake in this one.
  const waiting = !held && loop.loopState === "waiting";
  const heldUntil = waiting ? residentSleepingUntil(loop.settings?.schedule, loop.nextWakeAt, now) : null;
  const asleep = waiting && !residentAwakeAt(loop.settings?.schedule, now);
  const wakesAt = heldUntil ?? (asleep ? loop.nextWakeAt : null);
  const remaining = loop.nextWakeAt === null ? null : Math.max(0, Math.ceil((loop.nextWakeAt - now) / 1000));
  const label = held ? "waiting on you" : asleep ? "asleep" : loop.loopState;
  const iteration = `iteration ${loop.iteration}`;
  const next = held || remaining === null ? null
    : wakesAt !== null ? `wakes ${residentWakeOpeningLabel(wakesAt, now)}`
      : `next in ${remaining < 60 ? `${remaining}s` : `${Math.ceil(remaining / 60)}m`}`;
  const queued = loop.runRequestedAt === null ? null : "run queued";
  const reasons = [loop.pauseReason, loop.wakeReason].filter((reason): reason is string => !!reason);
  const compaction = loop.compaction && [
    { label: "Compaction before wakes", status: loop.compaction.betweenIterations ? "active" : "unavailable" },
    { label: "Native backstop", status: loop.compaction.nativeBackstop ? "active" : "unavailable" },
  ];
  return {
    tone: asleep ? "asleep" : loop.loopState,
    label, iteration, next, queued, reasons, compaction,
    summary: [label, iteration, next, queued, ...reasons].filter(Boolean).join(" · "),
    compactionSummary: compaction?.map(({ label, status }) => `${label}: ${status}.`).join(" "),
  };
}

function compactionLayers(loop: ResidentLoopDetails) {
  return loop.compaction && [
    { label: "Compaction before wakes", status: loop.compaction.betweenIterations ? "active" : "unavailable" },
    { label: "Native backstop", status: loop.compaction.nativeBackstop ? "active" : "unavailable" },
  ];
}

function onCallPresentation(loop: ResidentLoopDetails, held: boolean) {
  const label = held ? "waiting on you" : loop.loopState === "waiting" ? "standing by" : loop.loopState;
  const reasons = [loop.pauseReason, loop.wakeReason].filter((reason): reason is string => !!reason);
  const compaction = compactionLayers(loop);
  return {
    tone: loop.loopState === "waiting" && !held ? "standing-by" : loop.loopState,
    label, iteration: null, next: null, queued: null, reasons, compaction,
    summary: [label, ...reasons].filter(Boolean).join(" · "),
    compactionSummary: compaction?.map(({ label, status }) => `${label}: ${status}.`).join(" "),
  };
}

export function residentLoopSearchFields(loop: ResidentLoopDetails, session: Session | null, now: number): string[] {
  const { summary, compactionSummary } = residentLoopPresentation(loop, session, now);
  return compactionSummary ? [summary, compactionSummary] : [summary];
}

export function residentLoopActions(mark: ResidentSessionMark, restartOnSameProfile = false): { label: string; action: ResidentControlAction }[] {
  if (!mark.loop) return [];
  // On call there is no loop to pause or run: the operator's message is what wakes it.
  const actions: { label: string; action: ResidentControlAction }[] = residentMarkOnCall(mark) ? [] : [
    mark.loop.loopState === "paused" ? { label: "Resume", action: "resume" } : { label: "Pause", action: "pause" },
    mark.loop.runRequestedAt === null ? { label: "Run now", action: "run-now" } : { label: "Cancel queued run", action: "cancel-run-now" },
  ];
  if (mark.changedTo !== null) actions.push({ label: "Restart on new profile", action: "restart" });
  else if (restartOnSameProfile) actions.push({ label: "Restart resident", action: "restart" });
  return actions;
}

/** Whether a run's pinned revision has the loop off. */
export function residentMarkOnCall(mark: ResidentSessionMark): boolean {
  return !!mark.loop?.settings && !residentLoops(mark.loop.settings.loop);
}
