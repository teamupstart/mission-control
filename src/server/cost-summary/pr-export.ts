import type { DatabaseSync } from "node:sqlite";
import { getCostDashboardConfig } from "../cost-dashboard.ts";
import { observePrCost, prCostWindowStart, telemetryCollectionEnabled } from "../telemetry/index.ts";
import { telemetryTransaction } from "../telemetry/store.ts";
import { settledPrCosts } from "./query.ts";
import { hasCostWork } from "./refresher.ts";
import { prepared } from "./statements.ts";

/** Reviews and Foreman can still charge a pull request for a while after it merges. */
const SETTLE_MS = 60 * 60_000;
/** How long to wait for GitHub to give its size, before it is sent with an unknown one. */
const SIZE_WAIT_MS = 24 * 60 * 60_000;
const BATCH = 20;

/**
 * Send what each settled pull request cost to exported telemetry, once each.
 *
 * Nothing happens while collection is off, or while any part of the summary still has to be
 * recalculated. One that settled before collection started is marked without being sent.
 */
export function exportPrCosts(db: DatabaseSync, now = Date.now()): void {
  if (!telemetryCollectionEnabled()) return;
  // Opened first, so one that settles during a long recalculation is not taken for a past one.
  const since = prCostWindowStart(now);
  if (hasCostWork(db)) return;
  prepared(db, "UPDATE cost_prs SET exported_at = ? WHERE exported_at IS NULL AND state <> 'open' AND settled_at < ?")
    .run(now, since);
  const due = { settledBefore: now - SETTLE_MS, unsizedBefore: now - SIZE_WAIT_MS, limit: BATCH };
  for (const pr of settledPrCosts(db, due, getCostDashboardConfig().sizeBands)) {
    const sent = telemetryTransaction(() => {
      const { kind } = observePrCost(pr, now);
      if (kind !== "accepted" && kind !== "duplicate") return false;
      prepared(db, "UPDATE cost_prs SET exported_at = ? WHERE pr_key = ?").run(now, pr.key);
      return true;
    });
    // Whatever refused this one would refuse the rest. They are still due on the next pass.
    if (!sent) return;
  }
}
