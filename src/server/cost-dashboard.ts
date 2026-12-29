import { isDeepStrictEqual } from "node:util";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { CostDashboardConfigSchema, type CostDashboardConfig, type CostDashboardConfigPatch } from "@shared/cost-dashboard.ts";
import { persistConfigPatch } from "./config-patch-storage.ts";
import { getAppConfig, inTransaction, openDb } from "./db.ts";

const ENTRY = APP_CONFIG_ENTRIES.costDashboard;

/** The size limits and ignored files, with defaults for anything never saved or malformed. */
export function getCostDashboardConfig(): CostDashboardConfig {
  const stored = CostDashboardConfigSchema.safeParse(getAppConfig(ENTRY) ?? {});
  return stored.success ? stored.data : CostDashboardConfigSchema.parse({});
}

export function setCostDashboardConfig(patch: CostDashboardConfigPatch): CostDashboardConfig {
  const current = getCostDashboardConfig();
  const next = CostDashboardConfigSchema.parse({ ...current, ...patch });
  inTransaction(() => {
    persistConfigPatch(ENTRY, current, next, patch);
    if (!isDeepStrictEqual(current.ignoredPaths, next.ignoredPaths)) recountPrLines();
  });
  return next;
}

/**
 * Have every pull request's lines counted again by the current ignored files, a few at a time in
 * the background. GitHub is not asked again, because the summary keeps each one's file list.
 * The size limits need nothing like this: a size is worked out when it is read.
 */
export function recountPrLines(): void {
  openDb().exec("INSERT OR IGNORE INTO cost_dirty (kind, day, key) SELECT 'pr', '', pr_key FROM cost_pr_files");
}
