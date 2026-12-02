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

/**
 * The delay before the next poll, in milliseconds.
 *
 * TODO(you): implement the table above. `test/modv2-poll-policy.test.ts` states the contract.
 */
export function nextPollDelay(ctx: PollContext): number {
  void ctx;
  return POLL.activeMs;
}
