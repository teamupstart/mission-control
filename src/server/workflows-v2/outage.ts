import type { LlmRunnerId } from "@shared/llm.ts";
import type { ResultRow, RunRow, V2Store } from "./store.ts";
import { V2_TIMES } from "./times.ts";

// What a run remembers about things outside it that fail (`outage_json`). Failures are counted, not
// hours on the clock, so a laptop that sleeps overnight doesn't use the retries up.

export interface Outage {
  /** The copy of this round that can't be taken. */
  copy?: { error: string; since: number; tries: number };
  /** By model provider: how often it failed in a row, and when it last did. */
  providers?: Partial<Record<LlmRunnerId, { tries: number; at: number }>>;
}

export const outageOf = (run: Pick<RunRow, "outage">): Outage => (run.outage as Outage | null) ?? {};

/** What the next round still needs to know: a provider that failed a moment ago. */
export function outageForNextRound(run: Pick<RunRow, "outage">, now: number): Outage | null {
  const recent = Object.entries(outageOf(run).providers ?? {}).filter(([, entry]) => now - entry!.at < V2_TIMES.outageMemory());
  return recent.length > 0 ? { providers: Object.fromEntries(recent) } : null;
}

/** When to try again after the `tries`th failure in a row, or null when the retries are used up. */
export function retryAt(tries: number, now: number): number | null {
  const gap = V2_TIMES.retries()[tries - 1];
  return gap === undefined ? null : now + gap;
}

/**
 * Count a provider's failure and answer with when to ask it again, or null to skip the member.
 * Judges that ran side by side failed for one reason, so a call that began before the last counted
 * failure isn't counted again. `own` is how often this member failed, whatever its provider did
 * for others in between.
 */
export function providerFailed(
  store: V2Store, runId: string, provider: LlmRunnerId, call: { startedAt: number; own: number }, now: number,
): number | null {
  const run = store.runs.get(runId);
  if (!run) return null;
  const outage = outageOf(run);
  const before = outage.providers?.[provider];
  const counted = before && call.startedAt < before.at ? before : { tries: (before?.tries ?? 0) + 1, at: now };
  store.runs.update(runId, { outage: { ...outage, providers: { ...outage.providers, [provider]: counted } } });
  return retryAt(Math.max(counted.tries, call.own), now);
}

export function providerAnswered(store: V2Store, runId: string, provider: LlmRunnerId): void {
  const run = store.runs.get(runId);
  const outage = run && outageOf(run);
  if (!outage?.providers?.[provider]) return;
  const { [provider]: _over, ...providers } = outage.providers;
  store.runs.update(runId, { outage: { ...outage, providers } });
}

/** A judge that never got to look at the work, whatever stopped it. */
export const wasUnavailable = (row: ResultRow): boolean => row.state === "done" && row.outcome === "skipped" && row.firstFailedAt !== null;
