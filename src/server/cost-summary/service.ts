import type { DatabaseSync } from "node:sqlite";
import { CostQuerySchema } from "@shared/cost-query.ts";
import { COST_DASHBOARD_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { FleetCost } from "@shared/types.ts";
import { getCostDashboardConfig } from "../cost-dashboard.ts";
import { openDb } from "../db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { exportPrCosts } from "./pr-export.ts";
import { CostReader } from "./reader.ts";
import { drainCostSummaries, hasCostWork } from "./refresher.ts";
import { costState, historyDone } from "./state.ts";

const WAKE_MS = 2_000;
const RETRY_MS = 60_000;
/** How old the 7-day figure can get. The summary can change every few seconds, and nobody reads this one that closely. */
const FIGURE_MS = 60_000;
const EXPORT_MS = 60_000;

/** The daemon's one reader of the summary. */
export const costReader = new CostReader(openDb);

type PublishFigure = (figure: FleetCost["perMergedPr"]) => void;

/**
 * Cost per merged pull request over the last 7 days, for the surfaces outside the dashboard.
 *
 * It is the dashboard's own question, asked with its defaults, so the two cannot differ. Asking
 * goes to the reader's worker, which keeps the answer until the summary changes, and what is
 * published stays in memory for whoever polls.
 */
export class PerMergedPr {
  private readAt = -Infinity;
  private on = false;
  /** Counts the times the flag changed, so that an answer can tell whether it changed meanwhile. */
  private changes = 0;

  constructor(private readonly publish: PublishFigure, private readonly reader: Pick<CostReader, "ask"> = costReader) {}

  /** Follow the flag at once: from now on the figure is unknown, or gone. */
  followFlag(): void {
    const on = featureEnabled(COST_DASHBOARD_FLAG_ID);
    if (on === this.on) return;
    this.on = on;
    this.changes += 1;
    this.readAt = -Infinity;
    this.publish(on ? null : undefined);
  }

  /** Read it again when it is due. Never throws. */
  async refresh(db: DatabaseSync, now = Date.now()): Promise<void> {
    try {
      this.followFlag();
      // A pull request's cost is not all there while past charges are still being read.
      if (!this.on || now - this.readAt < FIGURE_MS || !historyDone(costState(db))) return;
      this.readAt = now;
      const { changes } = this;
      const { perPr, merged, cost } = await this.reader.ask(
        "overview", CostQuerySchema.parse({ period: "7d" }), getCostDashboardConfig().sizeBands, new Date(now));
      // The flag can have gone off meanwhile, and nothing would take the figure away again. If it is
      // back on, this figure is from before that, and a new one is asked for.
      if (this.on && changes === this.changes) this.publish({ usd: perPr, merged, unpriced: cost.unpriced });
    } catch (error) {
      // The last figure stays, and the next minute tries again.
      if (this.on) console.error("[cost] could not read the cost per merged pull request:", error);
    }
  }

  stop(): void {
    this.on = false;
  }
}

/** Telemetry is never a reason to stop keeping the summary current. */
function exportSettled(db: ReturnType<typeof openDb>): void {
  try {
    exportPrCosts(db);
  } catch (error) {
    console.warn("[cost] could not export what pull requests cost:", error);
  }
}

/** Keep the cost summary current until the returned function is called, which also stops its reader. */
export function startCostSummaries(publishPerMergedPr: PublishFigure): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const perMergedPr = new PerMergedPr(publishPerMergedPr);
  let exportAt = 0;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    timer.unref();
  };
  const tick = async (): Promise<void> => {
    try {
      const db = openDb();
      if (hasCostWork(db)) await drainCostSummaries(db, () => stopped);
      if (stopped) return;
      // Not waited for, so that a slow reader never holds up the summary.
      void perMergedPr.refresh(db);
      if (Date.now() >= exportAt) {
        exportAt = Date.now() + EXPORT_MS;
        exportSettled(db);
      }
      schedule(WAKE_MS);
    } catch (error) {
      // The failed slice rolled back, so its marks are still there for the next try.
      console.error("[cost] could not update the cost summary:", error);
      schedule(RETRY_MS);
    }
  };
  perMergedPr.followFlag();
  const stopFlags = onFeatureFlagsChanged(() => perMergedPr.followFlag());
  schedule(WAKE_MS);
  return () => {
    stopped = true;
    stopFlags();
    perMergedPr.stop();
    clearTimeout(timer);
    costReader.close();
  };
}
