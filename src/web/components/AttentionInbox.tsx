import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { FOCUSED_INBOX_FLAG_ID, REPLY_BRIEFS_FLAG_ID, REPORT_BRIEFS_FLAG_ID, INBOX_FILE_PREVIEWS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { REPLY_REMOVAL_REASON_LABELS, type VoiceReplyDeliveryFailure, type VoiceReplyItem } from "@shared/voice-replies.ts";
import { dismissPreservedReplyDraft, usePreservedReplyDrafts } from "../lib/reportDrafts.ts";
import { PreviewLinksContext } from "./Markdown.tsx";
import { InboxFilePreview, type InboxFile } from "./InboxFilePreview.tsx";
import { VOICE_FLAG } from "@shared/voice.ts";
import { useInboxWrittenDetail } from "../lib/inbox-categories.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { ResidentNamesContext, agentNamePairView, agentNameView, type AgentNameView } from "../lib/agent-names.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { LiveSessionsContext, authorSubject, sessionSubject, type InboxSubject } from "../lib/inbox-subject.ts";
import { InboxHead, InboxSubjectName } from "./InboxHead.tsx";
import { relativeTime } from "../lib/format.ts";
import { api } from "../lib/api.ts";
import { visibleCaseKeys } from "../lib/cleanup-groups.ts";
import { CleanupSnoozesContext } from "./CleanupCases.tsx";
import { ensembleStageWord } from "@shared/ensemble.ts";
import {
  PIPELINE_HALT_ACTIONS,
  PIPELINE_HALT_CLASS_INFO,
  PIPELINE_HALT_CONSOLES,
  PIPELINE_PROVIDER_INFO,
} from "@shared/pipeline.ts";
import { PipelineActions } from "../pipelines/PipelineActions.tsx";
import { pipelineRunHash } from "../workflows/useWorkflowRoute.ts";
import type { AttentionDismissalKey } from "@shared/protocol.ts";
import { isWorkflowRunCard } from "@shared/workflow-v2/cards.ts";
import {
  attentionDismissalKeys,
  reportDismissalKey,
  stallRuleDismissalKey,
  type AttentionFold,
  type AttentionItem,
} from "../lib/attention.ts";
import type { AttentionSnoozeRule } from "@shared/protocol.ts";
import type { ReviewSnoozeDelayId } from "@shared/review-snooze.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { AgentDot, EnsembleProgressDots } from "./session-bits.tsx";
import { ReviewCard } from "./ReviewModal.tsx";
import { useWorkspacePaths, type SessionFilesController } from "../lib/sessionFiles.ts";
import type { Session, ReviewItem } from "@shared/types.ts";
import type { SnoozedQuestion } from "../lib/review-snooze.ts";
import { SnoozedInboxRow, SnoozedReminderInboxRow } from "./ReviewSnooze.tsx";
import { voiceReplyGroupKey } from "@shared/inbox/reply-groups.ts";
import { ReportCard } from "./ReportCard.tsx";
import { ReplyCard, ReplyGroupCard, type InboxReplyControls } from "./ReplyCard.tsx";
import type { ReplyTarget, ReportItem, ReportSession } from "@shared/reports.ts";
import type { ReportEntryControls, ReportPublishState } from "../lib/sessionReports.ts";
import { SessionControlRequestCard } from "./SessionControlRequestCard.tsx";
import { activePaneDialog } from "@shared/session.ts";
import { PaneDialogPrompt } from "./PaneDialogPrompt.tsx";
import { InboxSplitView, type BeginInboxSubmission } from "./InboxSplitView.tsx";
import {
  inboxItemLabel,
  type InboxOpen,
  entryHoldsReply,
  deepLinkReplyUnavailable,
  extractReplyDeepLinkId,
  inboxSplitEntries,
  initialQuestionFocusId,
  initialSplitKey,
  type InboxSplitEntry,
  type InboxViewBookmark,
} from "../lib/inbox-split.ts";
import { WorkflowRunCard } from "./WorkflowRunCard.tsx";
import { StuckCard } from "./StuckCard.tsx";
import { RunSessionButton, RunSessionRefusal, useRunSessionResume, type RunSessionResume } from "./RunSessionButton.tsx";
import type { RunSession } from "../lib/run-session.ts";
import { SYSTEM_ALERT_GLYPH, SystemAlertCard, type SystemAlertControls } from "./SystemAlertCard.tsx";
import { LaunchFailureInboxCard } from "./LaunchFailures.tsx";
import { WorkflowNeedIcon } from "./WorkflowNeed.tsx";
import { WorktreeCleanupInboxCard } from "./WorktreeCleanupInboxCard.tsx";
import { latestLaunchFailure } from "@shared/launch-failure.ts";
import { fullTaskTitle } from "@shared/title.ts";
import {
  PausedResidentsContext,
  QUESTION_ACTION_COPY,
  allMessageMode,
  asQuestionAgent,
  questionAgentStatus,
} from "../lib/async-questions.ts";

/**
 * One place to drain everything that is waiting on a person.
 *
 * It replaces a chip that opened the FIRST answerable review's session modal: a second blocked
 * session, a run parked on your decision, and a stuck finalization were
 * all things the operator found by noticing them. What is drawn here is the fold in
 * `lib/attention.ts` and nothing else - this component decides no ordering, no counting and no
 * severity, so the chip's figure and the list cannot disagree, and the app keeps ONE alert
 * engine rather than growing a second one behind a modal.
 *
 * A MODAL, not a chip-anchored popover. In the desktop shell the topbar IS the title bar and
 * carries `-webkit-app-region: drag`; a floating layer over it hovers correctly while the OS
 * swallows its clicks, because only an explicit `no-drag` subtracts from the region. The shared
 * `.modal-backdrop` is already in that list, so routing through `<Overlay>` inherits the fix
 * instead of adding a second thing to remember (`desktop-drag-region.test.ts`).
 *
 * Reviews are answered HERE, inline, through the same `ReviewCard` the per-session modal draws -
 * `api.resolveReview` is all it needs, and two agents' questions in one document stay separate
 * because the card names its radio group after the review id. Live menus use the same
 * request-bound or screen-verified PaneDialogPrompt as the session.
 *
 * Most rows can be dismissed. Required prompts and control requests stay until answered or withdrawn. Some rows have
 * nothing to answer here at all - a Pipeline lifecycle problem, a halt the engine's own CLI
 * clears - and a queue that could only be drained by fixing everything in it kept showing them
 * on every open. Dismiss removes the row from this list and from the `to answer` count, and the
 * daemon remembers it, so it stays gone across reloads and windows until the row says something
 * new (`attentionDismissalKeys` decides what "new" means for each kind). Nothing is sent to an
 * agent and nothing is resolved: a question's own Dismiss, on its card, is the one that answers.
 */

/** The heading each kind of obligation sits under. The fold groups them; this names them. */
const SECTION_TITLES: Record<AttentionItem["kind"], string> = {
  ensemble_decision: "Decisions",
  session_control_request: "Session control requests",
  session_reviews: "Questions from agents",
  authoring_card: "Workflow cards",
  session_dialog: "Parked on a menu",
  pipeline_halt: "Pipeline halts",
  workflow_run: "Workflow runs",
  pipeline_commission: "Pipeline lifecycle",
  session_blocked: "Waiting on you",
  session_stuck: "Stuck",
  session_context: "Did not fit",
  parked_finalization: "Stuck finalizations",
  worktree_cleanup: "Worktree cleanup",
  system_alert: "System alerts",
  launch_failure: "Did not start",
  voice_replies: "Replies",
  agent_reports: "Reports",
};

/**
 * What the Reports section needs from the dashboard: which report is open on screen
 * (`openReportId` lives in App, so there is one answer to it), and the two things a card does.
 */
export interface InboxReportControls extends ReportEntryControls {
  /** Where a reply to this report can go now (`replyTarget` over the live sessions and runs). */
  targetFor: (report: ReportItem) => ReplyTarget;
  /** What the header offers for its session (`reportSession`). */
  sessionFor: (report: ReportItem) => ReportSession;
  /** Reply to it. Resolves to why the daemon refused, or null. */
  onReply: (report: ReportItem, text: string) => Promise<string | null>;
  /** Start, or retry, its follow-up task. Resolves to why it failed, or null. */
  onFollowUp: (report: ReportItem, text: string) => Promise<string | null>;
  /** Author keys whose reports are muted. A listed row never has one; the pinned band may. */
  mutedAuthors: ReadonlySet<string>;
  /** Mute this report's author. Resolves to why the daemon refused, or null. */
  onMute: (report: ReportItem) => Promise<string | null>;
  /**
   * Mark all read, for exactly these ids: the reports the Reports section lists at the click.
   * Resolves to why the daemon refused, or null.
   */
  onMarkAllRead: (ids: readonly string[]) => Promise<string | null>;
  /** Publish its attached document as a scout archive. The outcome lands in `publishStateFor`. */
  onPublish: (report: ReportItem) => void;
  /** Its Publish as scout state: in flight, and why the last attempt published nothing. */
  publishStateFor: (report: ReportItem) => ReportPublishState;
  archivesRevision?: number;
  /** Go to its published archive. */
  onOpenArchive: (report: ReportItem) => void;
  /** Explicitly labeled transactional joint read for a visible Report + paired Reply. */
  onMarkReadWithReply?: (report: ReportItem, reply: VoiceReplyItem) => Promise<string | null>;
}

/**
 * A report opened from its notification that the inbox does not list: unlisted by
 * the setting, already read, or from an author muted after the notification arrived. Drawn on its
 * own above every section, outside the fold, so it moves no section and changes no figure.
 */
export type PinnedReport =
  | { status: "loading" }
  | { status: "ready"; report: ReportItem }
  | { status: "failed" };

/**
 * The `inbox-title-bar` flag's controls. Present only while the flag is on: with it, a Stuck
 * row's Dismiss is scoped to its rule, a Stuck row offers Remind me later, a report offers Dismiss
 * by its root, and a mute no longer hides reports.
 */
export interface InboxRulesControls {
  /** Snooze a Stuck row for the rule it shows. Resolves to why the daemon refused, or null. */
  onRemindLater: (itemId: string, rule: AttentionSnoozeRule, delay: ReviewSnoozeDelayId) => Promise<string | null>;
  /** Show now: clear a Stuck row's snooze. Resolves to why the daemon refused, or null. */
  onShowNow: (itemId: string) => Promise<string | null>;
}

export function AttentionInbox({
  fold,
  voiceFill,
  focusSessionId,
  focusItemId,
  focusEntryKey,
  dialogTarget,
  sessionTargeted = false,
  titleBar = false,
  snoozed = [],
  onClose,
  onDismiss,
  onOpenEnsemble,
  onOpenSession,
  runSessionFor,
  onOpenWorktreeSettings,
  onOpenPipelineCommission = () => undefined,
  onShowLaunchFailure,
  reports,
  replies,
  replyDeliveryFailures = [],
  onDismissReplyDeliveryFailure,
  liveSessionIds,
  held = false,
  onOpenRun = (runId) => {
    window.location.hash = `#/runs/${encodeURIComponent(runId)}`;
  },
  onComplete,
  onReplyBox,
  pinned = null,
  files,
  onOpenPath,
  rules,
  workflowRules = rules,
  systemAlerts,
  initialView = null,
  onOpenInboxSettings,
}: {
  fold: AttentionFold;
  voiceFill?: import("../lib/voice-inbox.ts").InboxFill;
  /** Session whose first visible question should receive focus when the inbox opens. */
  focusSessionId?: string | null;
  /** The review an Answer stands for: a session-targeted open selects its row (`initialSplitKey`). */
  focusItemId?: string;
  /** The entry to select on open when it is listed (`InboxOpen.focusEntryKey`). */
  focusEntryKey?: string;
  dialogTarget?: InboxOpen["dialogTarget"];
  /** A session-targeted open (`InboxOpen.sessionTargeted`), which selects by that order. */
  sessionTargeted?: boolean;
  /**
   * The `inbox-title-bar` flag: no question heading takes focus on open, and the split view
   * focuses the one selection instead, the row at full width or the pane when it fills the Inbox.
   */
  titleBar?: boolean;
  /**
   * Questions the operator chose "Remind me later" on, listed in their own section after
   * everything that needs an answer now. Outside the fold and its `total` on purpose: nothing
   * here is owed yet, and the `to answer` figure promises exactly what is owed.
   */
  snoozed?: readonly SnoozedQuestion[];
  onClose: () => void;
  /**
   * Dismiss one row's keys without resolving it. Resolves to an error when the daemon did not
   * store it - the row is back by then - or to null.
   */
  onDismiss: (keys: readonly AttentionDismissalKey[]) => Promise<string | null>;
  /** Open a run's detail (the dossier, when it is parked on a decision). */
  onOpenEnsemble: (runId: string) => void;
  /** Open the session in its usual dashboard surface. */
  onOpenSession: (sessionId: string) => void;
  /** Where a workflow card's run is now, which can differ from the session that asked. */
  runSessionFor?: (review: ReviewItem) => RunSession;
  /** Open Settings > Worktrees from a worktree cleanup card. */
  onOpenWorktreeSettings?: () => void;
  onOpenPipelineCommission?: (commissionId: string) => void;
  /** Show a Did not start row's failure where the fleet draws it. The inbox closes first. */
  onShowLaunchFailure?: (taskId: string) => void;
  /**
   * The Reports section's state and actions. Required, with no inert default: a
   * Reports row whose toggle and Mark read did nothing would look like a working inbox.
   */
  reports: InboxReportControls;
  /**
   * The Replies section's actions (`voice-inbox-replies`). Absent while the feature is off, when
   * the fold holds no Replies either.
   */
  replies?: InboxReplyControls;
  /** Content-free Reply storage failures surfaced under Focused Inbox (never holds reply text). */
  replyDeliveryFailures?: readonly VoiceReplyDeliveryFailure[];
  /** Dismiss one content-free Reply storage failure notice. */
  onDismissReplyDeliveryFailure?: (id: string) => Promise<string | null>;
  /** Currently live session IDs, used to gate Open conversation on preserved drafts and failures. */
  liveSessionIds?: ReadonlySet<string>;
  /**
   * The operator's dismissals are not known yet (still loading, or unreadable), so every row
   * that can be dismissed is held back. Reports and control requests remain available. The heading then says the
   * answers are held rather than claiming there is nothing to answer.
   */
  held?: boolean;
  /** Open a workflow run on the Runs page, for a Stuck row about a parked run. */
  onOpenRun?: (runId: string) => void;
  /** Open a session's Complete dialog, for a Stuck row's Mark done. The inbox closes first, like every deep link. */
  onComplete?: (sessionId: string) => void;
  /** A Stuck row's message box appearing or going, by session (the `onReplyBox` contract). */
  onReplyBox?: (sessionId: string, present: boolean) => void;
  /** The report a notification opened that no section lists, drawn above them; null for none. */
  pinned?: PinnedReport | null;
  /**
   * The inbox and the per-session review modal use this store's checkout listing
   * to identify file paths in questions and plans.
   */
  files?: SessionFilesController;
  /** Open one checkout file in the session's Files tab. Used when inbox previews are off. */
  onOpenPath?: (sessionId: string, path: string, line?: number | null) => void;
  /** The `inbox-title-bar` flag's controls; absent while the flag is off. */
  rules?: InboxRulesControls;
  workflowRules?: InboxRulesControls;
  /** What a system alert's card and snoozed row do; absent while `system-notifications` is off. */
  systemAlerts?: SystemAlertControls;
  /** Restored split-view state when returning from Settings > Inbox. */
  initialView?: InboxViewBookmark | null;
  /** Open Settings > Inbox with a return path back to the current Inbox state. */
  onOpenInboxSettings?: (view: InboxViewBookmark) => void;
}): React.JSX.Element {
  const [initialQuestionId] = useState(() => initialQuestionFocusId(fold, focusSessionId ?? null, titleBar));
  const questionTitle = useRef<HTMLHeadingElement>(null);
  const inboxSettingsButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (initialView?.focusTarget === "inbox-settings") {
      const button = inboxSettingsButton.current;
      if (button && button.getClientRects().length > 0) {
        button.focus({ preventScroll: true });
        return;
      }
    }
    const title = questionTitle.current;
    if (!title) return;
    title.focus({ preventScroll: true });
    title.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);
  // A refused Mark read, by report, drawn under its card until it is tried again.
  const [readRefused, setReadRefused] = useState<ReadonlyMap<string, string>>(new Map());
  const markRead = (report: ReportItem) => {
    setReadRefused((current) => {
      if (!current.has(report.id)) return current;
      const next = new Map(current);
      next.delete(report.id);
      return next;
    });
    return reports.onMarkRead(report).then((error) => {
      if (error) setReadRefused((current) => new Map(current).set(report.id, error));
    });
  };
  // A refused Mute shares the card's error line with a refused Mark read: one line, the latest.
  const mute = (report: ReportItem) => {
    void reports.onMute(report).then((error) => {
      if (error) setReadRefused((current) => new Map(current).set(report.id, error));
    });
  };
  // Mark all read sends the ids the Reports section lists now, never the pinned band's report:
  // a report that arrives after the click, or one opened only from a notification, stays.
  const listedReportIds = fold.items.flatMap((item) => (item.kind === "agent_reports" ? item.reports.map((report) => report.id) : []));
  // A refused Mark all read, kept with the reports the press was for, and drawn only while one of
  // them is still listed. Cleared another way (Mark read, a reply, a mute), the line goes with
  // them, and a report that arrives later never brings back a refusal nobody made for it. After a
  // press refused partway, the reports of the refused batch are still listed, so the reason stays.
  const [markAllRefused, setMarkAllRefused] = useState<{ error: string; ids: ReadonlySet<string> } | null>(null);
  const markAllRead = () => {
    setMarkAllRefused(null);
    const ids = listedReportIds;
    void reports.onMarkAllRead(ids).then((error) => setMarkAllRefused(error ? { error, ids: new Set(ids) } : null));
  };
  const markAllRefusal = markAllRefused && listedReportIds.some((id) => markAllRefused.ids.has(id))
    ? markAllRefused.error
    : null;
  // Every deep link LEAVES: what it opens is somewhere else, and an inbox still covering it
  // would hide the thing the click asked for. Answering a review in place does not close.
  // The path handler is built ONCE and reads the latest `onClose` and `onOpenPath` through refs.
  // It reaches every question's `Markdown`, whose memo compares the link handler by identity,
  // and App rebuilds both props on every render - a fresh wrapper here re-parsed every open
  // question on every SSE frame, where the inbox used to pass no handler and never did.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const openPathRef = useRef(onOpenPath);
  openPathRef.current = onOpenPath;
  const pathsLinkable = Boolean(onOpenPath);
  const previewEnabled = useFeatureFlag(INBOX_FILE_PREVIEWS_FLAG_ID);
  const [preview, setPreview] = useState<InboxFile | null>(null);
  const sessions = useContext(LiveSessionsContext);
  useLayoutEffect(() => {
    if (preview && (!previewEnabled || !sessions.some(session => session.id === preview.sessionId))) setPreview(null);
  }, [preview, previewEnabled, sessions]);
  const openInboxPath = useMemo(
    () => pathsLinkable
      ? (sessionId: string, path: string, line?: number | null) => {
          if (previewEnabled) {
            setPreview({ sessionId, path, line });
            return;
          }
          closeRef.current();
          openPathRef.current?.(sessionId, path, line);
        }
      : undefined,
    [pathsLinkable, previewEnabled],
  );
  const leave = (go: () => void) => () => {
    onClose();
    go();
  };
  const openSession = (sessionId: string) => leave(() => onOpenSession(sessionId))();
  // Held here rather than in the card, so a redrawn card keeps its Resuming state and a closed
  // inbox never pulls the operator to a session they stopped waiting for.
  const sessionResume = useRunSessionResume(liveSessionIds, openSession);
  // A refused dismissal, by row: the row comes back as soon as the write fails, and this says
  // why beneath it rather than leaving the operator to wonder whether the click registered.
  //
  // Kept with WHAT the row said when it was refused, and drawn only while it says nothing more.
  // Keyed by row alone, the reason outlived the problem it was about: a row that went on to
  // report something new showed "Could not dismiss" under a problem nobody had tried to dismiss.
  // Not "says exactly the same", though: a row of questions too long for one request is
  // dismissed in batches, and when one batch is refused the row comes back holding only that
  // batch's questions - still things the operator tried to dismiss, and still owed the reason.
  const [refused, setRefused] = useState<
    ReadonlyMap<string, { error: string; said: ReadonlySet<string> }>
  >(new Map());
  const dismiss = (item: AttentionItem, selection?: readonly string[]) => () => {
    setRefused((current) => {
      if (!current.has(item.id)) return current;
      const next = new Map(current);
      next.delete(item.id);
      return next;
    });
    const said = new Set(rowSays(item));
    // Under the preview a Stuck row is dismissed for its rule, for good, rather than until it
    // reports something new.
    const keys = rules && item.kind === "session_stuck"
      ? [stallRuleDismissalKey(item.session.id, item.stall.kind)]
      : selection && item.kind === "worktree_cleanup"
        ? attentionDismissalKeys({ ...item, state: { ...item.state, issues: item.state.issues.filter(issue => selection.includes(issue.id)) } })
        : attentionDismissalKeys(item);
    void onDismiss(keys).then((error) => {
      if (error) setRefused((current) => new Map(current).set(item.id, { error, said }));
    });
  };

  // The cleanup card lists one page of cases. Dismissing the card covers the pages it does not list
  // too, or the next page would bring it straight back.
  const { snoozes: cleanupSnoozes } = useContext(CleanupSnoozesContext);
  const dismissEveryCase = (item: AttentionItem) => () => {
    const said = new Set(rowSays(item));
    void visibleCaseKeys(api.cleanupCases, cleanupSnoozes).then((keys) => keys ? onDismiss(keys)
      : "Could not read every worktree, so none was dismissed. Try again.").then((error) => {
      setRefused((current) => {
        const next = new Map(current);
        if (error) next.set(item.id, { error, said });
        else next.delete(item.id);
        return next;
      });
    });
  };

  // Under the preview, a report's Dismiss: its root, so later versions that replace it stay gone.
  // A refusal shares the card's error line with a refused Mark read.
  const dismissReport = rules
    ? (report: ReportItem) => () => {
        void onDismiss([reportDismissalKey(report.rootId)]).then((error) => {
          if (error) setReadRefused((current) => new Map(current).set(report.id, error));
        });
      }
    : undefined;

  // The report a notification opened, as its band draws it. The split pane draws the same card.
  const pinnedCard = (report: ReportItem) => (
    <ReportCard
      report={report}
      open={reports.openReportId === report.id}
      target={reports.targetFor(report)}
      session={reports.sessionFor(report)}
      onOpenSession={(sessionId) => leave(() => onOpenSession(sessionId))()}
      onToggle={() => reports.onToggle(report)}
      onMarkRead={() => markRead(report)}
      onReply={(text) => reports.onReply(report, text)}
      onFollowUp={(text) => reports.onFollowUp(report, text)}
      muted={reports.mutedAuthors.has(report.author.key)}
      onMute={() => mute(report)}
      onOpenDocument={() => reports.onOpenDocument(report)}
      onPublish={() => reports.onPublish(report)}
      publishState={reports.publishStateFor(report)}
      archivesRevision={reports.archivesRevision}
      onOpenArchive={() => reports.onOpenArchive(report)}
      error={readRefused.get(report.id) ?? null}
    />
  );
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const reportBriefs = useFeatureFlag(REPORT_BRIEFS_FLAG_ID);
  const replyBriefs = useFeatureFlag(REPLY_BRIEFS_FLAG_ID);
  const deepLinkReplyId = extractReplyDeepLinkId(focusEntryKey);
  const augmentedReplies = useMemo<InboxReplyControls | undefined>(
    () =>
      replies
        ? {
            ...replies,
            onOpenSession: replies.onOpenSession ?? ((sessionId: string) => {
              onClose();
              onOpenSession(sessionId);
            }),
            liveSessionIds: replies.liveSessionIds ?? liveSessionIds,
            ...(onOpenInboxSettings
              ? {
                  onOpenInboxSettings: () =>
                    onOpenInboxSettings({
                      ...(captureViewRef.current?.() ?? { tab: "all", selected: null, detail: false, listScrollTop: 0, paneScrollTop: 0 }),
                      focusTarget: "inbox-settings",
                    }),
                }
              : {}),
          }
        : undefined,
    [replies, onClose, onOpenSession, liveSessionIds, onOpenInboxSettings],
  );
  // One row's card and its refused dismissal, drawn in the pane for the selected entry, narrowed
  // to its one question or report.
  const itemNode = (item: AttentionItem, beginSubmission: BeginInboxSubmission) => (
    <>
      <InboxItem
        item={item}
        initialQuestionId={initialQuestionId}
        questionTitleRef={questionTitle}
        reports={reports}
        replies={augmentedReplies}
        focusedInbox={focusedInbox}
        deepLinkReplyId={deepLinkReplyId}
        onMarkRead={markRead}
        onMute={mute}
        readRefused={readRefused}
        dismissButton={<DismissButton item={item} onDismiss={dismiss(item)} />}
        onOpenEnsemble={(runId) => leave(() => onOpenEnsemble(runId))()}
        onOpenSession={openSession}
        runSessionFor={runSessionFor}
        sessionResume={sessionResume}
        onOpenWorktreeSettings={onOpenWorktreeSettings && (() => leave(onOpenWorktreeSettings)())}
        onOpenPipelineCommission={(commissionId) => leave(() => onOpenPipelineCommission(commissionId))()}
        onShowLaunchFailure={onShowLaunchFailure && ((taskId) => leave(() => onShowLaunchFailure(taskId))())}
        onOpenRun={(runId) => leave(() => onOpenRun(runId))()}
        beginSubmission={beginSubmission}
        onComplete={onComplete && ((sessionId) => leave(() => onComplete(sessionId))())}
        onReplyBox={onReplyBox}
        files={files}
        onOpenPath={openInboxPath}
        onDismiss={dismiss(item)}
        onDismissCases={ids => (ids ? dismiss(item, ids) : dismissEveryCase(item))()}
        onLeave={onClose}
        rules={item.kind === "workflow_run" ? workflowRules : rules}
        systemAlerts={systemAlerts && { ...systemAlerts, onOpenSettings: (link) => leave(() => systemAlerts.onOpenSettings(link))() }}
        onDismissReport={dismissReport}
      />
      {saysNothingNew(item, refused.get(item.id)?.said) && (
        <p className="inbox-line inbox-error" role="alert">
          {refused.get(item.id)!.error}
        </p>
      )}
    </>
  );
  const markAllButton = (
    <InboxActionButton
      action="mark-all-read"
      name={SECTION_TITLES.agent_reports}
      className="btn btn-ghost inbox-section-action"
      tooltip={`Mark the ${listedReportIds.length} listed report${listedReportIds.length === 1 ? "" : "s"} read. A report that arrives after this click stays`}
      onClick={markAllRead}
    />
  );
  const preservedDrafts = usePreservedReplyDrafts();
  const [writtenDetail] = useInboxWrittenDetail();
  const [dismissFailureError, setDismissFailureError] = useState<string | null>(null);
  const captureViewRef = useRef<(() => InboxViewBookmark) | null>(null);
  const snoozedCount = snoozed.length + (fold.snoozedStuck?.length ?? 0) + (fold.snoozedWorkflowRuns?.length ?? 0)
    + (fold.snoozedSystemAlerts?.length ?? 0);
  const didNotStart = fold.items.filter((item) => item.kind === "launch_failure").length;
  const emptyText = snoozedCount > 0
    ? "Nothing needs an answer right now. Snoozed questions come back here on their own at the time you chose."
    : "You are all clear. Agents' questions, ensemble decisions and stuck finalizations collect here as they arrive.";
  const pinnedReport = pinned?.status === "ready" ? pinned.report : null;
  const splitEntries = inboxSplitEntries(fold, snoozed, pinnedReport, { focusedInbox, writtenDetail, reportBriefs, replyBriefs });
  // Decided once per open: a linked Reply the operator then clears is gone, not unavailable.
  const deepLinkListed = deepLinkReplyId !== null && splitEntries.some((entry) => entryHoldsReply(entry, deepLinkReplyId));
  const [deepLinkSeen, setDeepLinkSeen] = useState<string | null>(null);
  useEffect(() => {
    if (deepLinkListed) setDeepLinkSeen(deepLinkReplyId);
  }, [deepLinkListed, deepLinkReplyId]);
  const missingDeepLinkReply = focusedInbox && deepLinkReplyUnavailable({ deepLinkReplyId, listed: deepLinkListed, seen: deepLinkSeen });


  const inbox = (
    <Overlay
      id={OVERLAY_IDS.attention}
      onClose={onClose}
      className="modal attention-inbox is-split"
      // `Overlay` defaults `role` to undefined, and an `aria-label` on a role-less div is
      // dropped by most screen readers - so this modal announced itself as nothing at all,
      // alone among the overlays (every sibling passes this). It is also what lets a test
      // address the inbox by role instead of by class.
      role="dialog"
      ariaLabel="Attention inbox"
      ariaModal
      showVoiceTranscript
    >
      <header className="modal-head">
        <div>
          {/*
            "to answer", matching the segment that opens this - not "need you", which is the
            OTHER segment (sessions in an attention tone). Clicking `3 to answer` and landing
            on a panel headed `3 need you` made the operator reconcile two labels for one
            figure at the moment they were trying to drain it.
          */}
          <strong>{fold.total > 0 ? `${fold.total} to answer` : held ? "Answers held" : "Nothing to answer"}</strong>
          {held && <span className="dim"> · held items appear once your inbox dismissals can be read</span>}
          {/* Enumerates the sections below, so it has to grow when one does - a subtitle that
              lists four kinds of obligation over a panel holding five reads as a panel showing
              you less than it has. */}
          <span className="dim">
            {replies
              ? ` · answers, decisions, halts, stuck sessions, turns that did not fit, stuck finalizations, worktree cleanup, ${systemAlerts ? "system alerts, " : ""}replies and reports`
              : ` · answers, decisions, halts, stuck sessions, turns that did not fit, stuck finalizations, worktree cleanup${systemAlerts ? ", system alerts" : ""} and reports`}
          </span>
          {fold.toRead > 0 && <span className="dim"> · {fold.toRead} to read</span>}
          {focusedInbox && replyDeliveryFailures.length > 0 && (
            <span className="dim">
              {" · "}
              {replyDeliveryFailures.length}{" "}
              {replyDeliveryFailures.length === 1 ? "reply failed" : "replies failed"}
            </span>
          )}
          {didNotStart > 0 && <span className="dim"> · {didNotStart} did not start</span>}
          {snoozedCount > 0 && <span className="dim"> · {snoozedCount} snoozed</span>}
        </div>
        <div className="modal-head-actions">
          {focusedInbox && onOpenInboxSettings && (
            <Tooltip label="Open Settings > Inbox to adjust Inbox volume and written detail">
              <button
                ref={inboxSettingsButton}
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenInboxSettings({
                  ...(captureViewRef.current?.() ?? { tab: "all", selected: null, detail: false, listScrollTop: 0, paneScrollTop: 0 }),
                  focusTarget: "inbox-settings",
                })}
              >
                Inbox settings
              </button>
            </Tooltip>
          )}
          <Tooltip label="Close the inbox - nothing is resolved">
            <button className="btn btn-ghost" onClick={onClose}>
              Close (esc)
            </button>
          </Tooltip>
        </div>
      </header>
      {/* A notification's report joins the list once it has loaded; until then, or when it could
          not be loaded, this band says so. */}
      {pinned && pinned.status !== "ready" && (
        <section className="modal-bleed inbox-split-notice" aria-label="Opened from a notification">
          <span className="inbox-split-kind">Opened from a notification</span>
          <p className={`inbox-line${pinned.status === "failed" ? " inbox-error" : " dim"}`} role={pinned.status === "failed" ? "alert" : undefined}>
            {pinned.status === "failed" ? "This report could not be loaded." : "Loading the report..."}
          </p>
        </section>
      )}
      {missingDeepLinkReply && (
        <section className="modal-bleed inbox-split-notice" aria-label="Linked reply unavailable">
          <p className="inbox-line dim" role="status">
            That reply is no longer in the inbox (it may have been marked read or expired). No action was retargeted.
          </p>
        </section>
      )}
      {focusedInbox && replyDeliveryFailures.length > 0 && (
        <section className="modal-bleed inbox-delivery-failures" aria-label="Reply delivery failures">
          {replyDeliveryFailures.map((failure) => {
            const canOpen = Boolean(failure.sessionId) && (!liveSessionIds || liveSessionIds.has(failure.sessionId));
            return (
              <div key={failure.id} className="inbox-delivery-failure-row">
                <p className="inbox-line" role="status">
                  Could not save a reply from <strong>{failure.authorName}</strong> to the inbox.
                  {canOpen ? " Open the conversation to read it." : " That conversation is no longer open."}
                </p>
                <div className="inbox-delivery-failure-actions">
                  {canOpen && (
                    <Tooltip label="Open this conversation to read the reply">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => {
                          onClose();
                          onOpenSession(failure.sessionId);
                        }}
                      >
                        Open conversation
                      </button>
                    </Tooltip>
                  )}
                  {onDismissReplyDeliveryFailure && (
                    <Tooltip label="Dismiss this delivery failure notice">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={async () => {
                          setDismissFailureError(null);
                          const err = await onDismissReplyDeliveryFailure(failure.id);
                          if (err) setDismissFailureError(err);
                        }}
                      >
                        Dismiss
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
          {dismissFailureError && (
            <p className="inbox-line inbox-error" role="alert">
              {dismissFailureError}
            </p>
          )}
        </section>
      )}
      {focusedInbox && preservedDrafts.length > 0 && (
        <section className="modal-bleed inbox-preserved-drafts" aria-label="Saved reply drafts">
          {preservedDrafts.map((draft) => {
            const canOpen = Boolean(draft.sessionId) && (!liveSessionIds || liveSessionIds.has(draft.sessionId));
            const reasonText = draft.reason ? REPLY_REMOVAL_REASON_LABELS[draft.reason] : "Removed from the inbox.";
            return (
              <div key={draft.replyId} className="inbox-preserved-draft-row">
                <p className="inbox-line" role="status">
                  <strong>Saved draft for {draft.authorName}</strong>
                  {" · "}
                  {reasonText}
                  {" Nothing was sent to another reply."}
                </p>
                <textarea
                  className="agent-report-reply inbox-preserved-draft-text"
                  aria-label={`Saved draft for ${draft.authorName}`}
                  value={draft.text}
                  readOnly
                  rows={2}
                />
                <div className="inbox-preserved-draft-actions">
                  {canOpen && (
                    <Tooltip label="Open this conversation to send your saved draft there">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => {
                          onClose();
                          onOpenSession(draft.sessionId);
                        }}
                      >
                        Open conversation
                      </button>
                    </Tooltip>
                  )}
                  <Tooltip label="Discard this saved reply draft">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => dismissPreservedReplyDraft(draft.replyId)}
                    >
                      Dismiss draft
                    </button>
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </section>
      )}
      <InboxSplitView
        entries={splitEntries}
        dialogTarget={dialogTarget}
        voiceFill={preview ? undefined : voiceFill}
        initialView={initialView}
        captureViewRef={captureViewRef}
        initialKey={initialSplitKey(splitEntries, focusSessionId ?? null, reports.openReportId, {
          focusReviewId: focusItemId ?? null,
          sessionTargeted,
          dialogTarget,
          focusEntryKey: focusEntryKey ?? null,
        })}
        focusOnOpen={titleBar}
        held={held}
        openReportId={reports.openReportId}
        onToggleReport={reports.onToggle}
        renderEntry={(entry, beginSubmission) => {
          if (entry.type === "item") return itemNode(entry.item, beginSubmission);
          if (entry.type === "snoozed") return <SnoozedInboxRow review={entry.snoozed.review} session={entry.snoozed.session} onOpenSession={openSession}
            runSession={isWorkflowRunCard(entry.snoozed.review) ? runSessionFor?.(entry.snoozed.review) : undefined} resume={sessionResume} />;
          if (entry.type === "snoozedReminder") return <SnoozedReminderInboxRow row={entry.reminder} onOpenSession={openSession} onShowNow={
            (entry.reminder.kind === "workflow_run" ? workflowRules : entry.reminder.kind === "system_alert" ? systemAlerts : rules)?.onShowNow} />;
          return (
            <section aria-label="Opened from a notification">
              {pinnedCard(entry.report)}
            </section>
          );
        }}
        renderSubject={(entry) => <SplitSubject entry={entry} />}
        headingFor={splitHeading}
        reportsHeadAction={
          <>
            {markAllButton}
            {markAllRefusal && <p className="inbox-line inbox-error inbox-split-refusal" role="alert">{markAllRefusal}</p>}
          </>
        }
        emptyText={emptyText}
        // A submit that leaves nothing at all in the inbox closes it; anything left is moved on to.
        onEmptied={onClose}
      />
    </Overlay>
  );
  return (
    <>
      <PreviewLinksContext.Provider value={previewEnabled}>{inbox}</PreviewLinksContext.Provider>
      {preview && previewEnabled && (
        <InboxFilePreview file={preview} paths={files?.pathIndex?.[preview.sessionId]} onChange={setPreview} />
      )}
    </>
  );
}

function splitHeading(entry: InboxSplitEntry): string {
  switch (entry.group) {
    case "pinned":
      return "Opened from a notification";
    case "elsewhere":
      return "Opens elsewhere";
    case "snoozed":
      return "Snoozed";
    case "read":
      return entry.type === "item" && entry.item.kind === "voice_replies" ? SECTION_TITLES.voice_replies : SECTION_TITLES.agent_reports;
    case "notice":
      return SECTION_TITLES.launch_failure;
    case "answer":
      if (entry.type === "item" && entry.item.kind === "session_dialog" && entry.item.policy === "permission") return "Permission requests";
      // The fold already lists stalled runs last, so this names the split without moving a row.
      if (entry.type === "item" && entry.item.kind === "workflow_run")
        return `${SECTION_TITLES.workflow_run} · ${entry.item.attention.need === "stall" ? "Stalled" : "Needs you"}`;
      return entry.type === "item" ? SECTION_TITLES[entry.item.kind] : "";
  }
}

/** Who a list row is about, by the same naming rule as the pane's header. */
function SplitSubject({ entry }: { entry: InboxSplitEntry }): React.JSX.Element {
  if (entry.type === "item") return <>
    {entry.item.kind === "workflow_run" && <WorkflowNeedIcon need={entry.item.attention.need} labelled />}
    <ItemSubject item={entry.item} />
  </>;
  if (entry.type === "snoozed") return <SessionSubject session={entry.snoozed.session} />;
  if (entry.type === "snoozedReminder") return "session" in entry.reminder
    ? <SessionSubject session={entry.reminder.session} />
    : <InboxSubjectName subject={{ name: entry.reminder.notification.sourceLabel, colorId: null, glyph: SYSTEM_ALERT_GLYPH }} />;
  return <PinnedSubject report={entry.report} />;
}

function PinnedSubject({ report }: { report: ReportItem }): React.JSX.Element {
  return <InboxSubjectName subject={useReportSubject(report)} />;
}

function ItemSubject({ item }: { item: AttentionItem }): React.JSX.Element {
  return <InboxSubjectName subject={useItemSubject(item)} />;
}

function SessionSubject({ session }: { session: Session }): React.JSX.Element {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  return <InboxSubjectName subject={sessionSubject(session, runs, spokenNames)} />;
}

/** The glyph a row that is not about a session leads with, in the list and in the pane. */
const KIND_GLYPHS: Partial<Record<AttentionItem["kind"], string>> = {
  pipeline_commission: "⇶",
  pipeline_halt: "⇶",
  ensemble_decision: "⧉",
  parked_finalization: "⧉",
  worktree_cleanup: "⑂",
  system_alert: SYSTEM_ALERT_GLYPH,
  launch_failure: "⊘",
};

/**
 * Who a row is about, as the inbox's naming layout draws it (`InboxSubject`): a session by its
 * session name and call sign, a Reply or a Report by its session's names (current while the
 * session is live, stored otherwise), and anything else by what it is about, with its glyph.
 */
function useItemSubject(item: AttentionItem): InboxSubject {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  const sessions = useContext(LiveSessionsContext);
  if ("session" in item) return sessionSubject(item.session, runs, spokenNames);
  const filed = item.kind === "agent_reports" ? item.reports[0] : item.kind === "voice_replies" ? item.replies.at(-1) ?? item.replies[0] : undefined;
  if (filed) return authorSubject(filed, sessions, runs, spokenNames);
  return { name: inboxSubject(item), colorId: null, ...(KIND_GLYPHS[item.kind] && { glyph: KIND_GLYPHS[item.kind] }) };
}

function useReportSubject(report: ReportItem): InboxSubject {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  const sessions = useContext(LiveSessionsContext);
  return authorSubject(report, sessions, runs, spokenNames);
}

/**
 * One session's questions, drawn through the same `ReviewCard` the per-session modal draws and
 * fed the same checkout listing, through the same hook. Without it a question opened from here
 * printed its paths as plain text while the very same question, opened from the conversation's
 * badge, linked them.
 */
function InboxReviewCards({
  session,
  reviews,
  initialQuestionId,
  questionTitleRef,
  files,
  onOpenPath,
}: {
  session: Session;
  reviews: readonly ReviewItem[];
  initialQuestionId?: string;
  questionTitleRef: Ref<HTMLHeadingElement>;
  files?: SessionFilesController;
  onOpenPath?: (sessionId: string, path: string, line?: number | null) => void;
}): React.JSX.Element {
  const checkoutPaths = useWorkspacePaths(files, session.id, Boolean(session.cwd && onOpenPath));
  const sessionId = session.id;
  // Stable while the handler and session are, for `Markdown`'s memo - see `openInboxPath`.
  const openSessionFile = useCallback(
    (path: string, line?: number | null) => onOpenPath?.(sessionId, path, line),
    [onOpenPath, sessionId],
  );
  const openPath = onOpenPath ? openSessionFile : undefined;
  // No `onMovedToChat`: a question moved to chat is settled like any other submit, so the inbox
  // moves on to the next item instead of leaving for the conversation, and closes only when
  // nothing is left (`InboxSplitView`). The review modal still goes to chat.
  return (
    <>
      {reviews.map((review) => (
        <ReviewCard
          key={review.id}
          review={review}
          namesAsker={false}
          titleRef={review.id === initialQuestionId ? questionTitleRef : undefined}
          session={session}
          note={session.note}
          checkoutPaths={checkoutPaths}
          onOpenPath={openPath}
        />
      ))}
    </>
  );
}

/**
 * What a row says, as dismissing it would record it: every key it would dismiss, each with the
 * occurrence it is at now - for a row of questions, one entry per question.
 */
function rowSays(item: AttentionItem): string[] {
  return attentionDismissalKeys(item).map((key) => `${key.itemId}=${key.occurrence}`);
}

/**
 * Whether a row reports nothing it did not report when `said` was taken: no new question, and
 * no single-key row at a new occurrence. Fewer is fine - that is a partly stored dismissal, or
 * questions answered since.
 */
function saysNothingNew(item: AttentionItem, said: ReadonlySet<string> | undefined): boolean {
  return said !== undefined && rowSays(item).every((entry) => said.has(entry));
}

/**
 * What a row is about: the name its header prints, and the name its Dismiss says it removes.
 * One function for both, so the button's accessible name always matches the row it sits in.
 *
 * A row about a session names its agent by the one naming rule, in a resident's board colour.
 * With `voice` on, the name stays the title and the call sign rides beside it (`agentNamePairView`), so a row
 * reads as what the agent is working on as well as what to say to it. `spoken` is the single name
 * the row's spoken hints address, where a call sign does stand in for the title.
 */
function useInboxSubject(item: AttentionItem, form: "pair" | "spoken" = "pair"): AgentNameView {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  if (!("session" in item)) return { name: inboxSubject(item), colorId: null };
  return (form === "pair" ? agentNamePairView : agentNameView)(item.session, runs, spokenNames);
}

function inboxSubject(item: AttentionItem): string {
  switch (item.kind) {
    case "pipeline_commission":
      return item.commission.handoff?.planSlug ?? `Commission ${item.commission.id.slice(0, 8)}`;
    case "ensemble_decision":
    case "parked_finalization":
      return item.summary.title;
    case "worktree_cleanup":
      return "Worktree cleanup";
    case "system_alert":
      return item.notification.sourceLabel;
    case "pipeline_halt":
      return item.run.slug;
    case "agent_reports":
    case "voice_replies":
      return item.authorName;
    case "launch_failure": {
      const latest = latestLaunchFailure(item.group);
      return fullTaskTitle(latest.title, latest.intent);
    }
    case "authoring_card":
      return item.requester?.name || "A session that has ended";
    case "workflow_run":
    case "session_control_request":
    case "session_reviews":
    case "session_dialog":
    case "session_blocked":
    case "session_stuck":
    case "session_context":
      return item.session.name || "(unnamed)";
  }
}

/**
 * The row's Dismiss, last in its header on every kind.
 *
 * Named after the row it removes, because a row of questions also draws each question's own
 * Dismiss below it - which answers the agent - and two buttons both called just "Dismiss" in one
 * row would leave a screen reader, and a test, unable to tell the one that hides from the one
 * that answers. The visible word stays "Dismiss", so the accessible name still starts with it.
 */
function DismissButton({ item, onDismiss }: { item: AttentionItem; onDismiss: () => void }): React.JSX.Element | null {
  const paused = useContext(PausedResidentsContext);
  const subject = useInboxSubject(item);
  // A row that holds only a V2 run's card has nothing to dismiss: the run waits for the answer.
  if ((item.kind === "session_reviews" || item.kind === "authoring_card") && attentionDismissalKeys(item).length === 0) return null;
  // A row of message-mode questions never had its agent waiting inside a call: the
  // words follow whether that agent is still working or has stopped, as the cards below say.
  const tip =
    item.kind !== "session_reviews"
      ? "Remove this from the inbox without resolving it. It stays dismissed until it reports something new"
      : QUESTION_ACTION_COPY[
        allMessageMode(item.reviews) ? questionAgentStatus(asQuestionAgent(item.session, paused)) : "call"
      ].dismissRow;
  return (
    <Tooltip label={tip}>
      <button
        className="btn btn-ghost"
        aria-label={`Dismiss ${subject.name} from the inbox`}
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </Tooltip>
  );
}

function InboxItem({
  item,
  initialQuestionId,
  questionTitleRef,
  reports,
  replies,
  focusedInbox,
  deepLinkReplyId,
  onMarkRead,
  onMute,
  readRefused,
  dismissButton,
  onOpenEnsemble,
  onOpenSession,
  runSessionFor,
  sessionResume,
  onOpenWorktreeSettings,
  onOpenPipelineCommission,
  onShowLaunchFailure,
  onOpenRun,
  beginSubmission,
  onComplete,
  onDismiss,
  onDismissCases,
  onReplyBox,
  files,
  onOpenPath,
  onLeave,
  rules,
  systemAlerts,
  onDismissReport,
}: {
  item: AttentionItem;
  initialQuestionId?: string;
  questionTitleRef: Ref<HTMLHeadingElement>;
  reports: InboxReportControls;
  replies?: InboxReplyControls;
  focusedInbox?: boolean;
  deepLinkReplyId?: string | null;
  onMarkRead: (report: ReportItem) => void;
  onMute: (report: ReportItem) => void;
  readRefused: ReadonlyMap<string, string>;
  /** Drawn last in the row's header, whatever the kind but a report row's, which Mark read clears. */
  dismissButton: React.ReactNode;
  onOpenEnsemble: (runId: string) => void;
  onOpenSession: (sessionId: string) => void;
  runSessionFor?: (review: ReviewItem) => RunSession;
  sessionResume: RunSessionResume;
  onOpenWorktreeSettings?: () => void;
  onOpenPipelineCommission: (commissionId: string) => void;
  onShowLaunchFailure?: (taskId: string) => void;
  onOpenRun: (runId: string) => void;
  beginSubmission: BeginInboxSubmission;
  onComplete?: (sessionId: string) => void;
  /** Dismiss this row, for a card that draws its own Dismiss from the action registry. */
  onDismiss: () => void;
  onDismissCases: (ids?: string[]) => void;
  onReplyBox?: (sessionId: string, present: boolean) => void;
  files?: SessionFilesController;
  onOpenPath?: (sessionId: string, path: string, line?: number | null) => void;
  /** Close the inbox, for the one row whose deep link is an `href` rather than a handler. */
  onLeave: () => void;
  /** The `inbox-title-bar` flag's controls; absent while the flag is off. */
  rules?: InboxRulesControls;
  systemAlerts?: SystemAlertControls;
  /** A report's Dismiss under the preview; absent while the flag is off. */
  onDismissReport?: (report: ReportItem) => () => void;
}): React.JSX.Element {
  const subject = useItemSubject(item);
  const spokenView = useInboxSubject(item, "spoken");
  const kind = inboxItemLabel(item);
  switch (item.kind) {
    case "session_control_request":
      return (
        <section className="inbox-item inbox-control-request">
          <InboxHead subject={subject} lead={<AgentDot agent={item.session.agent} />} facts={[kind]} />
          <SessionControlRequestCard sessionId={item.session.id} request={item.request} />
        </section>
      );
    case "workflow_run":
      return <WorkflowRunCard key={item.attention.stopKey} item={item} subject={subject} onOpenRun={onOpenRun}
        onOpenSession={onOpenSession} onLeave={onLeave} onDismiss={onDismiss} rules={rules} beginSubmission={beginSubmission} />;
    case "session_stuck":
      // Draws its own Dismiss, like every other control on it, from the action registry.
      return (
        <StuckCard
          session={item.session}
          stall={item.stall}
          context={item.context}
          subject={spokenView}
          title={subject}
          onOpenSession={onOpenSession}
          onOpenRun={onOpenRun}
          onComplete={onComplete}
          onDismiss={onDismiss}
          onReplyBox={onReplyBox ? (present) => onReplyBox(item.session.id, present) : undefined}
          dismissForRule={rules !== undefined}
          onRemindLater={rules && ((delay) => rules.onRemindLater(item.id, item.stall.kind, delay))}
        />
      );
    case "pipeline_commission":
      return (
        <section className="inbox-item inbox-halt">
          <InboxHead
            subject={subject}
            facts={[kind, item.attention.title]}
            actions={
              <>
                <Tooltip label="Open this Pipeline commission">
                  <button className="btn btn-ghost" onClick={() => onOpenPipelineCommission(item.commission.id)}>
                    Open Pipeline
                  </button>
                </Tooltip>
                {dismissButton}
              </>
            }
          />
          <p className="inbox-line">{item.attention.detail}</p>
        </section>
      );
    case "ensemble_decision":
      return (
        <section className="inbox-item inbox-decision">
          <InboxHead
            subject={subject}
            facts={[kind, `${item.summary.strategyLabel} · ${ensembleStageWord(item.summary)}`, <EnsembleProgressDots key="progress" summary={item.summary} />]}
            actions={
              <>
                <Tooltip label="Open this run's decision dossier - what was at stake, every candidate side by side, and the decision (Cmd+Enter)">
                  <button className="btn btn-primary" data-dialog-default onClick={() => onOpenEnsemble(item.runId)}>
                    Open dossier
                  </button>
                </Tooltip>
                {dismissButton}
              </>
            }
          />
          <p className="inbox-line">
            Every candidate has settled. Nothing else in this run moves until you confirm a
            winner or record no consensus.
          </p>
        </section>
      );
    case "session_reviews": {
      // A run's card is drawn on its own, and its run may have gone on in another session.
      const card = item.reviews.every(isWorkflowRunCard) ? item.reviews[0] : undefined;
      const target: RunSession = (card && runSessionFor?.(card)) || { state: "live", sessionId: item.session.id };
      return (
        <section className="inbox-item inbox-reviews">
          {/* The pane draws one question of the row, and its toolbar says which of how many. */}
          <InboxHead
            subject={subject}
            lead={<AgentDot agent={item.session.agent} />}
            context={item.context}
            facts={[relativeTime(item.reviews[0]?.createdAt ?? null), kind]}
            actions={
              <>
                <RunSessionButton target={target} onOpenSession={onOpenSession} resume={sessionResume} />
                {dismissButton}
              </>
            }
          />
          <RunSessionRefusal target={target} resume={sessionResume} />
          <InboxReviewCards
            session={item.session}
            reviews={item.reviews}
            initialQuestionId={initialQuestionId}
            questionTitleRef={questionTitleRef}
            files={files}
            onOpenPath={onOpenPath}
          />
        </section>
      );
    }
    case "authoring_card": {
      // The requester is settling or gone: the card is answered here, and an approved change still
      // applies (`docs/workflows.md`). A run's card still offers its session, whatever became of it.
      const run: RunSession | null = isWorkflowRunCard(item.review) ? runSessionFor?.(item.review) ?? { state: "ended" } : null;
      return (
        <section className="inbox-item inbox-reviews">
          <InboxHead
            subject={subject}
            facts={[relativeTime(item.review.createdAt), kind]}
            actions={
              <>
                {run && <RunSessionButton target={run} onOpenSession={onOpenSession} resume={sessionResume} />}
                {dismissButton}
              </>
            }
          />
          <RunSessionRefusal target={run} resume={sessionResume} />
          <p className="inbox-line">
            {run === null
              ? "The session that asked for this has ended. Approving it still makes the change."
              : run.state === "ended"
                ? "The session this run is about has ended. Your answer still decides the run."
                : run.state === "hibernated"
                  ? "The session this run is about is hibernated. Your answer still decides the run."
                  : "Your answer still decides the run."}
          </p>
          <ReviewCard
            review={item.review}
            namesAsker={false}
            titleRef={item.review.id === initialQuestionId ? questionTitleRef : undefined}
            session={item.requester}
          />
        </section>
      );
    }
    case "session_dialog": {
      // A parked menu is answered in place with the prompt the review modal draws.
      const dialog = activePaneDialog(item.session);
      return (
        <section className="inbox-item inbox-dialog">
          <InboxHead
            subject={subject}
            lead={<AgentDot agent={item.session.agent} />}
            context={item.context}
            facts={[kind]}
            actions={
              <>
                <Tooltip label="Open this session for more context">
                  <button className="btn btn-ghost" onClick={() => onOpenSession(item.session.id)}>
                    Open session
                  </button>
                </Tooltip>
                {item.policy === "optional" && dismissButton}
              </>
            }
          />
          {dialog && (
            <PaneDialogPrompt key={dialog.requestId} inInbox sessionId={item.session.id} dialog={dialog} note={item.session.note} />
          )}
        </section>
      );
    }
    case "pipeline_halt":
      return (
        <section className="inbox-item inbox-halt">
          <InboxHead
            subject={subject}
            facts={[kind, `${PIPELINE_PROVIDER_INFO[item.run.provider].label} · ${PIPELINE_HALT_CLASS_INFO[item.haltClass].label}`]}
            actions={
              <>
            {/*
              An ANCHOR, not a button, and the only row here that is one. Every other deep
              link in this inbox leaves through a handler the app owns, because it moves
              within a page's own state; this one addresses a route by hash, which is exactly
              what `pipelineRunHash` exists to assemble - and an anchor is what lets an
              operator open a halted run in a second window without losing the inbox.

              It still closes the inbox, like every other deep link here: what it opens is
              somewhere else, and a modal left standing over it would hide the thing the
              click asked for.
            */}
            <Tooltip label="Open this pipeline's run - its steps, its gate verdicts, and what stopped it">
              <a className="btn btn-ghost" href={pipelineRunHash(item.run)} onClick={onLeave}>
                Open run
              </a>
            </Tooltip>
            {dismissButton}
              </>
            }
          />
          <p className="inbox-line">
            {item.reason}
            {/* The app's separator rather than a full stop: the engine's own sentence ends
                without punctuation, and the clause after it is a different voice. */}
            <span className="dim"> · {PIPELINE_HALT_CLASS_INFO[item.haltClass].blurb}</span>
          </p>
          <p className="inbox-line inbox-runbook">
            <span className="dim">Runbook: </span>
            {item.runbook}
          </p>
          {/*
            The verbs this halt's own class calls for, and nothing wider: an unpark on a row
            the engine will re-kick itself, a grant where a DECIDE gate refused, the reseal
            ceremony where a seal broke. The daemon verbs are deliberately absent - they act
            on the whole repository, and a repository-wide pause reached from a row about one
            feature is the mis-click this inbox should not offer.

            The row does NOT close when a verb lands. Draining is the point of this panel, and
            the halt clearing is what removes the row - through the projection's own event, so
            what disappears is a row the daemon agrees is finished rather than one this
            component hid on its own.
          */}
          <PipelineActions
            run={item.run}
            actions={PIPELINE_HALT_ACTIONS[item.haltClass]}
            consoles={PIPELINE_HALT_CONSOLES[item.haltClass]}
          />
        </section>
      );
    case "session_blocked":
      return (
        <section className="inbox-item inbox-blocked">
          <InboxHead
            subject={subject}
            lead={<AgentDot agent={item.session.agent} />}
            context={item.context}
            facts={[kind]}
            actions={
              <>
                <Tooltip label="Focus this session - it reported that it is waiting on you, so the answer goes to the agent directly">
                  <button className="btn btn-ghost" onClick={() => onOpenSession(item.session.id)}>
                    Open session
                  </button>
                </Tooltip>
                {dismissButton}
              </>
            }
          />
          <p className="inbox-line">
            {item.activity
              ? `Waiting on you: ${item.activity}`
              : "Reported that it is waiting on you."}
            <span className="dim"> · Answered in the session, not here.</span>
          </p>
        </section>
      );
    case "session_context":
      return (
        <section className="inbox-item inbox-overflow">
          <InboxHead
            subject={subject}
            lead={<AgentDot agent={item.session.agent} />}
            context={item.context}
            facts={[kind]}
            actions={
              <>
                <Tooltip label="Focus this session: its last turn was refused as too long for its model, and it needs a change before the next one fits">
                  <button className="btn btn-ghost" onClick={() => onOpenSession(item.session.id)}>
                    Open session
                  </button>
                </Tooltip>
                {dismissButton}
              </>
            }
          />
          <p className="inbox-line">{item.notice.message}</p>
        </section>
      );
    case "parked_finalization":
      return (
        <section className="inbox-item inbox-parked">
          <InboxHead
            subject={subject}
            facts={[kind, `${item.summary.strategyLabel} · promoting`]}
            actions={
              <>
                <Tooltip label="Open this run - a finalization resumes from the step that failed, never from the start">
                  <button className="btn btn-ghost" onClick={() => onOpenEnsemble(item.runId)}>
                    Open run
                  </button>
                </Tooltip>
                {dismissButton}
              </>
            }
          />
          <p className="inbox-line inbox-error">{item.error}</p>
        </section>
      );
    case "worktree_cleanup":
      return (
        <WorktreeCleanupInboxCard
          onDismissCases={onDismissCases}
          state={item.state}
          dismissButton={dismissButton}
          onOpenSession={onOpenSession}
          onOpenWorktreeSettings={onOpenWorktreeSettings}
        />
      );
    case "system_alert":
      // Acknowledge is its way out, so it draws no Dismiss.
      return <SystemAlertCard itemId={item.id} notification={item.notification} controls={systemAlerts} onOpenSession={onOpenSession} />;
    case "launch_failure":
      // Draws the launch failure's own actions, Dismiss included, so dismissing here dismisses
      // the failure itself and the board and `did not start` clear with it.
      return <LaunchFailureInboxCard group={item.group} subject={subject} onShow={onShowLaunchFailure} onLeave={onLeave} />;
    case "voice_replies":
      // No Dismiss: Mark read is a Reply's dismissal. Listed only while `replies` is wired.
      if (focusedInbox || item.conversationGrouped) {
        const groupKey = item.groupKey ?? (item.replies[0] ? voiceReplyGroupKey(item.replies[0]) : item.id);
        return (
          <section className="inbox-item inbox-reports inbox-replies" aria-label={`Replies from ${item.authorName}`}>
            {replies && item.replies.length > 0 && (
              <ReplyGroupCard
                key={groupKey}
                groupKey={groupKey}
                replies={item.replies}
                controls={replies}
                initialReplyId={deepLinkReplyId}
              />
            )}
          </section>
        );
      }
      return (
        <section className="inbox-item inbox-reports inbox-replies" aria-label={`Replies from ${item.authorName}`}>
          {replies && item.replies.map((reply) => <ReplyCard key={reply.id} reply={reply} controls={replies} />)}
        </section>
      );
    case "agent_reports":
      // No Dismiss: Mark read is a report's dismissal, and a report waits to be read rather
      // than to be answered.
      return (
        <section className="inbox-item inbox-reports" aria-label={`Reports from ${item.authorName}`}>
          {item.reports.map((report) => (
            <ReportCard
              key={report.id}
              report={report}
              open={reports.openReportId === report.id}
              target={reports.targetFor(report)}
              session={reports.sessionFor(report)}
              onOpenSession={onOpenSession}
              onToggle={() => reports.onToggle(report)}
              onMarkRead={() => onMarkRead(report)}
              onReply={(text) => reports.onReply(report, text)}
              onFollowUp={(text) => reports.onFollowUp(report, text)}
              muted={reports.mutedAuthors.has(report.author.key)}
              onMute={() => onMute(report)}
              onOpenDocument={() => reports.onOpenDocument(report)}
              onPublish={() => reports.onPublish(report)}
              publishState={reports.publishStateFor(report)}
              archivesRevision={reports.archivesRevision}
              onOpenArchive={() => reports.onOpenArchive(report)}
              error={readRefused.get(report.id) ?? null}
              onDismiss={onDismissReport?.(report)}
              mutesNotifyOnly={rules !== undefined}
              pairedReply={focusedInbox ? item.pairedReplies?.[report.id] ?? null : null}
              replyControls={replies}
              onMarkReadWithReply={reports.onMarkReadWithReply}
              deepLinkReplyId={deepLinkReplyId}
            />
          ))}
        </section>
      );
  }
}

