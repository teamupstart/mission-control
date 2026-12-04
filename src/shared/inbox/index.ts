// `@shared/inbox`: the inbox fold, the Board's column assignment and the figures both feed, as
// browser-safe, React-free code the dashboard and the daemon can share. Later phases add options to
// these names but never rename one, and never fork a second fold.

export {
  INBOX_CATEGORIES,
  inboxCategoryOn,
  type InboxCategories,
  type InboxCategory,
} from "./categories.ts";
export {
  BLOCKED_LABEL,
  blockedDrawingOf,
  boardColumnCount,
  byAwaitingDue,
  byStalledLongest,
  fleetColumnOf,
  fleetColumns,
  inboxStalls,
  NO_AWAITING_SESSIONS,
  NO_HELD_SESSIONS,
  NO_STALLED_DRAWN,
  NO_STALLED_SESSIONS,
  orderBoard,
  orderSessions,
  stalledInOrder,
  stalledSessions,
  type BlockedDrawing,
  type BoardColumnCount,
  type BoardOrderInputs,
  type FleetClusterKind,
  type FleetClusterSpan,
  type FleetColumn,
  type FleetColumnId,
  type FleetOrder,
  type FleetRepoSpan,
  type FleetToneGroup,
} from "./columns.ts";
export {
  boardColumnCounts,
  inboxFigures,
  type BoardColumnCounts,
  type InboxFigures,
  type InboxFiguresOptions,
  type SessionAsks,
} from "./figures.ts";
export {
  attentionDismissalKeys,
  ensembleRunContext,
  foldAttention,
  foldWhileDismissalsUnknown,
  INBOX_CATEGORY_OF_KIND,
  INBOX_SECTION_ORDER,
  isStallDismissed,
  legacyStallDismissalUpgrade,
  pipelineSessionDisplay,
  stallDismissalKey,
  type AttentionFold,
  type AttentionInput,
  type AttentionItem,
} from "./fold.ts";
export {
  asQuestionAgent,
  NO_PAUSED_RESIDENTS,
  pausedResidentSessionIds,
  questionAgentStatus,
  questionWait,
  stoppedOnQuestions,
  type QuestionAgent,
  type QuestionAgentStatus,
  type QuestionWait,
} from "./questions.ts";
export {
  groupByTone,
  stateDisplay,
  TONE_GROUPS,
  TONE_ORDER,
  type StateDisplay,
  type Tone,
  type ToneGroup,
} from "./tone.ts";
