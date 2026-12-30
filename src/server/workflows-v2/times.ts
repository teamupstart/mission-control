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

export const V2_TIMES = {
  /** How often every open run is looked at again. A missed event costs this long. */
  sweep: scaled(5 * SECOND),
  /** Between two tries to take a copy. */
  copyRetry: scaled(10 * SECOND),
  /** Between two tries of a judge that couldn't run. */
  judgeRetry: scaled(10 * MINUTE),
  /** How long a session must have been idle before anything is typed into it. */
  settle: scaled(10 * SECOND),
  /** Between two tries to type a message the session didn't take. */
  messageRetry: scaled(10 * SECOND),
  /** How often old copies, evidence and runs are looked for. */
  cleanup: scaled(60 * MINUTE),
} as const;
