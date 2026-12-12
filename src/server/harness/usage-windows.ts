// Until when each harness's stored usage windows still block its account, for a resident's model
// fallback (`src/server/residents/fallback.ts`) deciding whether a run may return to its primary.
//
// Daemon-only, and kept out of `SdkSpec` on purpose: the stored windows live in the database, and
// `harness/index.ts` (with every SDK driver) is in the Foreman worker's module graph, which must
// never reach `db.ts` (`test/foreman-sdk-transport.test.ts`). Nothing the worker imports imports this.

import type { AgentType } from "@shared/types.ts";
import { loadClaudeRateLimits } from "../claude-rate-limit-cache.ts";
import { claudeUsageBlockedUntil } from "./claude/sdk.ts";

/** How long a harness that stores no usage windows stays blocked after it reported its limit. */
export const USAGE_EXHAUSTION_HOLD_MS = 5 * 3_600_000;

/** Each harness that stores usage windows, and how to read when they stop blocking it. */
const USAGE_WINDOWS: Partial<Record<AgentType, (now: number, exhaustedAt: number | null) => number | null>> = {
  claude: (now, exhaustedAt) => claudeUsageBlockedUntil(loadClaudeRateLimits(), now, exhaustedAt),
};

/**
 * Until when, in epoch ms, this harness's account is still blocked: the latest reset of a stored
 * window it has used up, and, when `exhaustedAt` says when it last reported its usage limit, a hold
 * from then that no stored reading has yet lifted (see `claudeUsageBlockedUntil`). A harness with
 * no stored windows is held for `USAGE_EXHAUSTION_HOLD_MS` after its limit. Null when nothing
 * blocks it.
 */
export function harnessUsageBlockedUntil(agent: AgentType, now: number, exhaustedAt: number | null = null): number | null {
  const windows = USAGE_WINDOWS[agent];
  if (windows) return windows(now, exhaustedAt);
  const held = exhaustedAt === null ? null : exhaustedAt + USAGE_EXHAUSTION_HOLD_MS;
  return held !== null && held > now ? held : null;
}
