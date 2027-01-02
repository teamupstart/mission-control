import type { SessionAsks } from "@shared/inbox/index.ts";
import type { IdleRailSections } from "../../lib/idle-rail-sections.ts";
import type { Stall } from "@shared/stall.ts";
import type { ReportItem } from "@shared/reports.ts";
import type { ReportEntryControls } from "../../lib/sessionReports.ts";
import type {
  BacklogPlan,
  FileCommentReview,
  FileCommentThread,
  ReviewItem,
  RestoringSession,
  Session,
  Task,
} from "@shared/types.ts";
import type { ActionBarHandle } from "../ActionBar.tsx";
import type { SessionLaunchersHandle } from "../LaunchMenu.tsx";
import type { TranscriptFindHandle, TranscriptScrollDistance } from "../TranscriptPanel.tsx";
import type { FileSelectOptions, SessionFilesController } from "../../lib/sessionFiles.ts";
import type { WorkflowBindingSummary, WorkflowRunSummary, WorkflowSummary } from "@shared/workflow.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import {
  pipelineRunKeyOf,
  type PipelineCommission,
  type PipelineRun,
  type PipelineRunLink,
} from "@shared/pipeline.ts";
import type { BacklogTrustView, StackShipping } from "../../lib/backlog-copy.ts";
import type { ResidentReplacement, ResidentSessionMark } from "../../residents/marker.ts";
import type { ResidentLoopFeedbackBinding } from "../../residents/ResidentLoopControls.tsx";
import type { PluginPage } from "../../ui-plugins/pages.ts";
import type { PluginHost } from "../../ui-plugins/PluginFrame.tsx";
import type { WorkStreamSummary } from "@shared/work-stream.ts";
import type { WorkStreamFilter } from "../../lib/work-streams-catalogue.ts";

/** Active Work streams context handed to Fleet layouts when the `work-streams` flag is enabled. */
export interface ActiveWorkStreamContext {
  filter: WorkStreamFilter;
  stream: WorkStreamSummary | null;
  touchedRepos: readonly string[] | null;
  totalFleetSessions: number;
  visibleResidentCount: number;
  streamsById: ReadonlyMap<string, WorkStreamSummary>;
  openStreams: readonly WorkStreamSummary[];
  totals: { open: number; archived: number };
  hasMoreOpen: boolean;
  loadingMoreOpen: boolean;
  openLoadError?: string | null;
  onLoadMoreOpen: () => void;
  onClearFilter: () => void;
  onManage: () => void;
  onDispatchIntoStream: () => void;
  onOpenMovePicker: (req: {
    taskIds: string[];
    currentStreamId: string | null | "mixed";
    anchor: { x: number; y: number };
  }) => void;
}

/** The Board card's in-place workflow disclosure, registered for App's global shortcut. */
export interface WorkflowDisclosureHandle {
  toggle(): void;
}

/**
 * What every layout gets from App, which stays the single owner of session state.
 * A layout arranges; it never decides.
 *
 * One shared bundle rather than each view growing its own prop list: Console and Board
 * share the same detail component, and two hand-written copies of that wiring are two
 * places for a layout to quietly stop passing a session signal.
 */
export interface SessionViewProps {
  /** The visible, sorted sessions - already filtered; layouts render exactly these. */
  sessions: Session[];
  idleRailSections?: IdleRailSections;
  /** Driverless startup rows. Board-only, inert, and excluded from every session total. */
  restoringSessions?: RestoringSession[];
  managedHistory?: React.ReactNode;
  /**
   * Every known task, unfiltered. Lookups only: resolving a drop's title, and the
   * dependency/ordering reads (`nextUpTaskId`, `backlogIndex`) that are wrong unless
   * they can see the WHOLE backlog - narrow this and item #7 renders as "next up".
   * To draw the backlog, use `backlog`.
   */
  tasks: Task[];
  /**
   * The backlog to draw: ordered, and already narrowed by the nav-bar filter - the
   * same contract `sessions` has, for the same reason. Split from `tasks` because the
   * two answer different questions: this one is "what does the operator see", `tasks`
   * is "what exists". Filtering the one list that did both is what made the filter box
   * silently skip the Backlog column.
   */
  backlog: Task[];
  /**
   * Hibernated tasks (`@shared/hibernation.ts`), narrowed by the same filter as `backlog`. The
   * Backlog column draws them as their own section; they are not backlog work. Optional so a
   * layout rendered in isolation needs no hibernation to exist.
   */
  hibernated?: Task[];
  /** Reopen the dispatch modal over a backlog task, to correct it or send it now. */
  onEditTask: (taskId: string) => void;
  /**
   * Foreman's reading of the backlog (dependencies + order), or null when it has none.
   *
   * Lives on the shared bundle rather than being fetched by `BacklogColumn`, per the
   * rule at the top of this file: a layout arranges, it never decides - and a fourth
   * layout that also wanted to show the backlog would otherwise grow its own fetch and
   * its own poll.
   */
  backlogPlan: BacklogPlan | null;
  /** Loaded live Foreman posture used for task-local repository trust explanations. */
  backlogTrust?: BacklogTrustView | null;
  /** Route task-local trust explanations to the existing Trust matrix. */
  onManageForemanTrust?: () => void;
  /** The Shipping stacking default and depth cap, for blocked stack cards. Absent: unknown. */
  stackShipping?: StackShipping;
  /** Every workflow summary; the backlog bulk edit offers the published ones as After work. */
  workflowSummaries?: WorkflowSummary[];
  selectedId: string | null;
  /**
   * Which half of the Console holds the keyboard - the rail selector or the open
   * conversation reader. Console and the Board drill-in share it. Drives whether the
   * rail's selected row reads as active or handed-off, and which surface shows the focus
   * ring. App owns the transition (Tab / Shift+Tab / Escape); the view reports native
   * focus movement so the state stays aligned with the DOM.
   */
  consoleZone: "rail" | "detail";
  onConsoleZoneChange: (zone: "rail" | "detail") => void;
  onSelect: (id: string, tab?: "queue") => void;
  queueTabSession?: string | null;
  onQueueTabOpened?: () => void;
  /**
   * Move the selection cursor to a session WITHOUT opening its detail.
   *
   * What the arrow keys have always done, offered to a pointer. Only one surface needs it:
   * a Board tile's expanded workflow panel, whose first click says "this session" and whose
   * second says "that run" - and drilling in on the first would replace the tile (and the
   * ladder being read) with the rail row, leaving the second click nowhere to land.
   */
  onCursorTo: (id: string) => void;
  /** Close the current detail: reverses the board drill-in or empties the console. */
  onDeselect: () => void;
  /** Open detail id: the Console selection or the Board's drill-in. */
  detailId: string | null;
  /**
   * The session whose detail is open, from App's one `detailSession` lookup: the fleet list
   * first, then an open resident that the Drawer placement keeps out of `sessions`. Absent in a
   * static rendering, where the view falls back to finding `detailId` in `sessions`.
   */
  detailSession?: Session | null;
  /**
   * Residents drawn as visitor cards: they need you while the Residents drawer is closed. In
   * `sessions` like any fleet member, but a view draws them as `ResidentVisitorCard`, which
   * opens the resident's conversation through `onOpenResident`.
   */
  residentVisitors?: ReadonlySet<string>;
  /**
   * The asks each session holds (`inboxFigures`' per-session shares), under the `inbox-title-bar`
   * preview only: the Board's Needs you header draws one dot per ask its sessions hold. Absent,
   * the header is what it was.
   */
  askShares?: ReadonlyMap<string, SessionAsks> | null;
  onOpenResident?: (sessionId: string) => void;
  /**
   * Answer a session's asks: its review modal, or under the `inbox-title-bar` flag the Inbox
   * opened on that session, on the question `reviewId` names when an Answer passes one.
   */
  onOpenReviews: (id: string, reviewId?: string) => void;
  /** One-shot request to reveal a session's integrated Diff tab, optionally at one fix. */
  diffTabRequest: { sessionId: string; commit: string | null; nonce: number } | null;
  onOpenFiles: (id: string) => void;
  /** Open a Markdown href only when it resolves inside this session's checkout. */
  onOpenFile: (id: string, href: string, probe?: boolean) => boolean | Promise<boolean>;
  /**
   * Show one EXACT checkout-relative path in the Files workspace. For callers holding a
   * path rather than prose - `onOpenFile` would read a trailing `:12` as a line number.
   * `options.readOnly` shows the file without letting the window edit it, until the same path is
   * opened another way, except that a file already holding unsaved edits opens as it is, so no
   * edit is hidden. Only the task context review asks for it.
   */
  onOpenFilePath: (id: string, path: string, line?: number | null, options?: FileSelectOptions) => void;
  /** Open an exact path in Preview with Files comment mode armed. */
  onCommentInFiles?: (id: string, path: string) => void;
  /** One-shot request from a shortcut/picker to reveal a session's integrated Files tab. */
  fileTabRequest: { sessionId: string; nonce: number } | null;
  /**
   * One-shot request from the conversation shortcut to reveal a session's Conversation
   * tab. Carries a nonce like the other two: the detail already OPENS on this tab, so
   * without one a second press after walking to Files would be a no-op.
   */
  conversationTabRequest: { sessionId: string; nonce: number } | null;
  /**
   * One-shot request from the session-workflows shortcut to reveal a session's Workflows
   * tab and its workflow ladder. Nonce for the same reason the others
   * carry one: the request is consumed by a mounted detail, not stored as a tab preference.
   */
  scoutsTabRequest?: { sessionId: string; nonce: number } | null;
  /** One-shot request from the session-intent shortcut to reveal a session's Intent tab. */
  intentTabRequest?: { sessionId: string; nonce: number } | null;
  archivesRevision?: number;
  onOpenScout?: (archiveKey: string, sessionId: string, producerId: string) => void;
  workflowsTabRequest: { sessionId: string; nonce: number } | null;
  files: SessionFilesController;
  /**
   * Every live line-comment thread, for every session - the Files tab narrows to its own.
   * Whole rather than per-session so the integrated tab and the extracted Files window
   * cannot hold two different narrowings of the same frames.
   *
   * Optional for the same reason `isOverlayOpen` is: a layout test that never opens a Files
   * tab has no threads to hand it, and a surface with none behaves exactly as one with an
   * empty list.
   */
  fileCommentThreads?: FileCommentThread[];
  /** Each session's walkthrough run state. At most one row per session; empty until one starts. */
  fileCommentReviews?: FileCommentReview[];
  /** Whether the two lists above are the daemon's answer yet: the event stream's first snapshot. */
  fileCommentsLoaded?: boolean;
  /** Which source line the reader deep-linked to, and how many times they asked. */
  fileLineRequest?: { sessionId: string; path: string; line: number; nonce: number } | null;
  /** Which rendered file should enter comment mode, and how many times it was requested. */
  fileCommentRequest?: { sessionId: string; path: string; nonce: number } | null;
  onReset: (id: string) => void;
  /** Open the complete-and-close confirm for this session (app-level modal). */
  onComplete: (id: string) => void;
  /** Open the kill confirm for this session (app-level modal). */
  onKill: (id: string) => void;
  /** Open the Return to backlog confirm for this session's task (app-level modal). */
  onRequeue: (id: string) => void;
  /**
   * A kill landed on this session. The detail it was ordered from is now a dead
   * transcript, so App closes it: the board reverses its drill-in, the console empties
   * its pane. Not driven by the session disappearing - it
   * lingers ~8s as `exited` first, which is the whole delay this removes.
   *
   * Fired by the confirm dialogs, all of which end the session - Complete closes it
   * once the outcome is recorded, and Return to backlog once the task is re-filed,
   * exactly as Kill does.
   */
  onKilled: (id: string) => void;
  /** Per-session counter bumped on each reset, so a card can remount its (uncontrolled)
   *  reply box and clear the text a reset discarded. Absent id means never reset (0). */
  resetNonces: Record<string, number>;
  registerEl: (id: string, el: HTMLElement | null) => void;
  /** Register a Board tile's workflow disclosure for the rebindable expand action. */
  registerWorkflowDisclosure?: (id: string, handle: WorkflowDisclosureHandle | null) => void;
  registerActions: (id: string, handle: ActionBarHandle | null) => void;
  /** Register the conversation toolbar's terminal and agent launch controls. */
  registerLaunchers: (id: string, handle: SessionLaunchersHandle | null) => void;
  /** Register the mounted transcript's find surface, so the fleet-wide chord can open
   *  it on whichever conversation is selected. */
  registerFind: (id: string, handle: TranscriptFindHandle | null) => void;
  /** Register the open detail pane's owner for vertical reader and file-navigation keys. */
  registerDetailScroll: (
    id: string,
    scroll: ((
      direction: -1 | 1,
      fromReader: boolean,
      distance: TranscriptScrollDistance,
    ) => boolean) | null,
  ) => void;
  /** Read App's live overlay registry before a tab-local shortcut acts. */
  isOverlayOpen?: () => boolean;
  /** Register the open detail's tab stepper, so Tab/Shift+Tab can cycle its tabs. Returns
   *  "edge" when there is no next/previous tab (App clamps forward, exits to the rail back). */
  registerReaderTab: (id: string, nav: ((dir: -1 | 1) => "moved" | "edge") | null) => void;
  renamingId: string | null;
  onRenameStart: (id: string) => void;
  onRenameClose: () => void;
  foremanMode: string;
  foremanEnabled: boolean;
  foremanAllowlist?: string[];
  inputReviewBySession: ReadonlyMap<string, string>;
  pendingReviewIds: ReadonlySet<string>;
  /**
   * Every review App holds, at every status - NOT the pending ones.
   *
   * Deliberately wider than the two narrowed views above it, because the conversation reads
   * the opposite end of a review's life: what was ANSWERED, so it can show the answer where
   * it was given. Narrowing here would leave `useTimelineReviews` unable to see a resolution
   * arrive, which is the whole point of taking the live list rather than refetching.
   */
  reviews: ReviewItem[];
  /**
   * The agent reports this window has been told about, the
   * live half of a conversation's report entries (`useSessionReports`).
   */
  reports?: ReportItem[];
  /** Opening a report entry and marking it read: App's, shared with the inbox. */
  reportControls?: ReportEntryControls;
  /**
   * App-owned join from compact run SSE summaries to each live session: EVERY run the session
   * carries, one per repository a multi-repo task changed.
   *
   * One entry for the fleet's single-repo sessions, so every rule built on it answers exactly
   * what it answered when there was one run: the held mark, the drop target, the bind
   * affordance and the chips.
   *
   * The three surfaces that genuinely speak about a single review - the board tile's ladder,
   * the console's Workflows tab, the retro offer - derive it with `newestSessionRun` rather
   * than reading a second map, so a session's list and its one run cannot disagree.
   */
  workflowRunsBySession?: ReadonlyMap<string, readonly WorkflowRunSummary[]>;
  /** App-owned join from compact binding SSE summaries to each live session. */
  workflowBindingBySession?: ReadonlyMap<string, WorkflowBindingSummary>;
  onOpenWorkflowRun?: (runId: string) => void;
  onBindWorkflow?: (sessionId: string) => void;
  /**
   * Open Recurring Missions at a schedule (optionally at one occurrence in its
   * history), from a generated task's provenance mark. A deep link, not a session
   * action: it changes no session state, focus, expansion, drag, or keyboard behavior.
   */
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  /**
   * Live catalog names by schedule id, so a scheduled task's mark can read "Scheduled by
   * <name>" without every renderer re-deriving it. A `ReadonlyMap` like
   * `workflowRunBySession`; absent entries (an archived or purged schedule) fall back to a
   * generic label, and the deep link still works because history carries the schedule.
   */
  scheduleNameById?: ReadonlyMap<string, string>;
  /**
   * Open the Ensemble run a session's member belongs to. No App-owned lookup map is needed:
   * the member projection already nests on `session.task.ensemble` (a `TaskEnsembleLink`), so
   * the renderers read it straight off the session and route through this handler by run id.
   */
  onOpenEnsemble?: (runId: string) => void;
  /**
   * The live ensemble runs by id, for the facts that are about the GROUP rather than about one
   * member: a cluster header's stage word and progress dots, and the chip's `n/m in` suffix.
   *
   * A map on the shared bundle rather than a per-session join, unlike `workflowRunBySession`,
   * because a run is not a property of one session - a cluster header is drawn once for several
   * of them. Absent entries are first-class: a member's link can arrive a tick before its run's
   * SSE summary does, and every consumer falls back to what the link alone can say.
   */
  ensembleSummaryByRun?: ReadonlyMap<string, EnsembleSummary>;
  /**
   * Open the pipeline run a correlated session is doing the work of.
   *
   * Takes the LINK rather than a run key, because the address is assembled in one place
   * (`pipelineRunRoute`) and a renderer that passed a key would have to know that the
   * repository half of it is a composite. Every renderer already holds the link: it is on
   * the session.
   */
  onOpenPipelineRun?: (link: PipelineRunLink) => void;
  /** Open the durable planning commission before or after implementation exists. */
  onOpenPipelineCommission?: (commissionId: string) => void;
  /**
   * The live pipeline runs by `pipelineRunKey`, for the facts about the RUN rather than the
   * session: the cluster header's group word and current step.
   *
   * `ensembleSummaryByRun`'s twin, and absent entries are first-class for the same reason -
   * a session's link rides its own frame and the run's projection is a separate collection
   * that can land a tick later. Every consumer falls back to what the link alone can say,
   * which is the slug.
   */
  pipelineRunByKey?: ReadonlyMap<string, PipelineRun>;
  /** Durable authoring-to-shipment lifecycles keyed by commission id. */
  pipelineCommissionById?: ReadonlyMap<string, PipelineCommission>;
  /**
   * Which ⌘-number jump slot each visible session holds, as `sessionId -> chord`.
   *
   * App owns it because App owns the keystroke: the assignment is derived from the same
   * ordered column arrays the arrow keys walk, so the key printed on a Board card or a
   * Console rail row and the key that opens it are one derivation rather than two that agree
   * until a session changes tone. See `lib/card-shortcuts.ts`.
   *
   * Read by BOTH fleet layouts, from the one map: the rail is the board's columns read end to
   * end, so the same twelve sessions keep the same twelve keys across a layout switch.
   *
   * EMPTY - never absent-meaning-everything - whenever the operator has the display item
   * switched off. A layout arranges; it does not decide which sessions get keys.
   */
  cardShortcutBySession?: ReadonlyMap<string, string>;
  /**
   * The call sign each session's card and rail row draws BESIDE its title while Always-on
   * listens or the Push-to-talk shortcut is held (`voiceCardsShowCallSigns`), in the operator's
   * `callSignCardStyle`. App-owned and EMPTY otherwise, so a layout never decides when a spoken
   * name applies. A card's title is always the session's own.
   */
  cardCallSignElementBySession?: ReadonlyMap<string, string>;
  /**
   * App-owned join from each resident's session to its live run (`residentMarksBySession`):
   * the marker, label and pin from the run's pinned revision. Absent entries are ordinary -
   * every session that is not a resident. Read by the card, the rail row, the Console band
   * and, through `pinnedResidentSessions`, by `orderSessions` in all three orderings.
   */
  residentBySession?: ReadonlyMap<string, ResidentSessionMark>;
  /** Feedback for a Board resident's controls, shared with the fleet filter. */
  residentLoopFeedbackFor?: (runId: string) => ResidentLoopFeedbackBinding;
  /**
   * The sessions under Idle's Awaiting rule, computed once by App on one clock
   * (`awaitingSessionIds`) so the views draw the same order the arrow keys walk. A wait's
   * membership changes at its deadline, and two views reading their own clocks could disagree
   * for a tick. Absent means none.
   */
  awaitingIds?: ReadonlySet<string>;
  /**
   * Idle stalls by session (`stalledSessions`), computed once by App so the views draw the
   * Stalled section in the order the arrow keys walk. Absent or empty means nothing is stalled.
   */
  stalledById?: ReadonlyMap<string, Stall>;
  /** Session to visible parked-run card, independent of any genuine idle stall. */
  workflowInboxLinks?: ReadonlyMap<string, string>;
  onOpenInboxItem?: (key: string) => void;
  /** Dismiss one Stalled card's stall: the card returns to free or held until its facts change. */
  onDismissStall?: (sessionId: string, stall: Stall) => void;
  /**
   * App-owned join from each session Restart on new profile replaced to its replacement
   * (`residentReplacementsBySession`). The replaced run has ended, so these sessions have no
   * `residentBySession` entry; the Console offers Complete and the new session from this.
   */
  residentReplacementBySession?: ReadonlyMap<string, ResidentReplacement>;
  /**
   * Bring a session forward from wherever the operator is - App's `focusSession`, which clears
   * the fleet filter before selecting. Unlike `onSelect`, it can reach a session the current
   * filter hides, which a replacement often is: its name or status can differ from the session
   * it replaced, and selecting a hidden id would close the detail instead of opening it.
   */
  onFocusSession?: (id: string) => void;
  /** Open a resident's profile on `#/residents`, from its Console band. */
  onOpenResidentProfile?: (profileId: string) => void;
  /** Active Work streams context when the `work-streams` preview flag is on; omitted when off. */
  workStreams?: ActiveWorkStreamContext;
  /** The plugin conversation window to open sessions in, or null for the built-in one. */
  pluginWindow?: { page: PluginPage; host: PluginHost; covered: boolean; onStopped: () => void } | null;
}

/** The run summary behind this session's member link, when both are on hand. */
export function ensembleSummaryFor(
  p: Pick<SessionViewProps, "ensembleSummaryByRun">,
  s: Session,
): EnsembleSummary | null {
  const runId = s.task?.ensemble?.runId;
  return (runId ? p.ensembleSummaryByRun?.get(runId) : null) ?? null;
}

/** Resolve the durable commission through either task projection or exact provider run. */
export function pipelineCommissionForSession(
  p: Pick<SessionViewProps, "pipelineCommissionById">,
  s: Session,
): PipelineCommission | null {
  const commissions = p.pipelineCommissionById;
  if (!commissions) return null;
  const byId = s.task?.pipelineCommissionId
    ? commissions.get(s.task.pipelineCommissionId)
    : null;
  if (byId) return byId;
  for (const commission of commissions.values()) {
    if (s.task?.id === commission.taskId) return commission;
    if (
      s.pipeline &&
      commission.linkedRun &&
      pipelineRunKeyOf(s.pipeline) === pipelineRunKeyOf(commission.linkedRun)
    ) {
      return commission;
    }
  }
  return null;
}
