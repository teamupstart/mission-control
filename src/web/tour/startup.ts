import { ANNOUNCED_TOURS } from "@shared/protocol.ts";
import type { TourId } from "./contracts.ts";

/** App's document-lifetime latch is settled only by an opening, a launch, or disabled startup. */
export function startupTourDecision(state: {
  handled: boolean;
  hydrated: boolean;
  enabled: boolean;
  /**
   * The profile is owed an announcement of a new tour. It opens the picker once even when the
   * saved preference is off: that opt-out was made about the catalog the operator had seen.
   */
  announcing: boolean;
  hasTours: boolean;
  busy: boolean;
}): "wait" | "settle" | "open" {
  if (state.handled || !state.hydrated) return "wait";
  if (!(state.enabled || state.announcing) || !state.hasTours) return "settle";
  return state.busy ? "wait" : "open";
}

/** `ANNOUNCED_TOURS`, held to the tour union: an id that names no tour fails to compile here. */
const ANNOUNCEMENTS: readonly TourId[] = ANNOUNCED_TOURS satisfies readonly TourId[];

/**
 * The tour the startup picker owes this profile an announcement of, or null.
 *
 * The newest one wins when several are owed, and only a tour the catalog actually offers can
 * be announced - a featured row the picker cannot draw would be an opening that says nothing.
 */
export function pendingTourAnnouncement(
  announced: readonly string[],
  available: readonly TourId[],
): TourId | null {
  for (let index = ANNOUNCEMENTS.length - 1; index >= 0; index -= 1) {
    const id = ANNOUNCEMENTS[index]!;
    if (!announced.includes(id) && available.includes(id)) return id;
  }
  return null;
}

/**
 * Before the first snapshot a flag's default can disagree with a stored choice. Wait if any
 * gated announcement is owed, even when another tour is available. The picker features the
 * newest eligible tour and records every eligible announcement together.
 */
export function announcementAwaitsFlags(
  announced: readonly string[],
  gated: readonly TourId[],
): boolean {
  return ANNOUNCEMENTS.some((id) => gated.includes(id) && !announced.includes(id));
}

/**
 * The record after a picker opening has announced what was owed: every announced tour the
 * catalog offered seen.
 *
 * The patch is the complete list as this window knows it; the daemon adds it to what it stores
 * (`setUiConfig`), so a window with fewer tours to offer cannot drop one another window recorded.
 * Ids this build does not know - a tour a newer build announced - are kept, so a downgrade and
 * upgrade never announces the same tour twice. A tour the catalog could not draw - voice
 * practice while Voice is off - stays owed, so turning Voice on later still
 * announces it.
 */
export function recordTourAnnouncements(
  announced: readonly string[],
  available: readonly TourId[] = ANNOUNCEMENTS,
): string[] {
  return [...new Set([...announced, ...ANNOUNCEMENTS.filter((id) => available.includes(id))])];
}


/**
 * The daemon's record with this browser's owed announcements taken back out of it: what the
 * startup picker reads after a midway dismissal. Owed ids only ever make a tour owed again;
 * they never mark one as seen.
 */
export function withOwedAnnouncements(
  announced: readonly string[],
  owed: readonly string[],
): readonly string[] {
  return owed.length ? announced.filter((id) => !owed.includes(id)) : announced;
}
