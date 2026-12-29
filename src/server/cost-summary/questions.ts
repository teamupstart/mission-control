import type { DatabaseSync } from "node:sqlite";
import type {
  CostBreakdown, CostBreakdownQuery, CostInsights, CostOverview, CostPrs, CostPrsQuery, CostQuery, CostSpending, CostStatus,
} from "@shared/cost-query.ts";
import { costInsights } from "./insights.ts";
import { costBreakdown, costOverview, costPrs, costSpending, costStatus, type CostScope } from "./query.ts";

/** What the dashboard can ask, by the last part of its route. */
export interface CostQuestions {
  overview: CostQuery;
  spending: CostQuery;
  breakdown: CostBreakdownQuery;
  prs: CostPrsQuery;
  insights: CostQuery;
  status: Pick<CostQuery, "period">;
}

export interface CostAnswers {
  overview: CostOverview;
  spending: CostSpending;
  breakdown: CostBreakdown;
  prs: CostPrs;
  insights: CostInsights;
  status: CostStatus;
}

export type CostQuestion = { [Kind in keyof CostQuestions]: { kind: Kind; query: CostQuestions[Kind]; scope: CostScope } }[keyof CostQuestions];

export function answerCost(db: DatabaseSync, question: CostQuestion): CostAnswers[keyof CostAnswers] {
  switch (question.kind) {
    case "overview": return costOverview(db, question.query, question.scope);
    case "spending": return costSpending(db, question.query, question.scope);
    case "breakdown": return costBreakdown(db, question.query, question.scope);
    case "prs": return costPrs(db, question.query, question.scope);
    case "insights": return costInsights(db, question.query, question.scope);
    case "status": return costStatus(db, question.scope);
  }
}
