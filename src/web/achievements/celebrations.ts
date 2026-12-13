// The celebration queue: when an unlock may be celebrated, and what one celebration shows.
//
// The daemon decides what unlocked; this decides only when it may play. It reads the store's
// undelivered batches (`pending`), holds while a spoken reply plays or push-to-talk is held, while
// Away mode is on, while a guided tour runs in any window, while achievements are off and while
// the "While you were away" card is open, and otherwise merges everything pending into one
// celebration led by the biggest: a backfill or back-on summary, then a level, then a ladder tier,
// then a one-off. It acknowledges every merged batch as it is shown, so other dashboard windows
// drop them, and plays one chime unless the chime setting is off.
//
// The voice hold has no time limit: it ends when the daemon clears `voice_state`, which it owns.
// Pure apart from `useCelebrations`, so the order, holds and chimes are tested without a DOM
// (`test/achievements-celebrations.test.ts`).

import { useCallback, useEffect, useRef, useState } from "react";
import { parseTierKey, type AchievementBatchView, type AchievementsView } from "@shared/achievements.ts";
import { gatedLevelOf, isTierKey } from "@shared/achievement-celebrations.ts";
import type { VoiceState } from "@shared/voice.ts";
import { playChime, type ChimeKind } from "../lib/chime.ts";

export type CelebrationKind = "ribbon" | "level-up" | "summary";

export interface Celebration {
  kind: CelebrationKind;
  /** Every batch merged into this celebration, each acknowledged as it is shown. */
  batchIds: string[];
  /** Every key the merged batches unlocked, the lead first. */
  keys: string[];
  /** The ribbon's lead unlock; for a dialog, the first key. Null only for an empty summary. */
  lead: string | null;
  /** The lowest level any merged batch started from. */
  levelBefore: number;
  /** The highest level any merged batch reached, or null when the level did not rise. */
  levelReached: number | null;
  /** The backfill or back-on summary this celebration is, with the keys it holds. */
  summary: { kind: "backfill" | "back-on"; keys: string[] } | null;
  /** The live unlocks a summary lists alongside its own. */
  liveKeys: string[];
}

export type CelebrationHold = "speaking" | "push-to-talk" | "away" | "tour" | "off" | "digest";

export interface CelebrationHoldInput {
  voice: VoiceState | null;
  /** Away mode; null until the dashboard's first read, which holds too. */
  away: boolean | null;
  /** A guided tour is running: the daemon-wide window (`view.tourActive`) or this window's own. */
  tourActive: boolean;
  /** The off switch (`view.enabled`). */
  enabled: boolean;
  /** The "While you were away" card is open. */
  digestShowing: boolean;
}

/**
 * Why a celebration must wait right now, or null when it may play. A spoken reply playing is the
 * speech job's `speaking` state; push-to-talk held is `mode === "push-to-talk"` (`pushToTalkSession`
 * only says push-to-talk is configured).
 */
export function celebrationHold(input: CelebrationHoldInput): CelebrationHold | null {
  if (!input.enabled) return "off";
  if (input.voice?.speech.job?.state === "speaking") return "speaking";
  if (input.voice?.mode === "push-to-talk") return "push-to-talk";
  if (input.away !== false) return "away";
  if (input.tourActive) return "tour";
  if (input.digestShowing) return "digest";
  return null;
}

/**
 * A key's weight as a ribbon's lead: a ladder tier beats a one-off, and within each, one a level
 * needs beats one it does not. A higher tier of a ladder beats a lower one.
 */
function leadRank(key: string): number {
  return (isTierKey(key) ? 2 : 0) + (gatedLevelOf(key) === null ? 0 : 1);
}

/** The keys in lead order: the ribbon's lead first, the rest as the daemon listed them. */
export function orderByLead(keys: readonly string[]): string[] {
  const index = new Map(keys.map((key, i) => [key, i]));
  return [...keys].sort((a, b) => {
    const rank = leadRank(b) - leadRank(a);
    if (rank !== 0) return rank;
    const ta = parseTierKey(a);
    const tb = parseTierKey(b);
    if (ta && tb && ta.ladderId === tb.ladderId) return tb.threshold - ta.threshold;
    return index.get(a)! - index.get(b)!;
  });
}

/**
 * Merge every pending batch into one celebration, or null when none is pending. A `backfill` or
 * `back-on` batch makes it that summary dialog, listing the live unlocks alongside; otherwise a
 * level reached makes it the level-up dialog, and anything else a ribbon led by its biggest unlock.
 */
export function mergeCelebration(batches: readonly AchievementBatchView[]): Celebration | null {
  if (batches.length === 0) return null;
  const summaries = batches.filter((batch) => batch.kind !== "live");
  const live = batches.filter((batch) => batch.kind === "live");
  const unique = (keys: string[]) => [...new Set(keys)];
  const liveKeys = unique(live.flatMap((batch) => batch.keys));
  const reached = batches.map((batch) => batch.levelReached).filter((level): level is number => level !== null);
  const levelReached = reached.length > 0 ? Math.max(...reached) : null;
  const levelBefore = Math.min(...batches.map((batch) => batch.levelBefore));
  const batchIds = batches.map((batch) => batch.id);
  if (summaries.length > 0) {
    const summaryKeys = unique(summaries.flatMap((batch) => batch.keys));
    const keys = unique([...summaryKeys, ...liveKeys]);
    return {
      kind: "summary",
      batchIds,
      keys,
      lead: keys[0] ?? null,
      levelBefore,
      levelReached,
      summary: { kind: summaries.some((batch) => batch.kind === "backfill") ? "backfill" : "back-on", keys: summaryKeys },
      liveKeys,
    };
  }
  const keys = orderByLead(liveKeys);
  return {
    kind: levelReached === null ? "ribbon" : "level-up",
    batchIds,
    keys,
    lead: keys[0] ?? null,
    levelBefore,
    levelReached,
    summary: null,
    liveKeys,
  };
}

/** The chime a celebration plays: the longer one when it leads with a level; none when it is off. */
export function celebrationChime(celebration: Celebration, chimeOn: boolean): ChimeKind | null {
  if (!chimeOn) return null;
  return celebration.kind === "level-up" ? "achievement-level" : "achievement";
}

export interface CelebrationQueueDeps {
  /** Acknowledge one batch as shown (`POST /api/achievements/batches/:id/ack`). */
  acknowledge(batchId: string): void;
  chime(kind: ChimeKind): void;
}

export interface CelebrationQueue {
  readonly current: Celebration | null;
  /**
   * Show what is pending, unless something holds it or a celebration is already showing.
   * Returns the celebration it began, after acknowledging each of its batches and playing its
   * chime, or null.
   */
  next(view: AchievementsView | null, hold: CelebrationHold | null, chimeOn: boolean): Celebration | null;
  dismiss(): void;
}

/**
 * The queue's state, kept apart from React so its order of effects is tested directly. A batch is
 * shown once: its id is remembered as it is shown, so the event that acknowledges it arriving late
 * never shows it again.
 */
export function createCelebrationQueue(deps: CelebrationQueueDeps): CelebrationQueue {
  const shown = new Set<string>();
  let current: Celebration | null = null;
  return {
    get current() { return current; },
    next(view, hold, chimeOn) {
      if (current || hold || !view) return null;
      const celebration = mergeCelebration(view.batches.filter((batch) => !shown.has(batch.id)));
      if (!celebration) return null;
      current = celebration;
      for (const id of celebration.batchIds) {
        shown.add(id);
        deps.acknowledge(id);
      }
      const chime = celebrationChime(celebration, chimeOn);
      if (chime) deps.chime(chime);
      return celebration;
    },
    dismiss() { current = null; },
  };
}

/** How long to wait before each retry of a failed acknowledgement. */
export const ACK_RETRY_DELAYS_MS = [1_000, 5_000, 20_000] as const;

/**
 * Tell the daemon a batch was shown. A plain request: achievements record no telemetry action.
 * A network failure or a 5xx is retried after each of `ACK_RETRY_DELAYS_MS`; the celebration is
 * never replayed meanwhile, since the queue already holds the id as shown. A refusal (4xx: the
 * flag went off, or the caller is not the operator) is not retried. A batch left unacknowledged
 * stays `pending` and is celebrated again on the next load, so the final failure is logged.
 */
export async function acknowledgeCelebratedBatch(
  batchId: string,
  post: (url: string) => Promise<Response> = (url) => fetch(url, { method: "POST" }),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  const url = `/api/achievements/batches/${encodeURIComponent(batchId)}/ack`;
  let reason = "";
  for (let attempt = 0; attempt <= ACK_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await wait(ACK_RETRY_DELAYS_MS[attempt - 1]!);
    try {
      const response = await post(url);
      if (response.ok) return true;
      reason = `HTTP ${response.status}`;
      if (response.status < 500) break;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  console.warn(`[achievements] could not acknowledge celebration ${batchId} (${reason}); it shows again on the next load`);
  return false;
}

/**
 * The celebration showing right now, and how to dismiss it. `playChime` keeps the gesture rule:
 * a context the browser has not let start stays silent rather than queueing notes.
 */
export function useCelebrations(view: AchievementsView | null, hold: CelebrationHold | null, chimeOn: boolean): {
  current: Celebration | null;
  dismiss: () => void;
} {
  const queue = useRef<CelebrationQueue | null>(null);
  queue.current ??= createCelebrationQueue({
    acknowledge: (id) => { void acknowledgeCelebratedBatch(id); },
    chime: (kind) => { playChime(kind); },
  });
  const [current, setCurrent] = useState<Celebration | null>(null);

  useEffect(() => {
    const begun = queue.current!.next(view, hold, chimeOn);
    if (begun) setCurrent(begun);
  }, [view, hold, chimeOn, current]);

  // Achievements turned off, or the flag with them: nothing stays on screen.
  useEffect(() => {
    if (view && view.enabled) return;
    queue.current!.dismiss();
    setCurrent(null);
  }, [view]);

  const dismiss = useCallback(() => {
    queue.current!.dismiss();
    setCurrent(null);
  }, []);
  return { current, dismiss };
}
