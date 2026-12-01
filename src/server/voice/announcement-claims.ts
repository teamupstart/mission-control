import { openDb } from "../db.ts";

// The one owner of `voice_announcements`: the at-most-once rule for every spoken announcement,
// whatever produced it. The speech manager admits a job only when its logical event key is newly
// claimed, and hands its audio to a listener only after recording the handoff here, so an inbox
// notice, a direct answer and a work acknowledgment all share one claim implementation and one
// retention rule. A row holds the key and its times, never the words.

/** Claims older than this are pruned. Producers announce an event only when it is first filed. */
export const ANNOUNCEMENT_CLAIM_RETENTION_MS = 30 * 24 * 60 * 60_000;

export interface AnnouncementClaims {
  /** Claim a logical event. False when it was already claimed: it is never heard again. */
  admit(eventKey: string): boolean;
  /** Record the handoff before a listener can receive audio. False when it was already handed off. */
  handOff(eventKey: string): boolean;
  /** Whether a listener may already have received this event's audio. */
  handedOff(eventKey: string): boolean;
  /** Keep a retry of a possibly heard question silent, including its own later replacements. */
  inheritHandoff(eventKey: string, predecessorKey: string): void;
}

export function databaseAnnouncementClaims(now: () => number = Date.now): AnnouncementClaims {
  return {
    admit(eventKey) {
      const d = openDb();
      const at = now();
      d.prepare("DELETE FROM voice_announcements WHERE claimed_at < ?").run(at - ANNOUNCEMENT_CLAIM_RETENTION_MS);
      return d.prepare("INSERT INTO voice_announcements (event_key, claimed_at) VALUES (?, ?) ON CONFLICT(event_key) DO NOTHING")
        .run(eventKey, at).changes === 1;
    },
    handOff(eventKey) {
      try {
        return openDb().prepare("UPDATE voice_announcements SET handed_at = ? WHERE event_key = ? AND handed_at IS NULL")
          .run(now(), eventKey).changes === 1;
      } catch {
        // Unrecorded is unplayed: refuse the handoff rather than risk a second hearing.
        return false;
      }
    },
    inheritHandoff(eventKey, predecessorKey) {
      openDb().prepare(`INSERT INTO voice_announcements (event_key, claimed_at, handed_at)
        SELECT ?, ?, handed_at FROM voice_announcements WHERE event_key = ? AND handed_at IS NOT NULL
        ON CONFLICT(event_key) DO UPDATE SET handed_at = COALESCE(voice_announcements.handed_at, excluded.handed_at)`)
        .run(eventKey, now(), predecessorKey);
    },
    handedOff(eventKey) {
      const row = openDb().prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(eventKey) as
        { handed_at: number | null } | undefined;
      return row?.handed_at != null;
    },
  };
}

export const announcementClaims = databaseAnnouncementClaims();
