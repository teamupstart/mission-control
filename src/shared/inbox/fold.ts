// Everything that is waiting on the operator, folded into one ordered queue.
//
// Browser-safe and React-free, so the daemon can fold the same inputs the dashboard does and the
// two can never disagree about what is owed. `src/web/lib/attention.ts` re-exports these names.

import { workflowItemId, workflowSnoozeId } from "./workflow-keys.ts";
import { workflowEngineOf, type WorkflowRunSummary } from "../workflow.ts";
import { liveWorkflowAttention } from "../workflow-attention.ts";
import { workflowAttentionMoves } from "../workflow-recovery-moves.ts";
import { RESIDENT_NEEDS_YOU_PAUSE_REASON, RESIDENT_OPERATOR_PAUSE_REASON, type ResidentRunSummary } from "../residents.ts";
import type { EnsembleSummary, TaskEnsembleLink } from "../ensemble.ts";
import type { PaneDialog, ReviewItem, Session, SessionContextNotice, SessionControlRequestView, Task } from "../types.ts";
import {
  pipelineCommissionAttention,
  pipelineCommissionAttentionEntries,
  pipelineHaltRunbookLine,
  pipelineRunKeyOf,
  type PipelineHaltClass,
  type PipelineRun,
  type PipelineCommission,
  type PipelineCommissionAttention,
} from "../pipeline.ts";
import { activePaneDialog, isSettling } from "../session.ts";
import type { AttentionDismissalKey } from "../protocol.ts";
import { reportAuthorLabel, reportToRead, type ReportItem } from "../reports.ts";
import type { VoiceReplyItem } from "../voice-replies.ts";
import { legacyStallFingerprint, type ObservedStall, type Stall } from "../stall.ts";
import { openLaunchFailureGroups, type LaunchFailureGroup } from "../launch-failure.ts";
import {
  caseDismissed, CLEANUP_CARD_ITEM_ID, cleanupCaseKey, cleanupSnoozedUntil, type WorktreeCleanupAttentionState,
} from "../worktree-automatic-cleanup.ts";
import { systemAlertItemId, type SystemNotification } from "../system-notifications.ts";
import { stateDisplay, type StateDisplay } from "./tone.ts";
import { asQuestionAgent, pausedResidentSessionIds, stoppedOnQuestions } from "./questions.ts";
import { inboxCategoryOn, type InboxCategories, type InboxCategory } from "./categories.ts";
import { filterVisibleReplies, projectVisibleReplyGroups } from "./reply-groups.ts";
import { projectReportReplyPairs, standaloneReplyMembershipRevision } from "./report-pairs.ts";
import { isDaemonWorkflowCard, isWorkflowRunCard } from "../workflow-v2/cards.ts";

/**
 * The one display rule for a session correlated with a Pipeline commission.
 *
 * Provider lifecycle attention outranks the runtime badge on every fleet surface. When the
 * provider has nothing attention-worthy to report, preserve the caller's runtime reading,
 * including transient client-only states such as an interrupt in flight.
 */
export function pipelineSessionDisplay(
  session: Session,
  commission: PipelineCommission | null | undefined,
  linkedRun: PipelineRun | null | undefined,
  runtimeState: StateDisplay = stateDisplay(session),
): StateDisplay {
  const attention = commission
    ? pipelineCommissionAttention(
        commission,
        session.task ? { status: session.task.status, repoRoot: session.repoRoot } : null,
        linkedRun ?? null,
        session.workspace ?? null,
      )
    : null;
  return attention ? { label: attention.title, tone: "attention" } : runtimeState;
}

/**
 * Everything that is waiting on the operator, folded into ONE ordered queue.
 *
 * The topbar used to carry a "N reviews" chip that opened the FIRST answerable review's
 * session modal - so a second blocked session, a run parked on your decision, and a stuck
 * finalization were all things you found by noticing them. This
 * is the drain: one list, in a fixed order, that the inbox renders and the chip counts.
 *
 * It is a RENDERING of state the app already holds, never a second alert engine. Nothing
 * here subscribes, notifies, or decides severity - `detectAlerts` / `useNotifier` own the
 * away-notification question and `EnsembleSummary.attention` is the daemon's own derivation.
 * A fold that started deciding what is urgent would be a second opinion on both.
 *
 * Pure, and separated from the component for two reasons: it is the piece worth testing
 * (ordering, counting, the run-context sentence), and the component that renders it imports
 * `ReviewCard`, which reaches `react-diff-view`'s stylesheet and cannot be loaded by this
 * repo's DOM-less test runner.
 */

export interface WorkflowRunRow {
  kind: "workflow_run";
  id: string;
  run: WorkflowRunSummary;
  session: Session;
  attention: NonNullable<WorkflowRunSummary["attention"]>;
  // The list and daemon count summaries. Only the open pane loads detail for its controls.
  moves: typeof workflowAttentionMoves;
}

/** One thing to act on. Ordered by SECTION first (see `foldAttention`), never interleaved. */
export type AttentionItem =
  | WorkflowRunRow
  | { kind: "session_control_request"; id: string; session: Session; request: SessionControlRequestView }
  | {
      kind: "pipeline_commission";
      id: string;
      commission: PipelineCommission;
      attention: PipelineCommissionAttention;
      /**
       * The sessions of the commission's task, in fleet order: the ones this row claims from the
       * `session_blocked` backstop, carried so a reader of the row (`inboxFigures`) attributes it
       * to exactly those sessions without joining the fleet again.
       */
      sessionIds: readonly string[];
    }
  | {
      kind: "ensemble_decision";
      /** Stable across renders and unique in the fold, so it can key a list. */
      id: string;
      runId: string;
      summary: EnsembleSummary;
    }
  | {
      kind: "session_reviews";
      id: string;
      session: Session;
      /** Every answerable pending review of that session, oldest first. */
      reviews: ReviewItem[];
      /** "Best of N 'Fix the parser' - candidate 3 of 5", or null for an ordinary session. */
      context: string | null;
      /**
       * Whether the session is a resident whose loop its operator paused, as the fold read it from
       * `residentRuns` to order this row. Carried so a reader of the row (`inboxFigures`) reads
       * each question's wait from the same answer the order did.
       */
      residentPaused: boolean;
    }
  | {
      /**
       * A workflow authoring card (`docs/workflows.md`), or a V2 run's card, whose session is
       * settling or gone. Section (2) groups questions under a live session and drops the rest, but a card
       * outlives its requester (it is exempt from orphaning) and an approved write still applies,
       * so it is listed here, answerable in place, until the operator answers it. A card whose
       * requester is live stays in its session's group. Not behind the authoring flag: a card
       * raised while it was on still needs an answer after it is turned off.
       */
      kind: "authoring_card";
      /** `authoring-card:<review id>`. */
      id: string;
      review: ReviewItem;
      /**
       * The requester as the fleet still shows it while it settles, or null once it has gone. Not
       * `session`: a row with a `session` is one the list groups and focuses under a live session.
       */
      requester: Session | null;
    }
  | {
      kind: "session_dialog";
      id: string;
      session: Session;
      /** The run clause when the session is an ensemble member, null for an ordinary one. */
      context: string | null;
      policy: ReturnType<typeof dialogPolicy>;
      /** The question the menu answers, when the parse found one above the rows. */
      prompt: string | null;
    }
  | {
      /**
       * An external engine stopped a pipeline and is waiting for a person.
       *
       * The one item in this fold that is not about a SESSION, and it has to be: a halt is a
       * fact about the run, and the agent that hit it has usually exited by the time anyone
       * looks - the engine stops dispatching, so there is frequently no card on the board at
       * all. Before this the most definitively stuck thing on an operator's machine was the
       * one thing the inbox could not show.
       *
       * Carries the whole `PipelineRun` rather than a copy of the fields drawn here: the row
       * needs the key to link with, phase 4 attaches its verbs to these rows, and a payload
       * that had been narrowed to what today's row prints would have to be widened by each
       * of them - which is how two surfaces come to disagree about which run they are on.
       */
      kind: "pipeline_halt";
      id: string;
      run: PipelineRun;
      /** `run.halt.class`, lifted so the row and phase 6's triage read one field. */
      haltClass: PipelineHaltClass;
      /** The engine's own first line about why it stopped. */
      reason: string;
      /** The provider's runbook that owns clearing this class, as one line. */
      runbook: string;
    }
  | {
      /**
       * A session the fleet paints amber that NOTHING else in this fold accounts for.
       *
       * The backstop that makes `total` a superset of the pulse's `need you`, within the
       * exceptions `AttentionFold.total` states: a dismissed row, and a row in an Inbox category
       * that is off. This row is itself in the Waiting on you category, so turning that off
       * removes it too. Two real
       * populations land here. A hook-reported `awaiting_input` is the common one: the only
       * writers of that state are the Claude `Notification` and Codex `PermissionRequest`
       * translators, neither of which files a review, so before this the most definitively
       * blocked sessions on the board were the ones the inbox could not show. The second is
       * the sub-second window where `session_upsert` has landed a raised `pendingReviews` and
       * the `review_upsert` carrying the row itself has not - two SSE frames, two `useState`
       * maps, one render in between.
       *
       * Derived LAST, from what the earlier sections did not claim, so it can never
       * double-count a session that already has a row.
       */
      kind: "session_blocked";
      id: string;
      session: Session;
      context: string | null;
      /** The agent's own word for what it is waiting on ("Needs approval: Bash"). */
      activity: string | null;
    }
  | {
      /**
       * A session the daemon's stall rules flagged. One row per stuck session,
       * naming the rule that fired and carrying its facts, so the card offers the fix in place.
       * It claims its session before the backstop runs, so a stuck session that is also amber is
       * drawn here and not again under Waiting on you.
       */
      kind: "session_stuck";
      id: string;
      session: Session;
      stall: Stall;
      context: string | null;
    }
  | {
      /**
       * A session whose last turn the provider refused as larger than its model's context window
       * (`Session.contextNotice`, `turn_overflow`). One row per session, replaced by each refused
       * turn and gone once a turn fits, carrying Mission Control's plain explanation rather than
       * the provider's bare "Prompt is too long". Claims its session from the backstop, so a
       * resident whose loop paused for it is not drawn again under Waiting on you.
       */
      kind: "session_context";
      id: string;
      session: Session;
      notice: SessionContextNotice;
      context: string | null;
    }
  | {
      kind: "parked_finalization";
      id: string;
      runId: string;
      summary: EnsembleSummary;
      error: string;
    }
  | {
      /**
       * Worktrees automatic cleanup left alone because only the operator can decide. One
       * consolidated item in To answer (counted as 1 in `total`) while at least one issue is
       * flagged and no Q&A investigation is in flight (`pendingQuestion === null`). Claims no
       * session.
       */
      kind: "worktree_cleanup";
      id: "worktree-cleanup";
      state: WorktreeCleanupAttentionState;
    }
  | {
      /**
       * An open alert Mission Control raised about itself (`system-notifications`): a background
       * service that failed or needs the operator. One row per alert, counted as 1 in `total`
       * until it is acknowledged or its service recovers. Claims no session, even once an agent
       * is fixing it: that session has its own rows.
       */
      kind: "system_alert";
      /** `system-alert:<notification id>` (`systemAlertItemId`), also the item id its snooze is stored under. */
      id: string;
      notification: SystemNotification;
    }
  | {
      /**
       * A dispatch that did not start: one open launch-failure group (`openLaunchFailureGroups`),
       * under the `inbox-launch-failures` flag. Claims no session and is never in `total`: the
       * top bar already counts it as `did not start`, and an answer is not what it is owed.
       */
      kind: "launch_failure";
      /** `launch-failure:<group key>`, stable while the same work fails for the same reason. */
      id: string;
      group: LaunchFailureGroup;
    }
  | {
      /**
       * One agent's filed voice Replies (`voice-inbox-replies`): the written replies to voice
       * requests that were not fully spoken. Something to READ, like reports: counted toward
       * `toRead`, never `total`, and they claim no session. Grouped by speaker source key, which
       * a Reply copies at filing so the row reads after its session has gone.
       */
      kind: "voice_replies";
      /** `voice-replies:<speakerKey>` in legacy mode, or `voice-reply-group:<groupKey>` under Focused Inbox. */
      id: string;
      speakerKey: string;
      authorName: string;
      /** Ordered Replies, oldest filed first (`filedAt`, tie-broken by `id`). */
      replies: VoiceReplyItem[];
      /** Set under `focused-inbox`: opaque conversation key (`conv:<hash>` or isolated `reply:<id>`). */
      groupKey?: string;
      /** Set under `focused-inbox`: marks this row as one conversation summary counted once in `toRead`. */
      conversationGrouped?: boolean;
      /** Set under `focused-inbox`: bounded snapshot token over the currently visible members. */
      snapshotToken?: string;
    }
  | {
      /**
       * One agent's reports waiting to be read. Something to READ, never something
       * owed: these rows count toward `toRead` and never toward `total`, and they claim no session,
       * so a report can neither turn a session amber nor hide one from the backstop.
       *
       * Keyed by the report's author rather than its session: every run of one resident is one
       * author, and a report outlives the session that posted it, so there may be no live session
       * to name at all. The name is the one the report recorded when it was posted.
       */
      kind: "agent_reports";
      /** `agent-reports:<authorKey>`. */
      id: string;
      authorKey: string;
      authorName: string;
      /** This author's reports waiting to be read, each chain at its first report's place. */
      reports: ReportItem[];
      /**
       * Focused Inbox Phase 4: verified visible unread Replies paired with reports in this row,
       * keyed by `report.id`. Omitted when `focusedInbox` is off or no report in this row is paired.
       */
      pairedReplies?: Readonly<Record<string, VoiceReplyItem>>;
    };

/**
 * The inbox's sections, in the order they are drawn: the one rule the fold emits by. Derivation
 * order is a separate matter (the backstop must run after every section that claims a session),
 * so the fold builds its rows in whatever order it must and then sorts them by this.
 *
 * Agents' questions (`session_reviews`) always lead, followed directly by `session_control_request`
 * (a session or resident asking for Control other sessions), then stranded `authoring_card` rows,
 * `workflow_run`, `session_dialog`, `ensemble_decision`, and everything else in fixed order.
 * A later section is inserted at its fixed place, never appended by push order: Stuck goes
 * directly after Waiting on you, System alerts directly after Worktree cleanup, Did not start
 * directly after them, and Reports after it as the final entry. Snoozed is not a fold kind: the
 * inbox draws it after every fold section, so Reports always sits immediately before it.
 */
export const INBOX_SECTION_ORDER = [
  "session_reviews",
  "session_control_request",
  "authoring_card",
  "workflow_run",
  "session_dialog",
  "ensemble_decision",
  "pipeline_commission",
  "pipeline_halt",
  "session_blocked",
  "session_stuck",
  "session_context",
  "parked_finalization",
  "worktree_cleanup",
  "system_alert",
  "launch_failure",
  "voice_replies",
  "agent_reports",
] as const satisfies readonly AttentionItem["kind"][];

// Every kind has a place: a kind missing from the order fails to compile here.
const _everyKindOrdered: Exclude<AttentionItem["kind"], (typeof INBOX_SECTION_ORDER)[number]> extends never ? true : never = true;
void _everyKindOrdered;

const SECTION_RANK: ReadonlyMap<AttentionItem["kind"], number> = new Map(
  INBOX_SECTION_ORDER.map((kind, rank) => [kind, rank]),
);

/**
 * The inbox category each kind of row belongs to, or null for a kind no category can leave out:
 * agents' questions, and Did not start rows, which have their own preview flag and their own
 * Dismiss. Every kind is named, so a new kind fails to compile until it is placed.
 */
export const INBOX_CATEGORY_OF_KIND = {
  session_control_request: "sessionControl",
  session_dialog: "parkedMenus",
  ensemble_decision: "ensembleGates",
  parked_finalization: "ensembleGates",
  pipeline_commission: "pipelines",
  pipeline_halt: "pipelines",
  workflow_run: "workflowRuns",
  session_stuck: "stuck",
  session_blocked: "waitingOnYou",
  worktree_cleanup: "worktreeCleanup",
  system_alert: "systemAlerts",
  voice_replies: "replies",
  agent_reports: "reports",
  session_reviews: null,
  // An approval only the operator can give, like an agent's question.
  authoring_card: null,
  launch_failure: null,
  // A session that cannot take another turn until someone changes what it sends: never hidden.
  session_context: null,
} as const satisfies Record<AttentionItem["kind"], InboxCategory | null>;

export type SnoozedWorkflowRow = Pick<WorkflowRunRow, "kind" | "id" | "session" | "run" | "attention"> & { until: number };

/**
 * A system alert a "Remind me later" is holding back: listed on the Snoozed tab with its return
 * time, never in `items` or `total`. The one reminder with no session behind it.
 */
export type SnoozedSystemAlertRow = Pick<Extract<AttentionItem, { kind: "system_alert" }>, "kind" | "id" | "notification"> & {
  /** When the snooze ends, by the daemon's clock. */
  until: number;
};

export type SnoozedReminder = SnoozedStuckRow | SnoozedWorkflowRow | SnoozedSystemAlertRow;

export { workflowItemId, workflowSnoozeId };

/**
 * A Stuck row a "Remind me later" is holding back (`AttentionInput.snoozes`): listed on the
 * Snoozed tab with its return time, never in `items` or `total`.
 */
export interface SnoozedStuckRow {
  kind: "session_stuck";
  /** The Stuck row's id, `stuck:<sessionId>`: the item id its snooze is stored under. */
  id: string;
  session: Session;
  stall: Stall;
  /** When the snooze ends, by the daemon's clock. */
  until: number;
}

export interface AttentionFold {
  items: AttentionItem[];
  /**
   * How many ANSWERS the operator owes, which is not `items.length`.
   *
   * A session holding three questions is one row and three answers, and the chip has always
   * counted answers (it counted `answerableReviews.length`). Counting rows instead would have
   * made the number drop when a second question arrived on a session already listed.
   *
   * INVARIANT: `total >= ` the pulse's `need you` (sessions in an attention tone). The two
   * segments are different UNITS on purpose - agents blocked vs answers owed - but they must
   * not be different SETS, because a header reading "1 need you / 0 to answer" says a thing is
   * stuck and simultaneously offers an empty inbox to fix it in. `session_blocked` is what
   * closes the gap; `attention-pill-invariant.test.ts` is what keeps it closed.
   *
   * The one exception is the operator's own: a row they DISMISSED leaves the fold and this
   * count while the session it names may still be amber. That is the point of dismissing it
   * - "stop showing me this" - and the board card stays amber, so nothing is hidden that the
   * operator did not choose to hide. A row in an Inbox category the operator turned off
   * (`AttentionInput.categories`) is the same choice made for a whole kind: it leaves the fold
   * and this count after it has claimed its session, so that session may be amber with no
   * counted ask. The invariant holds for every row nobody dismissed, in every category that is on.
   */
  total: number;
  /**
   * How many agent reports are waiting to be read: the top bar's `to read` figure. A separate
   * figure from `total` on purpose - a report asks the operator to read something, not to
   * answer it - so a report never adds to `total` and never claims a session.
   */
  toRead: number;
  snoozedWorkflowRuns?: SnoozedWorkflowRow[];
  /**
   * The system alerts a snooze is holding back, soonest back first. Absent when there are none,
   * which includes every fold with the System alerts category off.
   */
  snoozedSystemAlerts?: SnoozedSystemAlertRow[];
  /**
   * The Stuck rows a snooze is holding back, soonest back first. Present only on a fold built
   * with `inboxRules`, so every other fold is exactly the one it always was. Empty while the
   * Stuck category is off: those snoozes are kept, but nothing lists or counts them.
   */
  snoozedStuck?: SnoozedStuckRow[];
  /**
   * Focused Inbox Phase 4/5: bounded revision digest over post-association standalone Reply groups
   * and paired Reply IDs. Present when `focusedInbox` is enabled; updates on every pairing or
   * unpairing change so downstream enrichment invalidates cleanly.
   */
  replyMembershipRevision?: string;
}

/**
 * The sentence that tells whoever is answering that they are steering one competitor.
 *
 * The gap this closes is specific: a member's question is answered on an ordinary session
 * surface, which says nothing about the run - so the operator nudging candidate 3 could not
 * tell they were tilting a comparison. The run TITLE comes from the summary when the fleet
 * has one; the link alone still knows the strategy and which candidate this is, and a
 * sentence that waited for the summary would be blank in exactly the seconds after a restart.
 *
 * The denominator is `maxMembers`, the roster the operator chose - the same choice
 * `ensembleMemberTooltip` makes, because "candidate 3 of 3" on a five-lane run that has
 * launched three changes meaning while nothing about the member does.
 */
export function ensembleRunContext(
  link: TaskEnsembleLink,
  summary: EnsembleSummary | null,
): string {
  const title = summary?.title ? ` "${summary.title}"` : "";
  return `${link.strategyLabel}${title} - candidate ${link.ordinal} of ${link.maxMembers}`;
}

export interface AttentionInput {
  workflowRuns?: readonly WorkflowRunSummary[];
  residentRuns?: readonly ResidentRunSummary[];
  sessions: readonly Session[];
  /** Live session lookup for reviews and required dialogs when the caller keeps system residents out of fleet rows. */
  reviewSessions?: readonly Session[];
  /** Reviews from the daemon. Only pending reviews with a live, non-settling session are listed. */
  reviews: readonly ReviewItem[];
  ensembles: readonly EnsembleSummary[];
  /**
   * Every pipeline run the daemon is projecting, halted or not.
   *
   * Optional, and that is the fail-open posture the whole feature ships with rather than a
   * convenience for callers: a fleet observing no engine passes nothing, gets the same fold
   * it always got, and the section below contributes no rows and no count. The narrowing to
   * halted runs happens here rather than at the call site for the reason the whole module
   * exists - the fold decides what is owed, and a caller that pre-filtered would be a second
   * opinion on it.
   */
  pipelineRuns?: readonly PipelineRun[];
  pipelineCommissions?: readonly PipelineCommission[];
  tasks?: readonly Task[];
  /**
   * Rows the operator dismissed, by item id, each with the `occurrence` it was dismissed at
   * (see `attentionDismissalKeys`). A row whose current occurrence matches is left out of the
   * list and the total; one that now says something else is shown again.
   *
   * Optional, and absent means nothing is dismissed: the fold is the same one every caller
   * that predates dismissal already gets.
   */
  dismissed?: ReadonlyMap<string, string>;
  /**
   * Agent reports the dashboard holds. Read and replaced ones are left out here, so a caller
   * may pass every report it has. Optional, and absent means no Reports section.
   */
  reports?: readonly ReportItem[];
  /**
   * Author keys whose reports are muted (`report_mutes`). Their reports are left out of the
   * Reports section and `toRead`, and are not marked read: drop a key and they are listed again.
   * Optional, and absent means nobody is muted.
   */
  mutedAuthors?: ReadonlySet<string>;
  /**
   * Filed voice Replies the dashboard holds (`voice-inbox-replies`). Optional, and absent means no
   * Replies section: the caller passes them only while the feature is on.
   */
  voiceReplies?: readonly VoiceReplyItem[];
  /**
   * Speaker source keys whose Replies are muted (`reply_mutes`). Left out of the section and
   * `toRead` without being marked read. Report mutes never hide a Reply.
   */
  mutedReplySpeakers?: ReadonlySet<string>;
  /**
   * The daemon's current stalls (`GET /api/away/stalls`). Absent, or with stall detection off, the fold draws no Stuck rows and is the fold every
   * caller that predates them already gets.
   */
  stalls?: readonly Stall[];
  /**
   * The `inbox-launch-failures` flag: one Did not start row per open launch-failure group in
   * `tasks`. Absent, the fold has no such rows and is the fold every other caller already gets.
   */
  launchFailures?: boolean;
  /**
   * Live automatic worktree cleanup attention state (`WorktreeSweep.attentionState()`). Absent, or
   * with no flagged issues or a question currently in flight, the fold emits no `worktree_cleanup`
   * item.
   */
  worktreeCleanupAttention?: WorktreeCleanupAttentionState;
  /**
   * Mission Control's open system alerts. Optional, and absent means no System alerts section:
   * the caller passes them only while `system-notifications` is on.
   */
  systemNotifications?: readonly SystemNotification[];
  /**
   * The inbox categories the operator turned off (`InboxCategories`). A missing key, or no
   * record at all, means on. A category set to `false` leaves its rows out of the list, `total`
   * and `toRead`, without resolving, dismissing or reading anything. Agents' questions are not a
   * category and are never left out.
   *
   * A row left out this way still claims its session, so the Waiting on you backstop never
   * redraws that session under a new name: the attribution rule dismissed rows already follow.
   * Reports are the exception, because a report never claims a session, listed or not.
   */
  categories?: InboxCategories;
  /**
   * The `inbox-title-bar` flag's rules. On, a Stuck row set aside by a snooze or a dismissal
   * still claims its session, whatever its tone, so the Waiting on you backstop never redraws it,
   * and `snoozes` apply. Off (absent), a dismissed Stuck row on an amber session lapses to the
   * backstop as it always did, and no snooze hides anything.
   */
  inboxRules?: boolean;
  /**
   * Active Stuck snoozes by item id (`stuck:<sessionId>`), read under `inboxRules` only. A Stuck
   * row is held back while its stall's rule equals the snoozed `rule` and `now < until`; a stall
   * under any other rule shows the row at once. Worktree cleanup dismissed for a period
   * (`cleanupSnoozedUntil`) and a snoozed system alert are held back here too, with or without
   * `inboxRules`.
   */
  snoozes?: ReadonlyMap<string, { rule: string; until: number }>;
  /**
   * The `focused-inbox` preview flag: groups visible standalone unread voice Replies by verified
   * opaque conversation key (isolating uncertain history per request), counts each conversation
   * group once in `toRead`, and exposes stable group keys and snapshot tokens.
   */
  focusedInbox?: boolean;
  /**
   * Phase 4 seam: Reply IDs paired with visible Reports are excluded from standalone grouping
   * before partitioning. Absent in Phase 3.
   */
  pairedReplyIds?: ReadonlySet<string>;
  /** Optional expiry cutoff timestamp (`filedAt <= replyExpiresBefore` is excluded before grouping). */
  replyExpiresBefore?: number;
  /**
   * The clock `until` is compared with. Absent, every snooze passed in counts as active: the
   * daemon's sweep deletes a snooze once it is due, and its broadcast is what brings the row
   * back, so this is only a guard.
   */
  now?: number;
}

/**
 * What an operator's Dismiss records for one row: the key(s) that name it, each with the
 * occurrence it was dismissed at.
 *
 * The occurrence is a fingerprint of what the row SAYS, never of when it was drawn, so a row
 * that is re-derived on every frame keeps the same one while nothing about it changes - which
 * is what keeps a dismissed row from popping back up. It changes when the obligation does:
 *
 *  - a session's questions are one key PER QUESTION, so a new question on the same session is
 *    shown while the dismissed ones stay hidden;
 *  - a Pipeline lifecycle row is its attention kind and title, so a different lifecycle
 *    problem on the same commission is shown, and a re-worded detail line is not;
 *  - a halt is its class and reason, a parked menu its prompt and rows, a blocked session its
 *    state and what it is waiting on, a stuck finalization its error;
 *  - an ensemble decision is the run, because a run parks on its decision once.
 *
 * Exported so the inbox's Dismiss and this fold's filter are the same function: a button that
 * recorded one fingerprint while the fold compared another would dismiss nothing.
 */
export function attentionDismissalKeys(item: AttentionItem): AttentionDismissalKey[] {
  switch (item.kind) {
    case "workflow_run":
      return [{ itemId: item.id, occurrence: item.attention.stopKey }];
    case "session_reviews":
      return item.reviews.filter((review) => !isWorkflowRunCard(review)).map((review) => ({ itemId: reviewDismissalId(review.id), occurrence: questionOccurrence(review) }));
    case "authoring_card":
      // The question's own key, so a card dismissed while its requester was live stays dismissed.
      return isWorkflowRunCard(item.review) ? []
        : [{ itemId: reviewDismissalId(item.review.id), occurrence: questionOccurrence(item.review) }];
    case "ensemble_decision":
      return [{ itemId: item.id, occurrence: "" }];
    case "session_dialog": {
      const dialog = activePaneDialog(item.session);
      if (item.policy !== "optional") return [];
      // Each option's number with its label, as `dialogIdentity` reads a menu: the same labels
      // renumbered pick different rows, so that is a different menu. Not `dialogIdentity`
      // itself, which also counts a driver dialog's request id - a new id for the same
      // question asked again would bring back a menu the operator dismissed.
      return [{
        itemId: item.id,
        occurrence: occurrenceOf(
          item.prompt,
          ...(dialog?.options.flatMap((option) => [String(option.number), option.label]) ?? []),
        ),
      }];
    }
    case "pipeline_commission":
      return [{ itemId: item.id, occurrence: occurrenceOf(item.attention.kind, item.attention.title) }];
    case "pipeline_halt":
      return [{ itemId: item.id, occurrence: occurrenceOf(item.haltClass, item.reason) }];
    case "session_blocked":
      return [{ itemId: item.id, occurrence: occurrenceOf(item.session.state, item.activity) }];
    case "parked_finalization":
      return [{ itemId: item.id, occurrence: occurrenceOf(item.error) }];
    case "worktree_cleanup": {
      if (item.state.capability === "inspect") {
        return item.state.issues.flatMap(issue => issue.recovery ? [cleanupCaseKey(issue.recovery)] : []);
      }
      const sorted = [...item.state.issues]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .flatMap((issue) => [issue.id, issue.reason, issue.cleanable ? "1" : "0"]);
      return [{ itemId: item.id, occurrence: occurrenceOf(String(item.state.resurfaceRevision), ...sorted) }];
    }
    case "system_alert":
      // The inbox's own way out is Acknowledge, which the daemon records on the alert. The occurrence
      // is the alert's revision, so a row dismissed by key returns when its problem changes.
      return [{ itemId: item.id, occurrence: String(item.notification.occurrenceRevision) }];
    case "session_control_request":
      // The inbox is the only answer surface. Decline settles the waiting MCP call.
      return [];
    case "agent_reports":
    case "voice_replies":
      // Mark read is a report's and a Reply's dismissal; there is nothing to dismiss without reading.
      return [];
    case "launch_failure":
      // Its Dismiss sets the failure's own `dismissedAt`, so the row, the board and `did not start`
      // clear together; a second dismissal store here could disagree with them.
      return [];
    case "session_stuck":
      return [stallDismissalKey(item.session.id, item.stall)];
    case "session_context":
      // Each refused turn is a new occurrence, so a dismissed row comes back on the next one.
      return [{ itemId: item.id, occurrence: occurrenceOf(String(item.notice.at), item.notice.message) }];
  }
}

/**
 * The one key a stall is dismissed under, whether the operator dismissed it as the inbox's Stuck
 * row or as a card in Idle's Stalled section. One key for both, so a stall hidden
 * on one surface is not drawn again on the other when the flag is switched.
 *
 * The rule and its clock-free facts, never the sentence: the sentence carries the minutes, so a
 * dismissal keyed on it would come back every minute. A stall from a daemon that predates
 * fingerprints uses its work identity and any available session episode data.
 */
export function stallDismissalKey(
  sessionId: string,
  stall: Stall,
): AttentionDismissalKey {
  return { itemId: `stuck:${sessionId}`, occurrence: occurrenceOf(stall.kind, stall.fingerprint ?? legacyStallFingerprint(stall)) };
}

/**
 * The occurrence a dismissal that never lapses is stored at: a Stuck rule dismissed for its
 * session, or a report dismissed by its root. Nothing the row says can bring it back.
 */
export const FOREVER_OCCURRENCE = "forever";

/**
 * The key a Stuck row's Dismiss writes under the `inbox-title-bar` flag: this session and
 * this rule, for good. One row per session and rule, so dismissing a second rule never
 * overwrites the first (`attention_dismissals.item_id` is unique).
 */
export function stallRuleDismissalKey(sessionId: string, kind: Stall["kind"]): AttentionDismissalKey {
  return { itemId: `stuck:${sessionId}:rule:${kind}`, occurrence: FOREVER_OCCURRENCE };
}

/** The prefix every rule-scoped Stuck dismissal of one session is stored under. */
export function stallRuleDismissalPrefix(sessionId: string): string {
  return `stuck:${sessionId}:rule:`;
}

/**
 * The key a report's Dismiss writes: its replacement chain's root, for good, so a later
 * `replaces` version stays hidden too. A new report without `replaces` is a new root.
 */
export function reportDismissalKey(rootId: string): AttentionDismissalKey {
  return { itemId: `report:${rootId}`, occurrence: FOREVER_OCCURRENCE };
}

/** Whether a report's chain was dismissed (`reportDismissalKey`). */
export function isReportDismissed(report: Pick<ReportItem, "rootId">, dismissed: ReadonlyMap<string, string> | null): boolean {
  return dismissed?.get(reportDismissalKey(report.rootId).itemId) === FOREVER_OCCURRENCE;
}

/**
 * Facts that govern whether a waiting Report is currently visible in the Inbox.
 * Passed to `isReportVisibleInInbox` by the shared fold, the daemon report/reply owners,
 * and singular voice targeting so every surface applies the exact same visibility rules.
 */
export interface ReportInboxVisibilityContext {
  /** Whether the `inbox-title-bar` / Inbox Rules model is enabled. */
  inboxRules?: boolean;
  /** Category visibility toggles (`ui.inbox.categories`). */
  categories?: InboxCategories;
  /** Legacy reports-in-inbox toggle (`ui.alerts.reportsInInbox`, honored when `inboxRules` is off). */
  reportsInInbox?: boolean;
  /** Active dismissals map (`itemId -> occurrence`), honored when `inboxRules` is on. */
  dismissed?: ReadonlyMap<string, string> | null;
  /** Muted report author keys, honored for Inbox visibility when `inboxRules` is off. */
  mutedAuthors?: ReadonlySet<string> | null;
}

/**
 * Single source of truth for whether a Report is visible in the Inbox.
 *
 * Under `inboxRules`, visibility follows the Reports category toggle and chain-root dismissals
 * (report mutes silence notifications/announcements only). Outside `inboxRules`, visibility
 * follows `reportsInInbox`, the Reports category toggle, and legacy `mutedAuthors`.
 */
export function isReportVisibleInInbox(
  report: Pick<ReportItem, "rootId" | "author" | "readAt" | "supersededBy">,
  context: ReportInboxVisibilityContext,
): boolean {
  if (!reportToRead(report)) return false;
  if (context.inboxRules) {
    if (!inboxCategoryOn(context.categories, "reports")) return false;
    return !isReportDismissed(report, context.dismissed ?? null);
  }
  if (context.reportsInInbox === false) return false;
  if (!inboxCategoryOn(context.categories, "reports")) return false;
  if (context.mutedAuthors?.has(report.author.key)) return false;
  return true;
}

/**
 * Whether a stall is dismissed: under the `inbox-title-bar` flag (`rules`), for its rule on its
 * session (`stallRuleDismissalKey`); and always by the legacy `stuck:<sessionId>` row at its kind
 * and fingerprint, so a dismissal stored before the preview keeps working. Without the preview a
 * rule row is not read, so turning the flag off restores today's kind-plus-fingerprint rule. Pre-upgrade reason hashes are read only for stalls that arrived without
 * a daemon fingerprint; new legacy writes always use the stable occurrence from
 * `stallDismissalKey`.
 */
export function isStallDismissed(
  stall: ObservedStall,
  dismissed: ReadonlyMap<string, string> | null,
  rules = false,
): boolean {
  if (!dismissed?.size) return false;
  if (rules) {
    const rule = stallRuleDismissalKey(stall.sessionId, stall.kind);
    if (dismissed.get(rule.itemId) === rule.occurrence) return true;
  }
  const key = stallDismissalKey(stall.sessionId, stall);
  const stored = dismissed.get(key.itemId);
  return stored === key.occurrence || (
    (!stall.fingerprint || stall.legacy === true) && stored === occurrenceOf(stall.kind, stall.reason)
  );
}

/** Only an exact pre-upgrade match can be rewritten to this episode's stable key. */
export function legacyStallDismissalUpgrade(stall: ObservedStall, stored: ReadonlyMap<string, string>): AttentionDismissalKey | null {
  if (!stall.legacy) return null;
  const key = stallDismissalKey(stall.sessionId, stall);
  return stored.get(key.itemId) !== key.occurrence && isStallDismissed(stall, stored) ? key : null;
}

/** A question's own dismissal key, separate from its session's row so each is dismissed alone. */
export function reviewDismissalId(reviewId: string): string {
  return `review:${reviewId}`;
}

/** A question never changes what it asks, so its id alone is the occurrence. */
const QUESTION_OCCURRENCE = "";

/**
 * A question's occurrence: its id alone, until a "Remind me later" brings it back. The operator
 * asked for that reminder, so a question they had hidden from the inbox shows again when it
 * returns - and again on each later return, which is a new reminder each time.
 */
export function questionOccurrence(review: Pick<ReviewItem, "snooze">): string {
  const reminded = review.snooze?.remindedAt;
  return reminded == null ? QUESTION_OCCURRENCE : occurrenceOf("reminder", String(reminded));
}

/**
 * Whether a pending question is currently dismissed at its active occurrence. Shared by the Inbox
 * fold, the daemon's session counts, and the session page so every surface agrees on which
 * questions still require operator attention and which are reopened by a later reminder.
 */
export function isReviewDismissed(
  review: Pick<ReviewItem, "id" | "snooze" | "kind" | "decisions">,
  dismissed: ReadonlyMap<string, string> | null | undefined,
): boolean {
  // A V2 run waits for its card, so the card stays until it is answered or snoozed.
  if (isWorkflowRunCard(review)) return false;
  return !!dismissed && dismissed.get(reviewDismissalId(review.id)) === questionOccurrence(review);
}

/**
 * A short, stable fingerprint of the parts that make a row the row it is.
 *
 * 32-bit FNV-1a over the parts joined with a NUL separator (so `["ab", "c"]` and `["a", "bc"]`
 * differ), as hex. Hashed
 * rather than stored as text so an agent's long error or a halt's reason is not copied into
 * the daemon a second time, and so the stored value has a fixed width. A collision could only
 * keep one changed row hidden, never hide a row nobody dismissed.
 */
function occurrenceOf(...parts: (string | null | undefined)[]): string {
  const text = parts.map((part) => part ?? "").join("\u0000");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isDismissed(item: AttentionItem, dismissed: ReadonlyMap<string, string>, rules = false): boolean {
  if (item.kind === "session_stuck") return isStallDismissed(item.stall, dismissed, rules);
  const keys = attentionDismissalKeys(item);
  return keys.length > 0 && keys.every((key) => dismissed.get(key.itemId) === key.occurrence);
}

/** Also supplies Idle's links before the board order decides which stalls the Inbox keeps. */
export function workflowInboxRows(
  input: Pick<AttentionInput, "workflowRuns" | "categories" | "dismissed" | "snoozes" | "now">,
  reviewSessionById: ReadonlyMap<string, Session>,
) {
  const claimedSessions = new Set<string>();
  const snoozedWorkflowRuns: SnoozedWorkflowRow[] = [];
  const workflowRows: WorkflowRunRow[] = [];
  const claimedRuns = new Set<string>();
  for (const run of input.workflowRuns ?? []) {
    const { sessionId } = run;
    const session = sessionId && reviewSessionById.get(sessionId);
    if (!session || claimedRuns.has(run.id)) continue;
    const attention = liveWorkflowAttention(run, session, input.now);
    if (!attention) continue;
    if (workflowEngineOf(run) === "v2") {
      // Its card is in the inbox already, as a question of the session.
      claimedRuns.add(run.id);
      continue;
    }
    // A hidden or deferred stop must not resurface as a parked stall or session backstop.
    claimedRuns.add(run.id);
    claimedSessions.add(session.id);
    if (!inboxCategoryOn(input.categories, "workflowRuns")) continue;
    const id = workflowItemId(run.id);
    if (input.dismissed?.get(id) === attention.stopKey) continue;
    const snoozeId = workflowSnoozeId(run.id, attention.stopKey);
    const snooze = input.snoozes?.get(snoozeId);
    if (snooze?.rule === "workflow-run" && (input.now === undefined || input.now < snooze.until)) {
      snoozedWorkflowRuns.push({ kind: "workflow_run", id: snoozeId, session, run, attention, until: snooze.until });
      continue;
    }
    workflowRows.push({
      id, kind: "workflow_run", run, session, attention,
      moves: workflowAttentionMoves,
    });
  }
  workflowRows.sort((a, b) =>
    Number(a.attention.need === "stall") - Number(b.attention.need === "stall")
    || a.attention.since - b.attention.since || a.id.localeCompare(b.id));
  return { workflowRows, snoozedWorkflowRuns, claimedRuns, claimedSessions };
}

/**
 * The queue, in the order it is drained.
 *
 * Sections are fixed and never interleave, because they are different kinds of obligation and
 * a mixed list would sort a one-click gate above a run that has been parked for an hour. The
 * order is `INBOX_SECTION_ORDER`:
 *
 *  1. **Session reviews** - answerable inline, right here, which is what makes this an inbox.
 *     Sessions stopped on their questions lead it; one still working past message-mode
 *     questions follows (`stoppedOnQuestions`).
 *  2. **Session control requests** - a live session or resident asking for Control other sessions,
 *     directly below questions from agents.
 *  3. **Workflow cards** (`authoring_card`) - workflow authoring or V2 run cards whose requesting
 *     session is settling or gone.
 *  4. **Workflow runs** - waiting or stalled V1 workflow runs.
 *  5. **Pane dialogs** - a TUI menu, answered on the card (see the inbox's comment).
 *  6. **Ensemble decisions** - a run parked on you; nothing else in the run moves until it is answered.
 *  7. **Pipeline lifecycle** - a commission whose provider lifecycle needs a person.
 *  8. **Pipeline halts** - an external engine stopped a feature and is waiting for a person.
 *  9. **Blocked sessions** - amber on the fleet with no row above; the invariant's backstop.
 * 10. **Stuck sessions** - the daemon's stall rules fired; derived before the
 *     backstop so a stuck session is not drawn twice.
 * 11. **Turns that did not fit** (`session_context`) - provider refused the last turn as too long.
 * 12. **Parked finalizations** - a stuck destructive step.
 * 13. **Worktree cleanup** - flagged worktrees needing an operator decision.
 * 14. **System alerts** - open alerts Mission Control raised about itself.
 * 15. **Did not start** - open launch failures, under `launchFailures` only. Counted in neither
 *     figure: the top bar's `did not start` already counts them.
 * 16. **Replies** - filed voice Replies, grouped by speaker, oldest first. Counted in `toRead`.
 *     A speaker whose Replies are muted (`mutedReplySpeakers`) is left out, never marked read.
 * 17. **Reports** - agent reports waiting to be read, grouped by author. Last, so the inbox's own
 *     Snoozed heading always follows it, and counted in `toRead` rather than `total`. A muted
 *     author's reports are left out (`mutedAuthors`) without being marked read.
 *
 * The five that predate pipelines keep their relative order exactly: the pipeline sections were
 * inserted, never interleaved, so a fleet observing no engine renders the identical list.
 *
 * Within a section the oldest wait leads, so draining top-to-bottom answers whoever has been
 * waiting longest. Every order is total (a timestamp then an id) so the list cannot reshuffle
 * between two renders of the same state.
 */
export function foldAttention(input: AttentionInput): AttentionFold {
  const items: AttentionItem[] = [];
  const dismissed = input.dismissed ?? NOTHING_DISMISSED;
  const sessionById = new Map(input.sessions.map((s) => [s.id, s]));
  const reviewSessions = input.reviewSessions ?? input.sessions;
  const reviewSessionById = reviewSessions === input.sessions
    ? sessionById
    : new Map(reviewSessions.map((session) => [session.id, session]));
  const summaryByRun = new Map(input.ensembles.map((e) => [e.id, e]));
  /** Sessions that already own a row, so the section (6) backstop cannot double-count them. */
  const represented = new Set<string>();
  const contextFor = (session: Session): string | null => {
    const link = session.task?.ensemble ?? null;
    return link ? ensembleRunContext(link, summaryByRun.get(link.runId) ?? null) : null;
  };

  // (1) Runs parked on a human decision.
  for (const summary of [...input.ensembles]
    .filter((e) => e.status === "awaiting_decision")
    .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1))) {
    items.push({
      kind: "ensemble_decision",
      id: `ensemble-decision:${summary.id}`,
      runId: summary.id,
      summary,
    });
  }

  // (2) Answerable reviews, grouped by the session that raised them. Grouped rather than
  // listed flat because the header (agent, name, run context) belongs to the session, and a
  // session with three questions is one thing to sit down with, not three.
  //
  // A settling session's questions are dropped, mirroring `stateDisplay`'s precedence, which
  // returns on `exited`/`stopping` ABOVE its `pendingReviews` check. Without this the fold
  // listed answers nobody could deliver: an exited session carries its reviews for the whole
  // 8s eviction linger (`EXIT_LINGER_MS`) before `orphanReviewsFor` settles them, and a
  // `stopping` session whose driver hangs while draining carries them indefinitely.
  //
  // A question the operator dismissed is dropped here, one question at a time, so a new one on
  // the same session is still shown. Its session is still CLAIMED, though: a session whose
  // every question was dismissed is amber, and leaving it unclaimed would let the backstop in
  // section (6) redraw it as "Waiting on you" - the dismissed row popping back under a new name.
  const bySession = new Map<string, ReviewItem[]>();
  const strandedCards: AttentionItem[] = [];
  for (const review of input.reviews) {
    if (review.status !== "pending") continue;
    const session = reviewSessionById.get(review.sessionId);
    if (!session || isSettling(session)) {
      // A card Mission Control filed outlives its session: its own row, so it stays answerable.
      if (isDaemonWorkflowCard(review) && !isReviewDismissed(review, dismissed)) {
        strandedCards.push({ kind: "authoring_card", id: `authoring-card:${review.id}`, review, requester: session ?? null });
      }
      continue;
    }
    if (isReviewDismissed(review, dismissed)) {
      represented.add(session.id);
      continue;
    }
    const group = bySession.get(review.sessionId);
    if (group) group.push(review);
    else bySession.set(review.sessionId, [review]);
  }
  // Sessions that have stopped on their questions lead, then oldest question first. A row of
  // message-mode questions whose agent is still working past them waits below
  // every stopped one: it is owed an answer, but nothing has stopped for it yet.
  const pausedResidents = pausedResidentSessionIds(input.residentRuns, reviewSessions);
  const groups = [...bySession.entries()].map(([sessionId, reviews]) => {
    const session = reviewSessionById.get(sessionId)!;
    const residentPaused = pausedResidents.has(sessionId);
    return {
      session,
      residentPaused,
      stopped: stoppedOnQuestions(asQuestionAgent(session, pausedResidents), reviews),
      reviews: [...reviews].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)),
    };
  });
  groups.sort(
    (a, b) =>
      Number(b.stopped) - Number(a.stopped) ||
      (a.reviews[0]?.createdAt ?? 0) - (b.reviews[0]?.createdAt ?? 0) ||
      (a.session.id < b.session.id ? -1 : 1),
  );
  for (const group of groups) {
    represented.add(group.session.id);
    items.push({
      kind: "session_reviews",
      id: `reviews:${group.session.id}`,
      session: group.session,
      reviews: group.reviews,
      context: contextFor(group.session),
      residentPaused: group.residentPaused,
    });
  }

  // Oldest card first. They claim no session: a settling requester has no fleet amber to claim.
  strandedCards.sort((a, b) => {
    const left = (a as Extract<AttentionItem, { kind: "authoring_card" }>).review;
    const right = (b as Extract<AttentionItem, { kind: "authoring_card" }>).review;
    return left.createdAt - right.createdAt || (left.id < right.id ? -1 : 1);
  });
  items.push(...strandedCards);

  const { workflowRows, snoozedWorkflowRuns, claimedRuns, claimedSessions } = workflowInboxRows(input, reviewSessionById);
  for (const sessionId of claimedSessions) represented.add(sessionId);
  items.push(...workflowRows);

  for (const item of controlRequestItems(input.sessions)) {
    represented.add(item.session.id);
    items.push(item);
  }

  // (3) A review and a live menu can coexist. Each needs its own answer.
  for (const item of dialogItems(reviewSessions, contextFor, sessionById)) {
    represented.add(item.session.id);
    items.push(item);
  }

  // (4) and (5) Pipelines whose lifecycle or engine stopped for a person.
  //
  // BEFORE the backstop below, deliberately. The backstop's whole job is to claim what
  // nothing else did, so any section derived after it would be a section whose rows had
  // already been drawn as something else - and a halt drawn as "waiting on you" would name
  // the agent rather than the run and offer to focus a card that has usually exited.
  //
  // Oldest wait leads, like every other section: `updatedAt` is when the projection last
  // changed, which for a halted run is when it stopped. Ties break on the run key so the
  // order is total and two renders of one fleet cannot reshuffle.
  for (const { commission, attention } of pipelineCommissionAttentionEntries({
    commissions: input.pipelineCommissions,
    tasks: input.tasks,
    runs: input.pipelineRuns,
    sessions: input.sessions,
  })
    .filter((entry): entry is { commission: PipelineCommission; attention: PipelineCommissionAttention } => entry.attention !== null)
    .sort((a, b) => a.attention.priority - b.attention.priority || a.commission.updatedAt - b.commission.updatedAt)) {
    const sessionIds = input.sessions
      .filter((session) => session.task?.id === commission.taskId)
      .map((session) => session.id);
    for (const id of sessionIds) represented.add(id);
    items.push({
      kind: "pipeline_commission",
      id: `pipeline-commission:${commission.id}`,
      commission,
      attention,
      sessionIds,
    });
  }
  for (const run of [...(input.pipelineRuns ?? [])]
    .filter((run) => run.halt !== null)
    .sort(
      (a, b) =>
        a.updatedAt - b.updatedAt || (pipelineRunKeyOf(a) < pipelineRunKeyOf(b) ? -1 : 1),
    )) {
    items.push({
      kind: "pipeline_halt",
      id: `pipeline-halt:${pipelineRunKeyOf(run)}`,
      run,
      haltClass: run.halt!.class,
      reason: run.halt!.reason,
      runbook: pipelineHaltRunbookLine(run.provider, run.halt!.class),
    });
  }

  const snoozedStuck: SnoozedStuckRow[] = [];
  // (7) Sessions the daemon's stall rules flagged, when the caller passes them in. Derived
  // BEFORE the backstop for the reason the pipeline sections are: the backstop claims what
  // nothing else did, and a stuck session it had already drawn as "Waiting on you" would be one
  // problem shown twice. A session with questions keeps its question row; only the backstop
  // yields. A stall for a session the fleet no longer holds, one on its way out, or one currently
  // working is dropped: nudges are withdrawn as soon as a session enters `working` and never
  // surfaced in the Inbox while `working`. Longest stuck leads; ties break on the session id.
  for (const stall of [...(input.stalls ?? [])].sort(
    (a, b) => b.forMs - a.forMs || (a.sessionId < b.sessionId ? -1 : 1),
  )) {
    if (stall.kind === "workflow-parked" && stall.workflowRunId && claimedRuns.has(stall.workflowRunId)) continue;
    const session = sessionById.get(stall.sessionId);
    if (!session || isSettling(session) || session.state === "working" || session.state === "starting") continue;
    const item: AttentionItem = {
      kind: "session_stuck",
      id: stallDismissalKey(session.id, stall).itemId,
      session,
      stall,
      context: contextFor(session),
    };
    if (isDismissed(item, dismissed, input.inboxRules)) {
      // Without the preview's rules, a dismissed Stuck row keeps claiming its session only while
      // the session is not amber. The stall's fingerprint does not follow the session's state, so
      // an escalation dismissed here and then a permission prompt on the same session would
      // otherwise leave an amber session with no row at all: the backstop draws it under Waiting
      // on you instead, as it would without the stall. Under the preview a dismissal is the
      // operator setting the row aside for good, so it claims its session like every other row
      // set aside, and an amber state with a row of its own is claimed by that row.
      if (!input.inboxRules && stateDisplay(session).tone === "attention") continue;
      represented.add(session.id);
      items.push(item);
      continue;
    }
    // A Stuck row held back by "Remind me later" claims its session too, so the backstop never
    // redraws it as Waiting on you. It is listed on the Snoozed tab instead, while the Stuck
    // category is on; turning Stuck off keeps the snooze stored and lists nothing.
    const snooze = input.inboxRules ? input.snoozes?.get(item.id) : undefined;
    if (snooze && snooze.rule === stall.kind && (input.now === undefined || input.now < snooze.until)) {
      represented.add(session.id);
      if (inboxCategoryOn(input.categories, "stuck")) {
        snoozedStuck.push({ kind: "session_stuck", id: item.id, session, stall, until: snooze.until });
      }
      continue;
    }
    represented.add(session.id);
    items.push(item);
  }

  // (7b) Sessions whose last turn did not fit their model's context window. Before the backstop,
  // which would otherwise draw a resident paused for it as "Waiting on you" with no explanation.
  // Newest refusal first; ties break on the session id. From every live session, system residents
  // included: a refused Copilot turn has a row too, which opens its console.
  for (const session of reviewSessions
    .filter((s) => s.contextNotice?.kind === "turn_overflow" && !isSettling(s))
    .sort((a, b) => b.contextNotice!.at - a.contextNotice!.at || (a.id < b.id ? -1 : 1))) {
    const item: AttentionItem = {
      kind: "session_context",
      id: `context:${session.id}`,
      session,
      notice: session.contextNotice!,
      context: contextFor(session),
    };
    represented.add(session.id);
    if (!isDismissed(item, dismissed)) items.push(item);
  }

  // (6) The backstop: sessions the fleet paints amber that nothing above accounts for. See
  // the `session_blocked` doc for the two populations this catches. Ordered by name then id
  // like the dialogs, because a lifecycle state carries no "waiting since" to sort on.
  // A `needs-you` pause is not a reason of its own. Older daemons wrote it to mirror the session,
  // and the loop releases it on observation; until it does, the session's open question or
  // approval already has a row (or an attention tone). Surfacing it here printed
  // "Waiting on you: needs-you" with nothing to answer once the question was gone.
  const residentPauses = new Map((input.residentRuns ?? [])
    .filter((run) => run.loopState === "paused" && run.pauseReason !== RESIDENT_OPERATOR_PAUSE_REASON &&
      run.pauseReason !== RESIDENT_NEEDS_YOU_PAUSE_REASON)
    .map((run) => [run.taskId, run.pauseReason]));
  const blocked = input.sessions
    .filter((s) => !represented.has(s.id) && (stateDisplay(s).tone === "attention" || (s.task && residentPauses.has(s.task.id))))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  for (const session of blocked) {
    items.push({
      kind: "session_blocked",
      id: blockedSessionItemId(session.id),
      session,
      context: contextFor(session),
      activity: (session.task && residentPauses.get(session.task.id)) || session.activity,
    });
  }

  // (8) A finalization that stopped on an error. The run is past its decision and holding a
  // half-finished destructive step, which is a retry only a person can ask for.
  for (const summary of [...input.ensembles]
    .filter((e) => e.status === "finalizing" && e.error)
    .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1))) {
    items.push({
      kind: "parked_finalization",
      id: `finalization:${summary.id}`,
      runId: summary.id,
      summary,
      error: summary.error!,
    });
  }

  // (8b) Worktrees automatic cleanup left alone because only the operator can decide. One
  // consolidated row while at least one issue is flagged and no Q&A investigation is in flight.
  const cleanup = input.worktreeCleanupAttention;
  const worktreeCleanup = cleanup?.capability === "inspect"
    ? { ...cleanup, issues: cleanup.issues.filter(issue => issue.recovery && !caseDismissed(issue.recovery, dismissed) &&
        cleanupSnoozedUntil(cleanupCaseKey(issue.recovery).itemId, input.snoozes, input.now) === null) }
    : cleanup;
  // Dismissed for a period, the card stays away for all of it, whatever is flagged meanwhile.
  const cardSnoozed = cleanup?.capability === "inspect" &&
    cleanupSnoozedUntil(CLEANUP_CARD_ITEM_ID, input.snoozes, input.now) !== null;
  if (!cardSnoozed && worktreeCleanup && worktreeCleanup.issues.length > 0 && worktreeCleanup.pendingQuestion === null) {
    items.push({
      kind: "worktree_cleanup",
      id: CLEANUP_CARD_ITEM_ID,
      state: worktreeCleanup,
    });
  }

  // (8c) Mission Control's own open alerts, longest open first. A snooze moves one to the Snoozed
  // tab whichever flags are on; the daemon drops that snooze when the alert's problem changes.
  const snoozedSystemAlerts: SnoozedSystemAlertRow[] = [];
  if (inboxCategoryOn(input.categories, "systemAlerts")) {
    for (const notification of [...(input.systemNotifications ?? [])]
      .sort((a, b) => a.firstSeenAt - b.firstSeenAt || (a.id < b.id ? -1 : 1))) {
      const id = systemAlertItemId(notification.id);
      const snooze = input.snoozes?.get(id);
      if (snooze?.rule === "system-alert" && (input.now === undefined || input.now < snooze.until)) {
        snoozedSystemAlerts.push({ kind: "system_alert", id, notification, until: snooze.until });
      } else {
        items.push({ kind: "system_alert", id, notification });
      }
    }
    snoozedSystemAlerts.sort((a, b) => a.until - b.until || (a.id < b.id ? -1 : 1));
  }

  // (9) Dispatches that did not start, oldest failure first like every other section.
  if (input.launchFailures) {
    for (const group of openLaunchFailureGroups(input.tasks ?? []).reverse()) {
      items.push({ kind: "launch_failure", id: launchFailureItemId(group), group });
    }
  }

  // (10) & (11) Filter visible Reports and Replies FIRST using the shared visibility predicate,
  // pair verified matches under `focused-inbox`, then group remaining standalone Replies so pairing
  // removes attached extras before partitioning and counts each visible pair once under Reports.
  const reportVisibility: ReportInboxVisibilityContext = {
    inboxRules: input.inboxRules,
    categories: input.categories,
    dismissed: input.dismissed ?? null,
    mutedAuthors: input.mutedAuthors ?? null,
  };
  const visibleReports = (input.reports ?? []).filter((report) =>
    isReportVisibleInInbox(report, reportVisibility),
  );

  let pairedReplyByReportId: ReadonlyMap<string, VoiceReplyItem> | null = null;
  let replyMembershipRevision: string | undefined;

  if (input.focusedInbox) {
    const visibleReplies = filterVisibleReplies({
      voiceReplies: input.voiceReplies,
      mutedReplySpeakers: input.mutedReplySpeakers,
      categories: input.categories,
      replyExpiresBefore: input.replyExpiresBefore,
    });

    const pairProjection = projectReportReplyPairs({ visibleReports, visibleReplies });
    pairedReplyByReportId = pairProjection.pairedReplyByReportId;
    let effectivePairedReplyIds: ReadonlySet<string> = pairProjection.pairedReplyIds;
    if (input.pairedReplyIds && input.pairedReplyIds.size > 0) {
      const merged = new Set(pairProjection.pairedReplyIds);
      for (const id of input.pairedReplyIds) merged.add(id);
      effectivePairedReplyIds = merged;
    }

    const replyGroups = projectVisibleReplyGroups({
      voiceReplies: visibleReplies,
      pairedReplyIds: effectivePairedReplyIds,
    });
    replyMembershipRevision = standaloneReplyMembershipRevision(replyGroups, effectivePairedReplyIds);
    for (const group of replyGroups) {
      items.push({
        kind: "voice_replies",
        id: group.cardKey,
        speakerKey: group.speakerKey,
        authorName: group.authorName,
        replies: [...group.replies],
        groupKey: group.groupKey,
        conversationGrouped: true,
        snapshotToken: group.snapshotToken,
      });
    }
  } else {
    const repliesBySpeaker = new Map<string, VoiceReplyItem[]>();
    for (const reply of input.voiceReplies ?? []) {
      if (input.mutedReplySpeakers?.has(reply.author.key)) continue;
      const group = repliesBySpeaker.get(reply.author.key);
      if (group) group.push(reply);
      else repliesBySpeaker.set(reply.author.key, [reply]);
    }
    const byFiling = (a: VoiceReplyItem, b: VoiceReplyItem) => a.filedAt - b.filedAt || (a.id < b.id ? -1 : 1);
    for (const [speakerKey, replies] of [...repliesBySpeaker.entries()]
      .map(([key, group]) => [key, [...group].sort(byFiling)] as const)
      .sort(([keyA, a], [keyB, b]) => byFiling(a[0]!, b[0]!) || (keyA < keyB ? -1 : 1))) {
      const newest = replies.at(-1)!;
      items.push({ kind: "voice_replies", id: "voice-replies:" + speakerKey, speakerKey, authorName: reportAuthorLabel(newest.author), replies });
    }
  }

  // (11) Agent reports waiting to be read, one row per author. A report that replaced another keeps
  // the place of the first report of its chain (`rootCreatedAt`), so an update does not jump the
  // queue; authors are ordered by their oldest report, so the longest wait still leads.
  const reportsByAuthor = new Map<string, ReportItem[]>();
  for (const report of visibleReports) {
    const group = reportsByAuthor.get(report.author.key);
    if (group) group.push(report);
    else reportsByAuthor.set(report.author.key, [report]);
  }
  const byQueuePlace = (a: ReportItem, b: ReportItem) =>
    a.rootCreatedAt - b.rootCreatedAt || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
  for (const [authorKey, reports] of [...reportsByAuthor.entries()]
    .map(([key, group]) => [key, [...group].sort(byQueuePlace)] as const)
    .sort(([keyA, a], [keyB, b]) => byQueuePlace(a[0]!, b[0]!) || (keyA < keyB ? -1 : 1))) {
    const newest = reports.reduce((latest, report) => (report.createdAt > latest.createdAt ? report : latest));
    let pairedReplies: Record<string, VoiceReplyItem> | undefined;
    if (pairedReplyByReportId && pairedReplyByReportId.size > 0) {
      for (const report of reports) {
        const paired = pairedReplyByReportId.get(report.id);
        if (paired) {
          pairedReplies ??= {};
          pairedReplies[report.id] = paired;
        }
      }
    }
    items.push({
      kind: "agent_reports",
      id: `agent-reports:${authorKey}`,
      authorKey,
      authorName: reportAuthorLabel(newest.author),
      reports,
      ...(pairedReplies ? { pairedReplies } : {}),
    });
  }

  // Every other dismissed row leaves LAST, after every section has claimed its sessions, for
  // the reason section (2) gives: a dismissed menu or Pipeline row filtered out any earlier
  // would leave its session unclaimed, and the backstop would draw it again as "Waiting on you".
  // Questions were already filtered one by one above, so their rows are never dropped here.
  // A row in a category the operator turned off leaves here too, and for the same reason: it
  // has already claimed its session. Questions belong to no category, so they always stay.
  // Drawn in the section order, whatever order the sections had to be derived in. The sort is
  // stable, so each section keeps the order it was built in.
  items.sort((a, b) => SECTION_RANK.get(a.kind)! - SECTION_RANK.get(b.kind)!);
  const categories = input.categories;
  const listed = categories && Object.values(categories).includes(false)
    ? items.filter((item) => {
        if (item.kind === "session_dialog" && item.policy !== "optional") return true;
        const category = INBOX_CATEGORY_OF_KIND[item.kind];
        return category === null || inboxCategoryOn(categories, category);
      })
    : items;
  const visible =
    dismissed.size === 0
      ? listed
      // Report rows are never dismissed: Mark read is how a report leaves, and their empty key
      // list must never be read as "every key dismissed" by a later change to `isDismissed`.
      : listed.filter((item) => item.kind === "session_reviews" || item.kind === "authoring_card" || item.kind === "agent_reports" || item.kind === "voice_replies" ||
        item.kind === "launch_failure" || !isDismissed(item, dismissed, input.inboxRules));
  let total = 0;
  let toRead = 0;
  for (const item of visible) {
    if (item.kind === "agent_reports") toRead += item.reports.length;
    else if (item.kind === "voice_replies") toRead += item.conversationGrouped ? 1 : item.replies.length;
    // Counted by the top bar's own `did not start` figure, never as an answer owed.
    else if (item.kind !== "launch_failure") total += item.kind === "session_reviews" ? item.reviews.length : 1;
  }
  const extra = {
    ...(replyMembershipRevision !== undefined ? { replyMembershipRevision } : {}),
    ...(snoozedWorkflowRuns.length ? { snoozedWorkflowRuns } : {}),
    ...(snoozedSystemAlerts.length ? { snoozedSystemAlerts } : {}),
  };
  if (!input.inboxRules) return { items: visible, total, toRead, ...extra };
  snoozedStuck.sort((a, b) => a.until - b.until || (a.id < b.id ? -1 : 1));
  return { items: visible, total, toRead, snoozedStuck, ...extra };
}

/**
 * An approval must stay reachable until answered or withdrawn. A terminal exposes no
 * reliable kind, so keep every single-choice menu with actual options. Never infer an
 * approval (or a safe answer) from an agent's wording.
 */
function dialogPolicy(dialog: PaneDialog): "permission" | "required" | "optional" {
  switch (dialog.kind) {
    case "permission":
    case "approval":
    case "trust":
      return "permission";
    case "plan":
      return "required";
    case "question":
      return dialog.operatorInboxOnly ? "required" : "optional";
    case undefined:
      return dialog.operatorInboxOnly || (!dialog.multiSelect && dialog.options.length > 0) ? "required" : "optional";
  }
}

/** Without a fleet lookup only required dialogs can be shown, even during dismissal recovery. */
function dialogItems(
  sessions: readonly Session[],
  contextFor: (session: Session) => string | null,
  fleet?: ReadonlyMap<string, Session>,
) {
  return sessions.flatMap(session => {
    const dialog = activePaneDialog(session);
    if (!dialog) return [];
    const policy = dialogPolicy(dialog);
    if (policy === "optional" && !fleet?.has(session.id)) return [];
    return [{
      kind: "session_dialog" as const,
      id: `dialog:${session.id}`,
      policy,
      session,
      context: contextFor(session),
      prompt: dialog.prompt ?? null,
    }];
  }).sort((a, b) =>
    Number(b.policy === "permission") - Number(a.policy === "permission") ||
    (a.session.name < b.session.name ? -1 : a.session.name > b.session.name ? 1 : a.id < b.id ? -1 : 1));
}

/** A hook can announce a wait before the session supplies its answerable menu. */
export function blockedSessionItemId(sessionId: string): string {
  return `blocked:${sessionId}`;
}

function controlRequestItems(sessions: readonly Session[]) {
  return sessions.flatMap((session) => {
    const ask = session.sessionControlRequest;
    if (!ask || session.sessionControlEnabled || isSettling(session)) return [];
    return [{ kind: "session_control_request" as const, id: `control-request:${ask.id}`, session, request: ask }];
  }).sort((a, b) => a.request.requestedAt - b.request.requestedAt || a.id.localeCompare(b.id));
}

/** A Did not start row's id, so an entry point can ask the inbox to open on that row. */
export function launchFailureItemId(group: Pick<LaunchFailureGroup, "key">): string {
  return "launch-failure:" + group.key;
}

const NOTHING_DISMISSED: ReadonlyMap<string, string> = new Map();

/**
 * The fold while the operator's dismissals are unknown: still loading, or unreadable for as long
 * as the read keeps failing. Every row that can be dismissed is held back, because drawing one
 * over "nothing dismissed" would bring back rows the operator hid. Required dialogs, session control requests and reports have their
 * own resolution actions and stay available while dismissals load.
 *
 * `rules` is the `inbox-title-bar` flag's: its `categories` leave out a category that is off,
 * as the full fold does, and with `inboxRules` a report can be dismissed by its root, so reports
 * are held back with every other dismissible row. Without `rules` the result is unchanged.
 * `launchFailureTasks`, under the `inbox-launch-failures` flag, keeps the Did not start rows:
 * their dismissal is the failure's own, so nothing about them is unknown. `voiceReplies` keeps the
 * Replies rows for the same reason: Mark read is their only way out, so no dismissal can hide one.
 */
export function foldWhileDismissalsUnknown(
  reports?: readonly ReportItem[],
  controlRequestSessions: readonly Session[] = [],
  mutedAuthors?: ReadonlySet<string>,
  rules?: {
    reviewSessions?: readonly Session[];
    categories?: InboxCategories; inboxRules?: boolean; launchFailureTasks?: readonly Task[];
    voiceReplies?: readonly VoiceReplyItem[]; mutedReplySpeakers?: ReadonlySet<string>;
    focusedInbox?: boolean; pairedReplyIds?: ReadonlySet<string>; replyExpiresBefore?: number;
  },
): AttentionFold {
  const heldReports = rules?.inboxRules || !inboxCategoryOn(rules?.categories, "reports") ? undefined : reports;
  const heldReplies = inboxCategoryOn(rules?.categories, "replies") ? rules?.voiceReplies : undefined;
  const reportFold = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    ...(heldReports ? { reports: heldReports } : {}),
    ...(mutedAuthors ? { mutedAuthors } : {}),
    ...(rules?.launchFailureTasks ? { tasks: rules.launchFailureTasks, launchFailures: true } : {}),
    ...(heldReplies ? { voiceReplies: heldReplies, ...(rules?.mutedReplySpeakers ? { mutedReplySpeakers: rules.mutedReplySpeakers } : {}) } : {}),
    ...(rules?.focusedInbox ? { focusedInbox: true } : {}),
    ...(rules?.pairedReplyIds ? { pairedReplyIds: rules.pairedReplyIds } : {}),
    ...(rules?.replyExpiresBefore !== undefined ? { replyExpiresBefore: rules.replyExpiresBefore } : {}),
  });
  const requests = inboxCategoryOn(rules?.categories, "sessionControl") ? controlRequestItems(controlRequestSessions) : [];
  const dialogs = dialogItems(rules?.reviewSessions ?? controlRequestSessions, session =>
    session.task?.ensemble ? ensembleRunContext(session.task.ensemble, null) : null);
  const held = { ...reportFold, items: [...requests, ...dialogs, ...reportFold.items], total: requests.length + dialogs.length };
  return rules?.inboxRules ? { ...held, snoozedStuck: [] } : held;
}
