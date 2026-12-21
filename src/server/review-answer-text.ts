import { INBOX_DIRECT_ANSWERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { restoreRequestInputText } from "@shared/request-input.ts";
import { decisionLead, formatResponse } from "@shared/review-item.ts";
import type { PlanDecisionAnswer, ReviewItem } from "@shared/types.ts";
import { featureEnabled } from "./feature-flags/index.ts";

/**
 * An answer sent by an agent on the operator's behalf reads to the asking agent exactly as the
 * operator's own would.
 *
 * The asking agent receives only `response` (`reviewToolResult`). The dashboard, voice and home
 * sessions flatten a form's selections into that text before they resolve, so an agent answerer
 * that sends `selections` alone would deliver "(no answer given)" while the chosen options sat
 * unread in the record. Every agent answer path resolves through this: `control_session`
 * `resolve_review` today, and any later route that settles a card for an agent. Text the answerer
 * wrote is kept as written.
 */
export function withAnswerText<T extends { action: string; response?: string | null; selections?: PlanDecisionAnswer[] | null }>(
  review: Pick<ReviewItem, "kind" | "decisions">,
  resolution: T,
): T {
  if (resolution.action !== "answer" || resolution.response?.trim() || !resolution.selections?.length) return resolution;
  const decisions = restoreRequestInputText(review.kind, review.decisions ?? null, featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID));
  if (!decisions?.length) return resolution;
  return { ...resolution, response: formatResponse(decisions, resolution.selections, decisionLead(review.kind)) };
}
