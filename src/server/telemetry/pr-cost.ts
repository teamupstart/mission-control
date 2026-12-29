import { PR_COST_RECORDED_EVENT } from "@shared/telemetry-catalog.ts";
import type { TelemetryCaptureResult } from "@shared/telemetry.ts";
import type { SettledPrCost } from "../cost-summary/query.ts";
import { captureTelemetry } from "./capture.ts";
import { digest } from "./identity.ts";
import { registerTelemetrySource } from "./registration.ts";
import { readSourceState, writeSourceState } from "./source-state.ts";
import { telemetryTransaction } from "./store.ts";

// What each merged or closed pull request cost. `../cost-summary/pr-export.ts` decides when.

const PR_COST_SOURCE = {
  id: "mission.pr.cost",
  recovers: ["A pull request that settled while the daemon was down, from its stored cost, on the next pass."],
  unrecoverable: [
    "Pull requests that merged or closed while collection was off, or before this build first ran " +
      "with it on. A later opt-in may not widen the audience of what happened before it.",
  ],
  maxScanPerTick: 20,
} as const;

export function registerPrCostTelemetrySource(): void {
  registerTelemetrySource(PR_COST_SOURCE);
}

const WINDOW = "window";
const KEEP_MS = 86_400_000;

/**
 * When collection last started, as far as pull request cost is concerned. Changing consent deletes
 * the stored value with the rest of the source state, so the next call starts a new window.
 */
export function prCostWindowStart(now: number): number {
  return telemetryTransaction(() => {
    const held = readSourceState<{ since: number; keptAt: number }>(PR_COST_SOURCE.id, WINDOW, now);
    if (held && now - held.keptAt < KEEP_MS) return held.since;
    const since = held?.since ?? now;
    // Source state expires, so it is written again long before it can.
    writeSourceState(PR_COST_SOURCE.id, WINDOW, { since, keptAt: now }, now);
    return since;
  });
}

/** One fact for each pull request, ever: a second call for the same one is a duplicate. */
export function observePrCost(pr: SettledPrCost, now: number): TelemetryCaptureResult {
  const { coding, reviews, foreman, planning } = pr.parts;
  const amounts = Object.values(pr.parts);
  return captureTelemetry({
    event: PR_COST_RECORDED_EVENT,
    // The identity stays in this machine's journal, and is a digest there too.
    source: { kind: PR_COST_SOURCE.id, id: digest(pr.key), revision: 1 },
    facts: {
      size_band: pr.size, outcome: pr.state,
      coding_usd: coding.usd, reviews_usd: reviews.usd, foreman_usd: foreman.usd, planning_usd: planning.usd,
      estimated: amounts.some((amount) => amount.estimated > 0),
      unpriced: amounts.some((amount) => amount.unpriced > 0),
    },
    // Now, not when it merged. That is always an hour ago, which some destinations refuse as late.
    now,
  });
}
