import { envVar } from "@shared/harness-runtime.mjs";

// Every waiting time V2 has. `MISSION_WORKFLOWS_V2_TIME_SCALE` multiplies them all, so a browser
// test can run a loop with its waits in seconds.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function scale(): number {
  const value = Number(envVar("WORKFLOWS_V2_TIME_SCALE") ?? 1);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

const scaled = (ms: number) => () => Math.max(10, Math.round(ms * scale()));
const gaps = (minutes: readonly number[]) => () => minutes.map((value) => scaled(value * MINUTE)());

export const V2_TIMES = {
  /** How often every open run is looked at again. A missed event costs this long. */
  sweep: scaled(5 * SECOND),
  /** Between two tries to take a copy. */
  copyRetry: scaled(10 * SECOND),
  /** How long a copy is tried before the round goes on with less. */
  copyLimit: scaled(2 * MINUTE),
  /** Between two tries to end what an earlier run of a Command left behind. */
  processRetry: scaled(5 * SECOND),
  /** How long that is tried before the Command starts anyway. */
  processLimit: scaled(2 * MINUTE),
  /** After each failure of a provider or of GitHub. When they are used up, the member is skipped. */
  retries: gaps([1, 2, 4, 8, 15, 15, 15]),
  /** While no judge could run, how often one of them is tried. */
  probe: scaled(10 * MINUTE),
  /** A provider that failed longer ago than this starts with a clean slate in the next round. */
  outageMemory: scaled(60 * MINUTE),
  /** How long a session is left alone before it counts as quiet. */
  quiet: scaled(2 * MINUTE),
  /** The same when you were the last to write to it, or pressed Stop. */
  quietAfterYou: scaled(10 * MINUTE),
  /** After this long idle, its queued messages and sub-agents no longer count as work. */
  stale: scaled(60 * MINUTE),
  /** Between two tries to find out whether there is anything to review. */
  workRetry: scaled(MINUTE),
  /** While a session's turns can't be seen, how often GitHub is asked for its pull request. */
  prLook: scaled(MINUTE),
  /** The same once a run has finished without one. */
  prWatch: scaled(10 * MINUTE),
  /** After a failed turn, doubling up to `continueMax`. */
  continueAfter: scaled(10 * MINUTE),
  continueMax: scaled(6 * 60 * MINUTE),
  /** After a usage limit resets. */
  afterReset: scaled(MINUTE),
  /** How long a run waits for a session that is gone. */
  noSession: scaled(24 * 60 * MINUTE),
  /** How long a session must have been idle before anything is typed into it. */
  settle: scaled(10 * SECOND),
  /** After a message the session didn't take, doubling up to `messageRetryMax`. */
  messageRetry: scaled(10 * SECOND),
  messageRetryMax: scaled(60 * MINUTE),
  /** How often old copies, evidence and runs are looked for. */
  cleanup: scaled(60 * MINUTE),
} as const;

/** The wait after the `tries`th failure in a row: `first`, then twice as long each time, up to `most`. */
export const backoff = (tries: number, first: number, most: number): number =>
  Math.min(most, first * 2 ** Math.min(30, Math.max(0, tries - 1)));
