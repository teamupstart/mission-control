import { z } from "zod";
import type { PlanDecision, PlanDecisionAnswer, ReviewItem } from "./types.ts";
import { sha256Hex } from "./file-comment-anchor.ts";
import { canonicalJson } from "./shaping.ts";
import { PLAN_APPROVAL_DECISION } from "./managed-plans.ts";
import { mergeDecisionText, restoreRequestInputText } from "./request-input.ts";
import type { VoiceFormField } from "./voice-form-fill.ts";

export const STANDING_LABEL = "Approve all future bundles for this task";
export const InboxPin = z.strictObject({ id: z.string().min(1).max(256), revision: z.hash("sha256") });
export type InboxPin = z.infer<typeof InboxPin>;
export const InboxClaim = z.strictObject({ target: z.literal("inbox"), ...InboxPin.shape, submissionDigest: z.hash("sha256") });

export function inboxPin(review: ReviewItem): InboxPin {
  const { id, sessionId, kind, title, body, createdAt, revision, decisions, snooze, standingApprovalEligible } = review;
  return { id, revision: sha256Hex(canonicalJson({ id, sessionId, kind, title, body, createdAt, revision, decisions, snooze, standingApprovalEligible })) };
}

export function voiceReviewEligible(review: ReviewItem, plans: boolean) {
  return review.status === "pending" && !review.intentProposal &&
    (review.kind === "input" || (plans && review.kind === "plan-decisions" && !!review.decisions?.length));
}

export function standingControl(review: ReviewItem) {
  return review.kind === "plan-decisions" && review.status === "pending" && review.standingApprovalEligible === true &&
    !!review.decisions?.some(d => d.id === PLAN_APPROVAL_DECISION);
}

export function inboxDigest(response: string | null, selections: PlanDecisionAnswer[] | null, approveFutureBundles: boolean) {
  return sha256Hex(canonicalJson({ response, selections, approveFutureBundles }));
}

// Decision IDs are arbitrary strings. Keep simple IDs readable and encode the rest
// deterministically in the provider's restricted field namespace.
export function decisionField(d: PlanDecision, part: "choice" | "other" | "note" = "choice") {
  return part + "." + (/^[a-z0-9_-]{1,54}$/.test(d.id) ? d.id : "id." + sha256Hex(d.id).slice(0, 48));
}

type Projection<T = VoiceFormField> = T extends VoiceFormField ? Omit<T, "version"> : never;
const label = (text: string) => text.trim().slice(0, 200).trimEnd();

export function inboxFields(review: ReviewItem, answer: string, answers: Record<string, {
  selected: string[]; other: string; note: string; chat?: boolean;
}>, directAnswers = false): Projection[] {
  const decisions = restoreRequestInputText(review.kind, review.decisions ?? null, directAnswers);
  if (!decisions?.length) return [{ id: "answer", type: "text", label: label(review.body || review.title), required: true, value: answer }];
  const fields: Projection[] = [];
  for (const d of decisions) {
    const current = answers[d.id];
    if (current?.chat) continue;
    const allowsText = Boolean(d.allowOther);
    const options = d.options.map(o => ({ id: o.id, label: label(o.label) }));
    const common = { id: decisionField(d), label: label(d.question), options, required: !allowsText };
    fields.push(d.multiSelect
      ? { ...common, type: "multi", maxSelected: options.length, value: current?.selected ?? [] }
      : { ...common, type: "enum", value: current?.selected[0] ?? null });
    if (directAnswers) {
      if (allowsText) {
        fields.push({ id: decisionField(d, "other"), type: "text", required: false,
          label: label("Answer or context for " + d.question), value: mergeDecisionText(current) });
      }
      continue;
    }
    if (allowsText) {
      fields.push({ id: decisionField(d, "other"), type: "text", required: false,
        label: label("Other for " + d.question), value: current?.other ?? "" });
    }
    if (review.kind === "plan-decisions") {
      fields.push({ id: decisionField(d, "note"), type: "text", required: false,
        label: label("Note for " + d.question), value: current?.note ?? "" });
    }
  }
  return fields;
}

/**
 * Inbox form readiness: every required field must be filled, and every non-required `choice.<id>`
 * (which pairs with an `other.<id>` text answer) must have either a choice or nonblank text.
 */
export function inboxFieldsReady(fields: readonly VoiceFormField[]): boolean {
  const byId = new Map(fields.map(field => [field.id, field]));
  return fields.every(field => {
    const filled = typeof field.value === "string" ? !!field.value.trim() : !!field.value?.length;
    if (filled) return true;
    if (field.required) return false;
    if (field.id.startsWith("choice.")) {
      const other = byId.get("other." + field.id.slice("choice.".length));
      return typeof other?.value === "string" && !!other.value.trim();
    }
    return true;
  });
}
