import type { Context, Hono } from "hono";
import type { z } from "zod";
import { CostDashboardConfigPatchSchema, type CostDashboardConfig, type CostDashboardConfigPatch } from "@shared/cost-dashboard.ts";
import { CostBreakdownQuerySchema, CostPrsQuerySchema, CostQuerySchema, costQueryInput } from "@shared/cost-query.ts";
import { COST_DASHBOARD_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { getCostDashboardConfig } from "../cost-dashboard.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { CostQuestions } from "./questions.ts";
import type { CostReader } from "./reader.ts";

/** Everything Settings > Cost > Dashboard reads and saves. Off with its flag, except the summary itself, which keeps up. */
export function registerCostDashboardRoutes(
  app: Hono, reader: CostReader, save: (patch: CostDashboardConfigPatch) => CostDashboardConfig,
): void {
  const enabled = requireFeature(COST_DASHBOARD_FLAG_ID);
  const answer = async <Kind extends keyof CostQuestions>(c: Context, kind: Kind, schema: z.ZodType<CostQuestions[Kind]>) => {
    const query = schema.safeParse(costQueryInput(new URL(c.req.url).searchParams));
    if (!query.success) {
      const [issue] = query.error.issues;
      return c.json({ error: [issue?.path.join("."), issue?.message].filter(Boolean).join(": ") }, 400);
    }
    try {
      return c.json(await reader.ask(kind, query.data, getCostDashboardConfig().sizeBands));
    } catch (error) {
      // The cause can hold a path or a statement, so only the log gets it.
      console.error(`[cost] could not read the ${kind}:`, error);
      return c.json({ error: "The daemon could not read the costs. Its log says why." }, 500);
    }
  };
  app.get("/api/cost/overview", enabled, (c) => answer(c, "overview", CostQuerySchema));
  app.get("/api/cost/spending", enabled, (c) => answer(c, "spending", CostQuerySchema));
  app.get("/api/cost/breakdown", enabled, (c) => answer(c, "breakdown", CostBreakdownQuerySchema));
  app.get("/api/cost/prs", enabled, (c) => answer(c, "prs", CostPrsQuerySchema));
  app.get("/api/cost/insights", enabled, (c) => answer(c, "insights", CostQuerySchema));
  app.get("/api/cost/status", enabled, (c) => answer(c, "status", CostQuerySchema));

  app.get("/api/cost/dashboard", enabled, (c) => c.json(getCostDashboardConfig()));
  app.put("/api/cost/dashboard", enabled, async (c) => {
    const patch = await parseBody(c, CostDashboardConfigPatchSchema);
    if (!patch.ok) return patch.res;
    return c.json(save(patch.data));
  });
}
