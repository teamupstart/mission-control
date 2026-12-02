import type { DaemonHealth } from "./status.ts";

/**
 * How often the mod asks the daemon for its counts. Every open Claude Code session polls on its own,
 * so this policy is multiplied by the number of terminals a person has open.
 *
 *   state                        next fetch
 *   ─────────────────────────────────────────────
 *   active (input < quietAfter)  activeMs
 *   quiet                        quietMs
 *   unreachable                  backoff: base, 2x base, 4x base ... capped
 *   degraded                     quietMs (a refused token or an erroring daemon rarely recovers in 5s)
 *
 * Session start and the end of every turn fetch at once, outside this policy (see `poller.ts`).
 */
export const POLL = {
  activeMs: 5_000,
  quietMs: 30_000,
  /** How long after the person's last prompt or turn the session counts as quiet. */
  quietAfterMs: 120_000,
  backoffBaseMs: 5_000,
  backoffCapMs: 60_000,
} as const;

export interface PollContext {
  health: DaemonHealth;
  /** Failed fetches in a row; 0 after any answer the mod could read. */
  consecutiveFailures: number;
  /** Milliseconds since the person last submitted a prompt or a turn ended. */
  msSinceActivity: number;
}

/** Doublings past which the backoff is at its cap anyway; bounds the exponent for a long outage. */
const MAX_DOUBLINGS = Math.ceil(Math.log2(POLL.backoffCapMs / POLL.backoffBaseMs));

/**
 * The delay before the next poll, in milliseconds: the table above. A daemon that is down backs off
 * whatever the person is doing, since polling faster cannot bring it back; a degraded one is checked
 * at the quiet pace; otherwise the pace follows the person's activity.
 */
export function nextPollDelay(ctx: PollContext): number {
  switch (ctx.health) {
    case "unreachable": {
      // The first failure waits the base delay, and each one after it doubles the wait.
      const doublings = Math.min(Math.max(ctx.consecutiveFailures - 1, 0), MAX_DOUBLINGS);
      return Math.min(POLL.backoffBaseMs * 2 ** doublings, POLL.backoffCapMs);
    }
    case "degraded":
      return POLL.quietMs;
    case "connecting":
    case "healthy":
    case "off":
      return ctx.msSinceActivity < POLL.quietAfterMs ? POLL.activeMs : POLL.quietMs;
  }
}
