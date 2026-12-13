// What the live-only achievement sources hear from the daemon's hook points.
//
// Like `activity.ts`, this has no state beyond its listeners and imports nothing from the
// tracker, so a hook site deep in the dispatcher, the pull request poller or the Inspector can
// announce a moment without depending on the tracker. The live sources (`sources/live.ts`)
// listen only while the tracker is active; a signal with nobody listening costs nothing, so a
// hook never asks whether achievements are on.
//
// A signal names a moment, never a verdict about the operator: the hook site applies its own
// "who acted" test (`achievementOperatorRequest`) before it sends an operator action.

import type { PrChecks } from "@shared/types.ts";

/** Achievements a hook site unlocks outright: the moment is the whole rule. */
export const SIGNALLED_ACHIEVEMENTS = [
  "tour-guide",
  "shelved-for-later",
  "unstuck",
  "call-sign",
  "line-by-line",
  "second-opinion",
  "away-and-back",
  "equipped",
] as const;
export type SignalledAchievement = (typeof SIGNALLED_ACHIEVEMENTS)[number];

export type AchievementSignal =
  /** One of `SIGNALLED_ACHIEVEMENTS` happened just now. */
  | { type: "achieved"; key: SignalledAchievement }
  /** Foreman's backlog autopilot dispatched (or assigned) a task that opted into it. */
  | { type: "autopilot-dispatch"; taskId: string }
  /**
   * The operator asked for a memory retro: delivered into `sessionId`, or filed or dispatched
   * as `taskId`. Its proposal review is answered later, as an ordinary review.
   */
  | { type: "retro-started"; sessionId: string | null; taskId: string | null }
  /** The pull request poller read a session's pull request: its head and rolled-up checks. */
  | { type: "pr-observed"; url: string; createdAt: number; headSha: string; checks: PrChecks | null; merged: boolean }
  /** The pull request poller saw this pull request merge (into its base, not a held stack). */
  | { type: "pr-merged"; url: string }
  /**
   * The Inspector completed a review round. `findings` is what this round raised, and
   * `ledgerComments` every Inspector comment the pull request carries after it, of any round.
   */
  | { type: "inspector-review"; url: string; round: number; findings: number; ledgerComments: number };

const listeners = new Set<(signal: AchievementSignal) => void>();

/** Announce a moment. Never throws: a failing listener is logged and the hook carries on. */
export function noteAchievementSignal(signal: AchievementSignal): void {
  for (const listener of listeners) {
    try {
      listener(signal);
    } catch (error) {
      console.warn(`[achievements] a ${signal.type} listener failed:`, error);
    }
  }
}

export function onAchievementSignal(listener: (signal: AchievementSignal) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
