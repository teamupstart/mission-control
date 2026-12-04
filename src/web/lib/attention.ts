// The inbox fold and its figures live in `@shared/inbox`, browser-safe and React-free, so the
// daemon can compute the same figures from the same code (`@shared/inbox/figures.ts` states which
// consumers are planned). Re-exported here so web imports do not churn.
export {
  attentionDismissalKeys,
  ensembleRunContext,
  foldAttention,
  foldWhileDismissalsUnknown,
  INBOX_CATEGORIES,
  INBOX_CATEGORY_OF_KIND,
  INBOX_SECTION_ORDER,
  inboxFigures,
  isStallDismissed,
  legacyStallDismissalUpgrade,
  pipelineSessionDisplay,
  stallDismissalKey,
  type AttentionFold,
  type AttentionInput,
  type AttentionItem,
  type InboxCategories,
  type InboxCategory,
  type InboxFigures,
  type InboxFiguresOptions,
} from "@shared/inbox/index.ts";
