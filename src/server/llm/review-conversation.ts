import type { LlmRunOptions } from "@shared/llm.ts";
import type { LlmSpendModelUsage } from "@shared/llm-spend.ts";
import { z } from "zod";

export const ReviewConversationIdSchema = z.string().uuid();

export function assertReviewResumeId(requestedId: string, providerId: unknown): void {
  if (providerId !== requestedId) throw new Error("The provider did not resume the frozen Persona review conversation");
}

/** Only transport metadata can identify the conversation that produced a reply. */
export function finishReviewConversation(turn: LlmRunOptions["reviewConversation"], providerId: unknown, openingUsage?: LlmSpendModelUsage[]): void {
  if (!turn) return;
  if (turn.resume) assertReviewResumeId(turn.resume, providerId);
  const id = ReviewConversationIdSchema.safeParse(providerId);
  if (id.success) turn.capture?.(id.data, openingUsage);
}
