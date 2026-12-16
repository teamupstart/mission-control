import { restoreRequestInputText } from "@shared/request-input.ts";
import { decisionField } from "@shared/voice-form-inbox.ts";
import type { ReviewItem } from "@shared/types.ts";
import type { VoiceFormValue } from "@shared/voice-form-fill.ts";
import type { ReviewDraft } from "./review-drafts.ts";

/** Apply validated field changes independently. Chat and future approval are
 * operator controls. Neither is part of the model's field set. */
export function applyReviewFields(
  review: ReviewItem,
  draft: ReviewDraft,
  changes: Record<string, VoiceFormValue>,
  directAnswers = false,
) {
  const normalized = restoreRequestInputText(review.kind, review.decisions ?? null, directAnswers);
  if (!normalized?.length) {
    return changes.answer === undefined ? draft : { ...draft, answer: String(changes.answer ?? "") };
  }
  const decisions = { ...draft.decisions };
  for (const d of normalized) {
    const old = decisions[d.id];
    if (old?.chat) continue;
    const allowsText = Boolean(d.allowOther);
    const pick = changes[decisionField(d)];
    const other = allowsText ? changes[decisionField(d, "other")] : undefined;
    const note = !directAnswers && review.kind === "plan-decisions" ? changes[decisionField(d, "note")] : undefined;
    if (pick === undefined && other === undefined && note === undefined) continue;
    const next = old ? { ...old } : { selected: [] as string[], other: "", note: "", voice: false };
    if (pick !== undefined) {
      const ids = Array.isArray(pick) ? pick : pick === null ? [] : [pick];
      const ordered = d.options.map(o => o.id).filter(id => ids.includes(id));
      if (ordered.length !== ids.length || (!d.multiSelect && ids.length > 1)) continue;
      next.selected = ordered;
      next.voice = true;
    }
    if (other !== undefined) {
      next.other = String(other ?? "");
      if (directAnswers) next.note = "";
    }
    if (note !== undefined) next.note = String(note ?? "");
    decisions[d.id] = next;
  }
  return { ...draft, decisions };
}
