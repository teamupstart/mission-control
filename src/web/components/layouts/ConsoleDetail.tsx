import { ChevronLeft, FolderTree, MoreHorizontal, Plus } from "lucide-react";
import { InboxReplyBoxesContext } from "../../lib/inbox-reply-boxes.ts";
import { Icon } from "../Icon.tsx";
import { SessionControlToggle } from "../SessionControlToggle.tsx";
import { SessionToolbarMenu } from "../SessionToolbarMenu.tsx";
import { SpeakerToggle } from "../SpeakerToggle.tsx";
import { BadgePauseHalf, PausedBand, PauseToolbarButton } from "../PauseControls.tsx";
import { usePauseConsoleControls } from "../../lib/pause-controls.ts";
import { featureVisit } from "../../lib/experience.ts";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ForemanEpisode, Session, SessionGoal } from "@shared/types.ts";
import { foremanAllowlisted } from "@shared/foreman.ts";
import { activePaneDialog, sessionWorkspaceRoot } from "@shared/session.ts";
import { canMessage, composerUnavailableSentence } from "@shared/pane.ts";
import { pipelineRunKey, pipelineRunKeyOf } from "@shared/pipeline.ts";
import { taskHasRepository, taskPillParts } from "@shared/task.ts";
import { shortenCwd, uptime, relativeTime } from "../../lib/format.ts";
import {
  newestSessionRun,
  sessionCanBindWorkflow,
  workflowBindChipTitle,
  workflowCompletionStall,
} from "../../lib/held.ts";
import { useUnstartedWorkflow } from "../../lib/workflow-unstarted.ts";
import { ActionBar } from "../ActionBar.tsx";
import { Keycap } from "../Keycap.tsx";
import { ModePicker } from "../ModePicker.tsx";
import {
  RemoteControlBand,
  RemoteControlConfirm,
  RemoteControlMovedNotice,
  RemoteControlSwitch,
  RemoteControlTerminalButton,
  RemoteControlToast,
  useRemoteControl,
} from "../RemoteControl.tsx";
import { StandingInstructionsChip } from "../StandingInstructionsChip.tsx";
import { sessionShaping, ShapingHeadMark, shapingRevealKey } from "../ShapingChip.tsx";
import { pendingRevealAction } from "../ShapingTurnCard.tsx";
import { SessionScoutsPane } from "../scouts/SessionScoutsPane.tsx";
import { IntentView } from "../IntentView.tsx";
import { isIntentProposalReview } from "@shared/intent.ts";
import { useFeatureFlag } from "../../useFeatureFlag.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { SessionWorkflowsPane } from "../SessionWorkflowsPane.tsx";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { PaneDialogPrompt } from "../PaneDialogPrompt.tsx";
import { ForemanStrip } from "../ForemanStrip.tsx";
import { SessionBlockerBand } from "../SessionBlockerBand.tsx";
import { SessionAwaitingBand } from "../SessionAwaiting.tsx";
import { StalledBand, WorkflowInboxLink } from "../StalledTileFacts.tsx";
import type { Stall } from "@shared/stall.ts";
import { ForemanDrawer, openEpisodeCount } from "../ForemanDrawer.tsx";
import { WorkQueue } from "../WorkQueue.tsx";
import {
  ConversationViewToggle,
  TranscriptPanel,
  type TranscriptHandle,
  type TranscriptScrollDistance,
} from "../TranscriptPanel.tsx";
import { SessionLaunchers } from "../LaunchMenu.tsx";
import { useSessionConversationView } from "../../lib/conversation-view.ts";
import { useDisplayChoice, useDisplayItems } from "../../lib/board-card.ts";
import { ResidentBand, ResidentReplacedBand } from "../../residents/ResidentBand.tsx";
import { pipelineSessionDisplay } from "../../lib/attention.ts";
import { useSessionRuntimeDisplay } from "../../lib/interrupting.ts";
import { fitDetailHead, observeDetailHead } from "../../detailHeadLadder.ts";
import { fitDetailTabs, observeDetailTabs } from "../../detailTabsLadder.ts";
import { useTourTargetRef } from "../../tour/target-context.tsx";
import {
  AgentDot,
  CostChip,
  GoalLine,
  InspectorChip,
  PrChip,
  RuntimeMetaRow,
  ScheduleOriginChip,
  SessionTitle,
  StateBadge,
  TaskClaimWarnings,
  TaskRepoPrs,
  PrBranchUpdateDetails,
  WorkflowChips,
  EnsembleChip,
  PipelineChip,
  TaskPipelineRunChip,
  PipelineCommissionChip,
  SessionWhere,
} from "../session-bits.tsx";
import { canRenameSession } from "../../lib/format.ts";
import { api } from "../../lib/api.ts";
import { useComposerFocusRequest, type ComposerFocusReport } from "../../lib/composer-focus.ts";
import { useTimelineReviews } from "../../lib/timelineReviews.ts";
import { useSessionReports } from "../../lib/sessionReports.ts";
import { foremanNoteCompanionsOpenAsk, visibleForemanEpisodes } from "../../lib/foreman-review.ts";
import {
  ensembleSummaryFor,
  pipelineCommissionForSession,
  type SessionViewProps,
} from "./types.ts";
import { FileWorkspace, type FileWorkspaceHandle } from "../FileWorkspace.tsx";
import { InlineDiffViewer } from "../DiffViewer.tsx";
import { kindAccentStyle, TaskKindMark } from "../TaskKindMark.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { detailTabs, type DetailTabId } from "../../lib/detailTabs.ts";
import { unreadAgentReplies } from "../../lib/fileComments.ts";
import { pipelineCommissionLine } from "../../pipelines/pipeline-run-model.ts";
import { PipelinePhaseMeter } from "../../pipelines/PipelinePhaseMeter.tsx";

type Tab = DetailTabId;

type DiffSelection = {
  sessionId: string;
  commit: string | null;
  requestNonce: number | undefined;
};

/**
 * This session's Foreman episodes, refetched whenever its note moves.
 *
 * Fetched rather than denormalized onto the session, unlike the note itself. An
 * episode carries a whole pane capture, and the session object rides the SSE snapshot
 * that every session surface in the fleet re-renders from - so denormalizing these would put a
 * terminal screenshot per session into every frame, to be read by the one panel that
 * is open.
 *
 * `noteStamp` is the trigger and not a timer: the worker writes the note and the
 * episode in the same breath, so the note's `updatedAt` moving IS the signal that
 * there is a new episode to read, and it arrives over the stream we are already
 * listening to. A poll would be strictly worse - later, and busy while nothing
 * happens.
 */
function useEpisodes(sessionId: string, noteStamp: number): ForemanEpisode[] {
  const [episodes, setEpisodes] = useState<ForemanEpisode[]>([]);
  useEffect(() => {
    let live = true;
    void api.episodes(sessionId).then((rows) => {
      // Guarded against the session switching mid-flight: without this, a slow
      // response for the session you just left would land in the panel for the one
      // you just opened, and its history would read as this session's.
      if (live && rows) setEpisodes(rows);
    });
    return () => {
      live = false;
    };
  }, [sessionId, noteStamp]);
  return episodes;
}

/**
 * Why an invite write did not stick, in one sentence that leads with what is STILL true.
 *
 * Worded around the state rather than around the failure because the state is the part
 * that can hurt. "Couldn't withdraw Foreman" invites the reading that nothing happened and
 * the operator can move on; what they actually need to know is that Foreman is still in
 * this session and may be typing into it right now. The daemon's own words follow, flatted
 * and clamped for the same reason `useForeman`'s `whyItFailed` does it: a refusal can
 * arrive as a multi-line JSON dump, and this line has a single row to live in.
 */
export function inviteFailure(action: "invite" | "withdraw", error: string | undefined): string {
  const flat = (error ?? "").replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
  const why = flat ? `: ${flat.length > 80 ? `${flat.slice(0, 79)}…` : flat}` : "";
  return action === "invite"
    ? `Foreman was not invited${why}. It is still not in this session.`
    : `Foreman was not withdrawn${why}. It may still be triaging, wrapping up and following pull requests here.`;
}

/**
 * SSE-visible goal fields that move when a prompt is captured and again when its
 * reconciliation becomes the effective completion contract.
 */
export function intentRefreshStamp(goal: Session["goal"]): string {
  return [
    goal?.promptRevision ?? 0,
    goal?.resolvedPromptRevision ?? 0,
    goal?.objectiveVersion ?? 0,
  ].join(":");
}

/**
 * Load the full completion contract only for the drawer that can render it. The setter lets
 * a write that answers with the full record (accepting the objective) show it at once: an
 * `unclear` verdict accepted with nothing pending moves no revision the stamp reads.
 */
function useIntent(
  sessionId: string,
  refreshStamp: string,
  open: boolean,
): [SessionGoal | null, (goal: SessionGoal) => void] {
  const [intent, setIntent] = useState<SessionGoal | null>(null);
  // Bumped by every fetch and by every record a write hands back. A read applies only while it
  // is still the newest, so a GET that started before an accept cannot land after it and put
  // the paused reading back.
  const generation = useRef(0);
  useEffect(() => {
    if (!open) return;
    const mine = ++generation.current;
    // Torn down means stale too: a reply for a closed drawer or a previous session never lands.
    let live = true;
    const current = () => live && generation.current === mine;
    setIntent(null);
    void api
      .goal(sessionId)
      .then((goal) => {
        if (current()) setIntent(goal);
      })
      .catch(() => {
        if (current()) setIntent(null);
      });
    return () => {
      live = false;
    };
  }, [sessionId, refreshStamp, open]);
  const applyWritten = useCallback((goal: SessionGoal) => {
    generation.current++;
    setIntent(goal);
  }, []);
  return [intent, applyWritten];
}

/**
 * The shared Console and Board detail pane: a tabbed reading of one session.
 *
 * The chrome is fixed and always on screen (who this is, where it lives, its controls);
 * only the body switches between Conversation, Intent, Work queue, Workflows, Scouts, Diff and Files. That
 * is the whole point of a split-pane console: each section gets a tab instead of stacking
 * and competing for height.
 *
 * The Conversation tab is the transcript and nothing else. The workflow ladder lives in
 * Workflows, which answers "how is this run going", while Conversation answers "what was said".
 *
 * Built from the transcript, work queue, action bar, and shared session bits. Keyed by session id in the
 * parent, so switching sessions remounts it - the tab resets to the conversation and the
 * transcript starts clean, rather than showing the last session's Workflows tab.
 */
export function ConsoleDetail({
  view,
  session,
  onBack,
  stall = null,
  onOpenWorkflowInbox,
}: {
  view: SessionViewProps;
  session: Session;
  /**
   * The idle stall this session sits under Idle's Stalled rule for, or null. The
   * view passes it only for a session its ordering drew in that section, as it does for the card,
   * so the detail offers the same facts and fixes the Board card does.
   */
  stall?: Stall | null;
  onOpenWorkflowInbox?: () => void;
  /**
   * The Board's way back, drawn at the head's leading edge. Given only when the rail head's back
   * button is not on screen to do the job: the Board opened this session with no rail beside it
   * (its column had no card to list), or the rail beside it is folded to its strip.
   */
  onBack?: () => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<Tab>("conversation");
  const actionFeedbackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The Intent tab counts as a Foreman visit: the intent is the contract Foreman judges.
    return featureVisit("reader", `${session.id}:${tab}`, tab === "queue" ? "queues" : tab === "workflows" ? "workflow" : tab === "scouts" ? "archives" : tab === "intent" ? "foreman" : tab);
  }, [session.id, tab]);
  useEffect(() => {
    if (view.scoutsTabRequest?.sessionId === session.id) setTab("scouts");
  }, [view.scoutsTabRequest, session.id]);
  const editableIntent = useFeatureFlag(EDITABLE_INTENT_FLAG_ID);
  // The same one-shot request for the Intent tab. The chord is gated in App as well, but a
  // request already in flight when the flag goes off must not open a tab that is not drawn.
  useEffect(() => {
    if (editableIntent && view.intentTabRequest?.sessionId === session.id) setTab("intent");
  }, [editableIntent, view.intentTabRequest, session.id]);
  // Turning the preview off while its tab is open falls back to the conversation.
  useEffect(() => {
    if (!editableIntent) setTab((current) => (current === "intent" ? "conversation" : current));
  }, [editableIntent]);
  const workspaceRoot = sessionWorkspaceRoot(session);
  const workspaceBranch = session.workspace?.branch ?? session.gitBranch;
  const workflowRuns = view.workflowRunsBySession?.get(session.id) ?? null;
  // The Workflows tab and the retro offer speak about ONE review; the chips and the bind
  // gate above read every one. Derived from the same list so the two cannot disagree.
  const workflowRun = newestSessionRun(workflowRuns);
  const workflowBinding = view.workflowBindingBySession?.get(session.id) ?? null;
  // A Foreman-complete binding whose cycle finished under an unresolved goal: the chip says so
  // and its click opens the dialog that offers the ways forward.
  // With the `foreman-workflow-auto-submit` preview, the daemon's unstarted-workflow facts name
  // every cause the inbox row names, from the same stall.
  const unstartedWorkflow = useUnstartedWorkflow(session.id);
  const workflowStall = workflowCompletionStall(session, workflowBinding, workflowRuns, unstartedWorkflow);
  /** The guided workflows tour's handle on the binding chip. Inert unless a tour runs. */
  const tourBindChipRef = useTourTargetRef<HTMLButtonElement>("workflows:binding-chip");
  const ensembleLink = session.task?.ensemble ?? null;
  const resident = view.residentBySession?.get(session.id) ?? null;
  const replacedBy = resident ? null : view.residentReplacementBySession?.get(session.id) ?? null;
  const pipelineCommission = pipelineCommissionForSession(view, session);
  const pipelineCommissionRun = pipelineCommission?.linkedRun
    ? (view.pipelineRunByKey?.get(pipelineRunKeyOf(pipelineCommission.linkedRun)) ?? null)
    : null;
  const [diffSelection, setDiffSelection] = useState<DiffSelection>({
    sessionId: session.id,
    commit: null,
    requestNonce: undefined,
  });
  const [hasReply, setHasReply] = useState(false);
  // A Stuck row's message box in the attention inbox is this session's reply box too.
  const inboxReplyBox = useContext(InboxReplyBoxesContext).has(session.id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const transcriptRef = useRef<TranscriptHandle>(null);
  const filesRef = useRef<FileWorkspaceHandle>(null);
  const { onOpenFiles, registerDetailScroll, onQueueTabOpened, registerReaderTab } = view;
  const extractFiles = useCallback(
    () => onOpenFiles(session.id),
    [session.id, onOpenFiles],
  );
  const paneRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  /**
   * The conversation's rendering, read HERE because this detail hosts the toggle that
   * changes it. `useSessionConversationView` notifies only its own caller, and this caller
   * is `TranscriptPanel`'s parent, so a press re-renders this component and the panel with
   * it - the panel then re-reads the same module-level map and redraws in the new rendering.
   * The panel is not memoized, which is what makes that cascade a fact rather than a hope,
   * and `e2e/specs/console-tabs-toolbar.spec.ts` presses the button and asserts the log
   * actually changed rather than trusting the reasoning.
   */
  const conversationView = useSessionConversationView(session.id);
  const episodes = useEpisodes(session.id, session.note?.updatedAt ?? 0);
  const [intent, setIntent] = useIntent(session.id, intentRefreshStamp(session.goal), drawerOpen);
  const timelineReviews = useTimelineReviews(session.id, view.reviews);
  // Agent reports this session posted, every version, where each was posted.
  const reportsOn = view.reportControls !== undefined;
  const sessionReports = useSessionReports(session.id, view.reports ?? [], reportsOn);
  const noteCompanionsOpenAsk = foremanNoteCompanionsOpenAsk({
    dialog: activePaneDialog(session),
    note: session.note,
    pendingReviewIds: view.pendingReviewIds,
  });
  const visibleEpisodes = visibleForemanEpisodes(episodes, {
    companionsOpenAsk: noteCompanionsOpenAsk,
    handledMarker: session.note?.handledMarker,
  });
  // Set when the send shortcut arrives on another tab: the reply box exists, it's just
  // not mounted yet, so the focus has to wait for the conversation to come back.
  // A focus waiting for the Conversation tab to mount, with the voice focus's report if it has one.
  const focusPending = useRef<false | { report?: ComposerFocusReport }>(false);

  // App owns shortcut routing across layouts. A request aimed at this mounted detail
  // reveals the same Files tab its tab button does; the nonce makes repeated presses
  // observable even when the session id has not changed.
  useEffect(() => {
    if (view.fileTabRequest?.sessionId === session.id) setTab("files");
  }, [view.fileTabRequest, session.id]);

  // Same shape for the conversation. It is the tab this detail OPENS on, so most of the
  // time the chord has nothing to switch - the nonce is what makes the press land
  // anyway, after you have walked off to Files and want the transcript back.
  useEffect(() => {
    if (view.conversationTabRequest?.sessionId === session.id) setTab("conversation");
  }, [view.conversationTabRequest, session.id]);

  // And for Workflows, reached by the same shape of one-shot request.
  useEffect(() => {
    if (view.workflowsTabRequest?.sessionId === session.id) setTab("workflows");
  }, [view.workflowsTabRequest, session.id]);

  useEffect(() => {
    const scroll = (
      direction: -1 | 1,
      fromReader: boolean,
      distance: TranscriptScrollDistance,
    ): boolean => {
      // Page keys belong only to Conversation here. Unlike arrows, they claim the open
      // transcript from either focus zone, so reading does not require a preliminary Tab.
      if (distance === "page") {
        if (tab !== "conversation") return false;
        transcriptRef.current?.scrollByKeyboard(direction, distance);
        return true;
      }
      if (tab === "files") {
        const handled = filesRef.current?.handleArrow(direction, fromReader) ?? false;
        if (handled) return true;
      }
      if (!fromReader) return false;
      if (tab === "conversation") {
        transcriptRef.current?.scrollByKeyboard(direction, distance);
      } else {
        const el = paneRef.current;
        if (el) el.scrollBy({ top: direction * Math.max(80, el.clientHeight * 0.18) });
      }
      return true;
    };
    registerDetailScroll(session.id, scroll);
    return () => registerDetailScroll(session.id, null);
  }, [session.id, tab, registerDetailScroll]);

  // Console and Board have a session-owned Diff tab. An action-bar
  // shortcut or a commit-specific request therefore lands here instead of opening a modal.
  useEffect(() => {
    const request = view.diffTabRequest;
    if (request?.sessionId !== session.id) return;
    setDiffSelection({
      sessionId: session.id,
      commit: request.commit,
      requestNonce: request.nonce,
    });
    setTab("diff");
  }, [view.diffTabRequest, session.id]);

  /**
   * The console's one compose box lives in the conversation tab, so "I want to type
   * now" means going there - not opening a second, lesser send box in the footer, which
   * would take the place of the whole action row on its way past.
   */
  function focusReply(report?: ComposerFocusReport): boolean {
    if (transcriptRef.current?.focusReply(report)) return true;
    focusPending.current = { report };
    setTab("conversation");
    return true;
  }

  /**
   * The two halves of one control: the rail invites, the drawer's header withdraws.
   *
   * Kept together here rather than one per component because they are a single decision
   * with two directions, and because NEITHER of them writes the answer down locally. The
   * daemon re-resolves the invite and emits a `session_upsert`, so `session.foremanInvite`
   * arriving over the stream is what swaps the button - the same field the Foreman worker
   * gates itself on. An optimistic local copy would be a second source of truth for
   * exactly the question this feature exists to answer, and the first thing it would do
   * is claim Foreman had left a session it was still typing into.
   *
   * `api`'s writes go through `request()`, which NEVER rejects - a 500, a vanished session
   * or a dropped connection all come back as `{ ok: false, error }`. So a settled promise
   * is not a success, and treating it as one here would be the most dangerous possible
   * lie this feature can tell: closing the drawer on a failed withdrawal shows the
   * operator the exact signal they would get if it had worked, while Foreman keeps
   * typing. Both handlers read `.ok`, both leave the surface where it was on failure, and
   * the message says what is STILL true rather than that something went wrong. Same shape
   * as `useForeman`'s `update`, which reverts and explains for the same reason.
   *
   * `inviteBusy` is only about the in-flight request: it disables the control so a second
   * click cannot race the first, and it makes no claim about the outcome.
   */
  async function inviteForeman(): Promise<void> {
    setInviteBusy(true);
    try {
      const res = await api.inviteForeman(session.id);
      setInviteError(res.ok ? null : inviteFailure("invite", res.error));
    } finally {
      setInviteBusy(false);
    }
  }

  /** The drawer's exit from a paused goal. Returns the refusal sentence, or null on success. */
  async function acceptObjective(): Promise<string | null> {
    const res = await api.acceptGoal(session.id);
    if (!res.ok) return `The objective was not accepted: ${res.error.replace(/[.\s]+$/, "")}.`;
    setIntent(res.goal);
    return null;
  }

  async function withdrawForeman(): Promise<void> {
    setInviteBusy(true);
    try {
      const res = await api.withdrawForemanInvite(session.id);
      if (!res.ok) return setInviteError(inviteFailure("withdraw", res.error));
      setInviteError(null);
      // Only on success. The drawer belongs to a session Foreman is in: left open over one
      // it has just been removed from, its header would keep offering an action that has
      // already happened - and closing it is what puts the rail's invite affordance back
      // in view. Closing it on a REFUSED withdrawal would say all of that falsely.
      setDrawerOpen(false);
    } finally {
      setInviteBusy(false);
    }
  }

  /**
   * Show the task context card for the header's degraded mark, switching to the Conversation tab
   * first when another is up. Like `focusPending`, the reveal waits for that tab to mount. When no
   * card is drawn there, `openDialog` is the fallback, so the mark always leads somewhere.
   */
  const revealPending = useRef<{ launchKey: string; openDialog: () => void } | null>(null);
  function revealTaskContext(openDialog: () => void, launchKey: string): void {
    if (tab === "conversation") {
      if (!transcriptRef.current?.revealTaskContext(openDialog)) openDialog();
      return;
    }
    revealPending.current = { launchKey, openDialog };
    setTab("conversation");
  }
  useEffect(() => {
    if (tab !== "conversation" || !revealPending.current) return;
    const { launchKey, openDialog } = revealPending.current;
    revealPending.current = null;
    // The click was for one launch's mark. If the session took another launch (or lost its
    // record) while the tab switched, the click is dropped rather than shown for the new one.
    const record = sessionShaping(session);
    const current = record && session.task ? shapingRevealKey(record, session.task.id) : null;
    if (pendingRevealAction(launchKey, current, false) !== "run") return;
    if (!transcriptRef.current?.revealTaskContext(openDialog)) openDialog();
  }, [tab, session]);

  useEffect(() => {
    if (tab !== "conversation" || !focusPending.current) return;
    const { report } = focusPending.current;
    focusPending.current = false;
    // The Conversation tab draws a sentence, not a box, for a session a pipeline drives.
    if (!transcriptRef.current?.focusReply(report)) report?.({ result: "box-unavailable", reason: composerUnavailableSentence("pipeline") });
  }, [tab]);

  useComposerFocusRequest(session.id, focusReply);

  // Both pieces of local state that are really claims ABOUT the invite, retired the moment
  // the invite itself moves - however it moved.
  //
  // The message first: without this, a refused withdrawal followed by a successful one from
  // another tab - or by the session being re-dispatched - would leave "Foreman may still be
  // triaging here" standing over a rail that says it is not in this session at all.
  //
  // Then the drawer's flag, and this one has to happen HERE rather than only in
  // `withdrawForeman`, because that handler covers exactly one of the ways an invite ends.
  // The daemon owns this field: another client on the same session, a direct API call, or a
  // reset can all withdraw it, and every one of those arrives as an ordinary
  // `session_upsert`. The `invited` gate unmounts the drawer on any of them - but unmounting
  // does not clear `drawerOpen`, so the flag survives, and the next invite remounts the
  // drawer with `open` still true and pops it open in front of an operator who never
  // clicked anything. Scoped to the transition to `null` rather than to every change, so a
  // grant merely CHANGING KIND (an `operator` invite replaced by `dispatch` on redispatch)
  // does not close a drawer the reader is using.
  useEffect(() => {
    setInviteError(null);
    if (session.foremanInvite === null) setDrawerOpen(false);
  }, [session.foremanInvite]);

  const runtimeState = useSessionRuntimeDisplay(session);
  const st = pipelineSessionDisplay(
    session,
    pipelineCommission,
    pipelineCommissionRun,
    runtimeState,
  );
  const live = session.state !== "exited" && session.state !== "stopping";
  const remoteControl = useRemoteControl(session, live);
  const canSend = canMessage(session);
  const canRename = canRenameSession(session);
  const dialog = activePaneDialog(session);
  const allowlisted = foremanAllowlisted(session.cwd, session.repoRoot, view.foremanAllowlist ?? []);
  useEffect(() => {
    if (view.queueTabSession === session.id) {
      setTab("queue");
      onQueueTabOpened?.();
    }
  }, [view.queueTabSession, onQueueTabOpened, session.id]);

  const queueCount = session.queue?.openCount ?? 0;
  const invited = session.foremanInvite !== null;
  // The shared reduction keeps the task title rule consistent across surfaces.
  const pill = taskPillParts(session);
  // The task's kind, in whichever style the operator picked - for every kind, `ship`
  // included. Null draws nothing: a session with no task, or the style set to `off`.
  const kindStyle = useDisplayChoice("taskKindHeader");
  const kindMark = session.task && kindStyle !== "off" ? kindStyle : null;

  // The `.detail-sub` band, cell by cell, so the container can answer whether it has
  // anything at all to say.
  //
  // The two preferences are ADDITIONAL gates, not replacements: the branch cell still
  // requires a branch to exist, and the path cell still draws for a session with no cwd
  // (its tooltip is what says so). Both ship visible, so a profile that has never opened
  // the Display panel gets the band the previous release drew.
  const shown = useDisplayItems();
  const showPath = shown("detailPath");
  const showBranch = shown("detailBranch") && Boolean(workspaceBranch);
  const showMode = shown("detailMode");
  // `silent` is already true for a session with no task, so this needs no separate guard.
  const showTaskChip = !pill.silent;
  const showRepoPrs = (session.task?.repoPrs.length ?? 0) > 0;
  // Guarded as an element rather than with CSS `:empty`. The band carries padding and a
  // border, so an empty one is a visible bar of chrome saying nothing - the same reasoning
  // the task chip below already applies to itself - and `:empty` would be defeated anyway
  // by the whitespace JSX leaves between children.
  // Dependency install warnings render inside the band, so they keep it mounted on their own.
  const showClaimWarnings = (session.task?.claimWarnings?.length ?? 0) > 0;
  const bandHasContent = showPath || showBranch || showTaskChip || showRepoPrs || showClaimWarnings;

  // The Files pip. Derived from the same durable threads the tab itself renders, so the
  // integrated tab and the extracted Files window agree about what is unread.
  const fileReplyCount = useMemo(
    () => unreadAgentReplies(view.fileCommentThreads ?? [], session.id),
    [session.id, view.fileCommentThreads],
  );
  // The open intent card for this session, if any: the Intent tab's pip, and the card its banner opens.
  const intentProposalOpen = useMemo(
    () => view.reviews.some((r) => r.sessionId === session.id && r.status === "pending" && isIntentProposalReview(r)),
    [session.id, view.reviews],
  );
  const tabs = useMemo(
    () => detailTabs({ queueCount, fileReplyCount, editableIntent, intentProposalOpen })
      .filter((item) => item.id !== "diff" || taskHasRepository(session.task ?? {})),
    [editableIntent, fileReplyCount, intentProposalOpen, queueCount, session.task],
  );
  const tabLabel = tabs.find((t) => t.id === tab)?.label ?? "Detail";

  // Tab/Shift+Tab walk this tab strip left to right, driven from App's one global key
  // handler so the console and the board drill-in behave identically (both mount this
  // component). App owns the "which surface holds the keyboard" decision; this just reports
  // whether a step landed on a tab ("moved") or ran off the end ("edge"), which App reads
  // as clamp-here going forward and hand-back-to-the-rail going back.
  useEffect(() => {
    const order = tabs.map((t) => t.id);
    const nav = (dir: -1 | 1): "moved" | "edge" => {
      if (tab === "files") {
        if (dir === 1 && filesRef.current?.focusPreview()) return "moved";
        if (dir === -1 && filesRef.current?.focusFileList()) return "moved";
      }
      const nextTab = order[order.indexOf(tab) + dir];
      if (!nextTab) return "edge";
      setTab(nextTab);
      return "moved";
    };
    registerReaderTab(session.id, nav);
    return () => registerReaderTab(session.id, null);
  }, [session.id, tab, tabs, registerReaderTab]);

  // Fit the tab strip to one row. After EVERY render, not once on mount, for the reason
  // App's topbar fit gives: this row's width requirement is a function of its content, and
  // its content is the session - the Foreman slot swaps between three shapes over SSE, the
  // Work queue tab grows a pip, and selecting the next session in the rail re-renders this
  // component with a different agent's name on the launcher. `fitDetailTabs` guards its own
  // cost, so a frame that moved nothing this row draws is one cheap comparison.
  useLayoutEffect(() => {
    if (tabsRef.current) fitDetailTabs(tabsRef.current);
  });

  // And for what a render cannot report: the pane resizing as the window does or as the
  // rail beside it is dragged, and anything that resizes this row's text at a fixed width.
  useEffect(() => (tabsRef.current ? observeDetailTabs(tabsRef.current) : undefined), []);

  // The header above it, on the same terms and for a requirement that moves even more with the
  // session: its identity block carries this session's own name, and the chips between that and
  // the review badge are each drawn only when they have something to say. See
  // `detailHeadLadder.ts` for the give-way order and for what it is never allowed to shed.
  useLayoutEffect(() => {
    if (headRef.current) fitDetailHead(headRef.current);
  });

  useEffect(() => (headRef.current ? observeDetailHead(headRef.current) : undefined), []);
  // The pause controls the operator chose for the console (Settings > Display > Pause controls).
  const pauseControls = usePauseConsoleControls();

  return (
    <div className={`cdetail tone-${st.tone}`}>
      <header
        className={`detail-head${kindMark === "tile" ? " tk-edge" : ""}`}
        ref={headRef}
        style={kindMark === "tile" ? kindAccentStyle(session.task!.kind) : undefined}
      >
        {onBack && (
          <Tooltip label="Back to the board (Esc)">
            <button className="board-back" aria-label="Back to the board" onClick={onBack}>
              <Icon icon={ChevronLeft} size="sm" />
            </button>
          </Tooltip>
        )}
        {kindMark === "tile" ? (
          <TaskKindMark kind={session.task!.kind} variant="tile">
            <AgentDot agent={session.agent} />
          </TaskKindMark>
        ) : (
          <AgentDot agent={session.agent} />
        )}
        <div className="detail-title">
          {kindMark === "eyebrow" && <TaskKindMark kind={session.task!.kind} variant="eyebrow" />}
          <div className="detail-title-line">
            {kindMark === "badge" && <TaskKindMark kind={session.task!.kind} variant="badge" />}
            <SessionTitle
              session={session}
              canRename={canRename}
              renaming={view.renamingId === session.id}
              onRenameStart={() => view.onRenameStart(session.id)}
              onRenameClose={view.onRenameClose}
            />
            {view.renamingId !== session.id && (
              <SessionWhere session={session} />
            )}
          </div>
          {/* The objective, under the name it belongs to rather than in a band of its own
              above the transcript. It changes rarely - unlike `session.activity`, which is
              why the two were split - so it reads as one more durable fact about this
              session, next to the ones already here.

              The COMPONENT moves, not its text: `GoalLine` carries the `goal-{state}`
              classes, a state-specific tooltip (the `unclear` variant names Foreman's
              paused wrap-up) and a `GOAL_UNSUPPORTED` empty state that fires with no goal
              text at all. A paragraph hand-rolled here would drop all three. It is
              restyled to one ellipsed line by `.detail-title .goal`, not reimplemented. */}
          <GoalLine session={session} onOpen={editableIntent ? () => setTab("intent") : undefined} />
        </div>
        <PrChip session={session} />
        <InspectorChip session={session} />
        {/* What THIS session was given at launch, from its own immutable snapshot - never
            from live configuration. A session outlives the setting that launched it, so a
            chip that re-resolved would quote it text it never saw the moment the operator
            edits the rule, which is exactly when they are most likely to be reading it. */}
        <StandingInstructionsChip sessionId={session.id} />
        {/* Only while this session's launch was degraded: an amber mark that shows the card in the conversation. */}
        <ShapingHeadMark
          session={session}
          reveal={revealTaskContext}
          onOpenFilePath={(path, options) => view.onOpenFilePath(session.id, path, null, options)}
        />
        {/* One chip per review: a multi-repo task's session
            names each repository, a single-repo one is unchanged. */}
        <WorkflowChips runs={workflowRuns} onOpen={view.onOpenWorkflowRun} />
        <EnsembleChip
          link={ensembleLink}
          summary={ensembleSummaryFor(view, session)}
          onOpen={ensembleLink ? () => view.onOpenEnsemble?.(ensembleLink.runId) : undefined}
        />
        <TaskPipelineRunChip
          link={pipelineCommission ? null : (session.task?.pipelineRun ?? null)}
          observed={Boolean(
            session.task?.pipelineRun &&
              view.pipelineRunByKey?.has(pipelineRunKeyOf(session.task.pipelineRun)),
          )}
          onOpen={
            session.task?.pipelineRun
              ? () => view.onOpenPipelineRun?.(session.task!.pipelineRun!)
              : undefined
          }
        />
        <PipelineCommissionChip
          commission={pipelineCommission}
          line={pipelineCommission ? pipelineCommissionLine(pipelineCommission, pipelineCommissionRun) : ""}
          onOpen={
            pipelineCommission
              ? () => view.onOpenPipelineCommission?.(pipelineCommission.id)
              : undefined
          }
        />
        {/* Renders nothing on an uncorrelated session, which is every session on a fleet
            observing no engine - so this row is byte-identical to what it was there. */}
        <PipelineChip
          link={session.pipeline}
          onOpen={
            session.pipeline ? () => view.onOpenPipelineRun?.(session.pipeline!) : undefined
          }
        />
        {/* The shared gate: a terminal run releases the offer here
            too, and stands its outcome chip next to it rather than instead of it. */}
        {sessionCanBindWorkflow(workflowRuns) && view.onBindWorkflow && (
          <Tooltip label={workflowStall ?? workflowBindChipTitle(workflowBinding)}>
            <button
              ref={tourBindChipRef}
              className={
                workflowBinding
                  ? `workflow-bind-chip armed${workflowStall ? " stalled" : ""}`
                  : "workflow-bind-chip"
              }
              onClick={() => view.onBindWorkflow?.(session.id)}
            >
              {workflowBinding
                ? (
                  <>
                    {/* The stalled chip trades the armed ⌘ for a pause mark, so the state does
                        not rest on its amber alone. Still `aria-hidden`: the tooltip carries the
                        stall in words, and the accessible name stays the workflow and version. */}
                    <span className="wbc-mark" aria-hidden>{workflowStall ? "⏸\uFE0E " : "⌘ "}</span>
                    <span className="wbc-name">{workflowBinding.workflowName}</span>
                    <span className="wbc-version">{` v${workflowBinding.workflowVersion}`}</span>
                  </>
                )
                : (
                  <>
                    {/* Two elements rather than one string so the header's ladder can shed the
                        WORD and leave the mark (`detailHeadLadder.ts`, rung 2). The ＋ is not
                        `aria-hidden`, unlike the armed chip's ⌘: it is half of this chip's
                        accessible name, and the offer reads as `＋ workflow` to a screen
                        reader at every rung because the shed word stays in the tree. */}
                    <span className="wbc-glyph">＋</span>
                    <span className="wbc-word"> workflow</span>
                  </>
                )}
            </button>
          </Tooltip>
        )}
        <StateBadge
          session={session}
          onOpenReviews={() => view.onOpenReviews(session.id)}
          display={st}
        />
        {/* The pause half sits flush against the state badge: pausing is an action on the
            state, so it lives on the badge that names it (Pause controls > State badge). Its
            own child of the header, never wrapped with the badge: the deepest rung's allowlist
            keeps `.badge` and sheds everything else, so it takes the half and never the review
            button. */}
        {pauseControls.has("badge") && <BadgePauseHalf session={session} />}
        <span className="detail-head-spacer" />
        {/* Leads the runtime cluster - mode, model, context, cost - because the posture
            governs the session while the other three are consequences of running under
            it. It also parks the one interactive control here at a stable position
            instead of last, where cost and context change width as they tick.

            A sibling of `RuntimeMetaRow` rather than a child: that row returns null for a
            session with no model, thinking level or context, and the mode chip must not
            disappear with it.

            Remote Control sits just before it, beside the mode it is read against (picked
            mock-up view 1); a terminal session gets Send /remote-control there instead (view 7).
            Both are kept at every rung of the header ladder, since this is the only surface
            that offers them. */}
        <RemoteControlSwitch rc={remoteControl} />
        <RemoteControlTerminalButton session={session} rc={remoteControl} />
        {showMode && <ModePicker session={session} />}
        <RuntimeMetaRow meta={session.meta} session={session} />
        <CostChip cost={session.cost} />
      </header>
      <PrBranchUpdateDetails session={session} />
      <RemoteControlBand session={session} rc={remoteControl} />
      {remoteControl.confirmOpen && (
        <RemoteControlConfirm session={session} onConfirm={remoteControl.confirm} onClose={remoteControl.cancel} />
      )}

      {/* Paused, or the priority session: a band of its own under the header, the way the
          resident and blocker bands sit, with the way back in it. Part of the State badge
          placement; the other placements carry their own resume. */}
      {pauseControls.has("badge") && <PausedBand session={session} />}

      {/* The resident this session is, under the header rather than in it: the header's
          one-row fit already has a give-way order to keep, and the band is the surface the
          loop's state and controls join later. Not gated on the marker item - it is where a
          resident is named, not decoration on top of it. */}
      {resident && (
        <ResidentBand mark={resident} session={session} onOpenProfile={view.onOpenResidentProfile} />
      )}
      {replacedBy && (
        <ResidentReplacedBand
          replacement={replacedBy}
          onOpenSession={view.onFocusSession ?? view.onSelect}
          onComplete={live ? () => view.onComplete(session.id) : undefined}
        />
      )}

      {pipelineCommission && (
        <div className="detail-pipeline-meter">
          <PipelinePhaseMeter
            run={pipelineCommissionRun}
            commission={pipelineCommission}
          />
        </div>
      )}

      {/* Drawn only when it has an occupant. Nothing structural hangs off this element:
          `.detail-head` and `.detail-tabs` each own their own bottom rule, so the band's
          absence leaves the head's border directly above the tab strip with no doubled and
          no missing divider, and no compensating rule is needed. */}
      {bandHasContent && (
      <dl className="detail-sub">
        {showPath && (
          <div className="kv">
            <dt>path</dt>
            {/* The tooltip carries the UNTRUNCATED path, and is the only place it is
                readable. It goes wherever this cell goes. */}
            <Tooltip label={workspaceRoot ?? "This session has no working directory"}>
              <dd className="mono">{taskHasRepository(session.task ?? {}) ? shortenCwd(workspaceRoot) : "no repository"}</dd>
            </Tooltip>
          </div>
        )}
        {showBranch && (
          <div className="kv">
            <dt>branch</dt>
            <dd className="mono branch">{workspaceBranch}</dd>
          </div>
        )}
        {session.task && (
          <>
          {/* The chip survives as long as it is hosting something - a kind, a title, the
              schedule-origin mark or the outcome link - and stands down when it is not.
              It has a background, a border and a tone-coloured left edge, so an empty one
              is a bar of chrome saying less than nothing, which is the very thing this
              band was tightened to stop drawing. */}
          {!pill.silent && (
          <div className={`task-chip task-${session.task.status}`}>
            {pill.title && <span className="task-title">{pill.title}</span>}
            <ScheduleOriginChip
              task={session.task}
              scheduleNames={view.scheduleNameById}
              onOpen={view.onOpenSchedule}
            />
            {session.task.outcome &&
              (session.task.outcomeUrl ? (
                <Tooltip label={`Outcome: ${session.task.outcome} - open on GitHub`}>
                <a
                  className="task-outcome"
                  href={session.task.outcomeUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {session.task.outcome}
                </a>
                </Tooltip>
              ) : (
                // The outcome ellipsises, so the hover is the only place a long one is whole.
                <Tooltip label={`Outcome: ${session.task.outcome}`} focusable>
                  <span className="task-outcome">{session.task.outcome}</span>
                </Tooltip>
              ))}
          </div>
          )}
          {/* The shared leaf is served by two layouts, so a private copy misses one of them.
              Renders nothing at all for a single-repo task. */}
          <TaskRepoPrs repoPrs={session.task.repoPrs} session={session} />
          <TaskClaimWarnings warnings={session.task.claimWarnings} />
          </>
        )}
      </dl>
      )}

      {!!session.missingEnvironment?.length && (
        <p className="settings-error" role="status">
          Missing agent environment variables at launch: {session.missingEnvironment.join(", ")}
        </p>
      )}
      {!!session.unreadEnvironment?.length && (
        <p className="settings-error" role="status">
          Could not read your login shell at launch to resolve {session.unreadEnvironment.join(", ")}.
        </p>
      )}
      {/* Gated on the invite, not just on `drawerOpen`: this is Foreman's record of a
          session it is in, and the header's one action is to leave. A session it has been
          removed from renders the invite affordance alone (the rail below), so the slot
          keeps a single meaning; the history is not deleted, only unreachable until
          Foreman is invited back. */}
      {invited && (
        <ForemanDrawer
          session={session}
          episodes={episodes}
          intent={intent}
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          onWithdraw={() => void withdrawForeman()}
          onAcceptObjective={acceptObjective}
          onOpenIntent={editableIntent ? () => { setDrawerOpen(false); setTab("intent"); } : undefined}
        />
      )}

      <div className="detail-tabs" ref={tabsRef} role="tablist" aria-label="Session detail">
        {kindMark === "tabs" && <TaskKindMark kind={session.task!.kind} variant="tabs" />}
        {tabs.map((t) => (
          <Tooltip key={t.id} label={`Show this session's ${t.label.toLowerCase()}`}>
          <button
            role="tab"
            aria-selected={tab === t.id}
            className={`detail-tab${tab === t.id ? " on" : ""}`}
            onClick={() => {
              setTab(t.id);
              // The tab itself is the whole-checkout view. A fix-specific diff only
              // persists while it is the explicit destination of a fix-log action.
              if (t.id === "diff") {
                setDiffSelection({
                  sessionId: session.id,
                  commit: null,
                  requestNonce: undefined,
                });
              }
            }}
          >
            <Keycap action={t.action} />
            {t.label}
            {t.pip > 0 && <span className="detail-pip">{t.pip}</span>}
          </button>
          </Tooltip>
        ))}

        {/* The conversation's toolbar, hosted HERE rather than above the transcript - which
            is the whole of decision D1. This row already ran the full width with dead space
            after "Files", and its job is adjacent: the launchers choose HOW you view this
            session exactly as the tabs choose WHAT. Folding them in retires the worktree
            band above the log, and the conversation gets that height.

            The `PATH`/`BRANCH` row two bands up already prints the worktree in full, so the
            launcher row carries controls only. This mount owns `registerLaunchers` so the
            `t` / `a` chords resolve against the visible buttons. */}
        <SessionLaunchers
          session={session}
          registerLaunchers={view.registerLaunchers}
          leading={
            <>
              {/* On every tab, unlike the two below: pausing is about the session, not about
                  the pane you are reading. */}
              {pauseControls.has("toolbar") && <PauseToolbarButton session={session} />}
              {/* View 06 None (D28): Session detail renders NO work stream chip; moving a
                  running/idle task lives here in the toolbar overflow menu. */}
              {view.workStreams && session.task && !resident && (
                <SessionToolbarMenu
                  label="More session actions"
                  title="Session actions"
                  icon={<Icon icon={MoreHorizontal} size="sm" />}
                >
                  {(closeMenu) => (
                    <Tooltip label="Move this session's task to another work stream">
                      <button
                        type="button"
                        role="menuitem"
                        className="session-toolbar-item"
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          closeMenu();
                          view.workStreams?.onOpenMovePicker({
                            taskIds: [session.task!.id],
                            currentStreamId: session.task!.workStreamId ?? null,
                            anchor: { x: rect.left, y: rect.bottom + 4 },
                          });
                        }}
                      >
                        <Icon icon={FolderTree} size="xs" />
                        <span>Move to work stream…</span>
                      </button>
                    </Tooltip>
                  )}
                </SessionToolbarMenu>
              )}
              {/* Only on Conversation, because unlike the launchers this control is about the
                  pane you are reading rather than about somewhere else to open the session.
                  On Files or Diff it would choose a rendering for a surface that is
                  not on screen, changing nothing a reader can see. */}
              {tab === "conversation" ? (
                <>
                  <SessionControlToggle key={session.id} session={session} readOnly={resident?.readOnlyMenu} />
                  <SpeakerToggle key={`speaker-${session.id}`} session={session} />
                  <ConversationViewToggle
                    terminal={conversationView.view === "terminal"}
                    overridden={conversationView.overridden}
                    onChange={conversationView.setView}
                  />
                </>
              ) : null}
            </>
          }
        />

        <ForemanRail
          session={session}
          episodes={episodes}
          live={live}
          drawerOpen={drawerOpen}
          busy={inviteBusy}
          onToggleDrawer={() => setDrawerOpen((v) => !v)}
          onInvite={() => void inviteForeman()}
        />
      </div>

      {/* Directly under the control that produced it, and outside the body so it does not
          belong to whichever tab happens to be open - the write is about the session, not
          about its conversation or its queue. `role="alert"` because it appears in
          response to a press and is the only signal that the press did nothing. */}
      {inviteError && (
        <p className="detail-invite-error" role="alert">
          {inviteError}
        </p>
      )}

      {/* The reader pane. `tabIndex=-1` so Tab from the rail can land focus HERE - the
          conversation window the operator reads and the vertical arrows scroll - and its
          ring frames just this body, not the header/tabs/footer chrome around it. */}
      <div className="detail-body" tabIndex={-1} aria-label={`${tabLabel} pane`}>
        {tab === "conversation" && (
          // Fills the body and pins the reply box: the leading bits stay put and the
          // transcript scrolls inside itself, rather than the whole tab scrolling the
          // compose box off the bottom. What leads it is now only what a reader has to
          // answer before reading on - a pane menu, a Foreman escalation.
          <div className="detail-conv">
            {/* No activity line here. What this session is doing right now reads at the
                tail of the log, where the turn doing it is arriving - see
                `InProgressRow`. Held up here it was fixed chrome: a band that cost the
                conversation its height whether or not anything was running, and that
                described the present at the top of a pane whose present is at the bottom.
                Nothing may be added back above `.pane-dialog` here without checking the
                child combinators that select through this container. The blocker band
                is the one exception: it takes its natural height up to 40% of the pane
                and scrolls past that (`.detail-conv > .blocker-band`), so long details
                cannot push the transcript or the reply box out of view. */}
            <SessionBlockerBand session={session} />
            {/* A declared wait on a background process. Never beside the blocker band: a
                blocker replaces a wait. Capped like it (`.detail-conv > .awaiting-band`). */}
            <SessionAwaitingBand session={session} />
            {/* An idle stall the Stalled section draws: the card's facts and fixes, here because
                the rail row has room only for its mark and the inbox no longer lists it. Capped
                like the bands above (`.detail-conv > .stalled-band`). */}
            {stall ? (
              <StalledBand
                session={session}
                stall={stall}
                onOpenWorkflowInbox={onOpenWorkflowInbox}
                onMessage={() => focusReply()}
                onOpenQueue={() => setTab("queue")}
                onComplete={() => view.onComplete(session.id)}
                onOpenRun={view.onOpenWorkflowRun}
                onDismiss={view.onDismissStall ? () => view.onDismissStall!(session.id, stall) : undefined}
              />
            ) : onOpenWorkflowInbox && (
              <section className="stalled-band" aria-label="Workflow run">
                <div className="stalled-band-row"><WorkflowInboxLink onOpen={onOpenWorkflowInbox} /></div>
              </section>
            )}
            {dialog && <PaneDialogPrompt sessionId={session.id} dialog={dialog} note={session.note} />}
            {session.note && !noteCompanionsOpenAsk && (
              <ForemanStrip
                session={session}
                note={session.note}
                mode={view.foremanMode}
                enabled={view.foremanEnabled}
                allowlist={view.foremanAllowlist}
                inputReviewId={view.inputReviewBySession.get(session.id) ?? null}
                pendingReviewIds={view.pendingReviewIds}
                onJump={() => transcriptRef.current?.scrollToEpisode(session.note?.handledMarker ?? null)}
              />
            )}
            <TranscriptPanel
              ref={transcriptRef}
              session={session}
              canSend={canSend}
              dialogOpen={Boolean(dialog)}
              episodes={visibleEpisodes}
              reviews={timelineReviews.reviews}
              reviewHistory={{ loaded: timelineReviews.loaded, failed: timelineReviews.failed, lineage: timelineReviews.lineage }}
              reports={sessionReports}
              reportControls={reportsOn ? view.reportControls : undefined}
              onAnswerQuestion={(reviewId) => view.onOpenReviews(session.id, reviewId)}
              onReplyBox={setHasReply}
              onOpenFile={(href, probe) => view.onOpenFile(session.id, href, probe)}
              onCommentInFiles={view.onCommentInFiles
                ? (path) => view.onCommentInFiles?.(session.id, path)
                : undefined}
              // `onOpenFilePath`, not `onOpenFile`: the card holds an exact checkout-relative
              // path, and the prose handler would read a trailing `:12` in a filename as a
              // line number. The same call the diff viewer's "Open in Files" makes.
              onViewInFiles={(path) => view.onOpenFilePath(session.id, path)}
              // The task context review's Open file: the same exact-path call, asked read only.
              onOpenFilePath={(path, options) => view.onOpenFilePath(session.id, path, null, options)}
              files={view.files}
              registerFind={view.registerFind}
              resetNonce={view.resetNonces[session.id] ?? 0}
            />
          </div>
        )}

        {/* Mounted unconditionally. Gating this on
            `session.queue` looked like an empty state but was a dead end: that summary is
            null until a queue row exists, and the only thing that creates one is adding an
            item - which happens in WorkQueue's own empty branch, along with the re-attach
            hint an orphaned (post-`/clear`) queue needs. Hiding the component to say
            "nothing queued" hid the sole way to queue anything. */}
        {tab === "queue" && (
          <div ref={paneRef} className="detail-pane">
            <WorkQueue
              session={session}
              workflowBinding={workflowBinding}
              foremanMode={view.foremanMode}
              foremanEnabled={view.foremanEnabled}
              allowlisted={allowlisted}
            />
          </div>
        )}

        {tab === "workflows" && (
          <div ref={paneRef} className="detail-pane">
            <SessionWorkflowsPane
              run={workflowRun}
              session={session}
              pipelineRun={
                session.pipeline
                  ? view.pipelineRunByKey?.get(
                      pipelineRunKey(
                        session.pipeline.provider,
                        session.pipeline.repoRoot,
                        session.pipeline.slug,
                      ),
                    ) ?? null
                  : null
              }
              onOpenRun={(runId) => view.onOpenWorkflowRun?.(runId)}
              onOpenPipelineRun={
                session.pipeline
                  ? () => view.onOpenPipelineRun?.(session.pipeline!)
                  : undefined
              }
            />
          </div>
        )}

        {tab === "intent" && editableIntent && (
          <div ref={paneRef} className="detail-pane">
            <IntentView
              key={session.id}
              sessionId={session.id}
              // A card opening or closing rereads the tab too: its banner and switch come from the read.
              // So does a run starting, moving, finishing or adopting an intent (from any client): the
              // run banners and their Behind state come from it as well.
              refreshStamp={`${intentRefreshStamp(session.goal)}:${intentProposalOpen ? 1 : 0}:${session.task?.intentStopAsking ? 1 : 0}:${
                (workflowRuns ?? []).map((run) => `${run.id}=${run.status}@${run.round}#${run.intentAdoptionSequence ?? 0}`).join(",")}`}
              onOpenReview={(reviewId) => view.onOpenReviews(session.id, reviewId)}
              onOpenRun={view.onOpenWorkflowRun ? (runId) => view.onOpenWorkflowRun?.(runId) : undefined}
            />
          </div>
        )}

        {tab === "scouts" && (
          <div ref={paneRef} className="detail-pane">
            <SessionScoutsPane sessionId={session.id} revision={view.archivesRevision ?? 0}
              onOpenFile={(path) => view.onOpenFilePath(session.id, path)}
              onOpenArchive={(archive) => view.onOpenScout?.(archive.key, session.id, archive.producerId)} />
          </div>
        )}

        {tab === "diff" && taskHasRepository(session.task ?? {}) && (
          session.cwd ? (
            <InlineDiffViewer
              session={session}
              commit={diffSelection.sessionId === session.id ? diffSelection.commit : null}
              requestNonce={
                diffSelection.sessionId === session.id ? diffSelection.requestNonce : undefined
              }
              // The destination a transcript file link reaches, without its prose
              // parsing: a diff path is exact (see `diffFileOpenTarget`).
              onOpenInFiles={(path) => view.onOpenFilePath(session.id, path)}
              // The Files tab's own two lists, so a line comment written on a diff row is
              // the same thread on the same line there.
              fileCommentThreads={view.fileCommentThreads}
              fileCommentReviews={view.fileCommentReviews}
            />
          ) : (
            <div className="detail-pane">
              <p className="detail-empty">No working directory to diff.</p>
            </div>
          )
        )}
        {tab === "files" && (
          <div className="detail-files">
            {session.cwd ? (
              <FileWorkspace
                ref={filesRef}
                session={session}
                controller={view.files}
                fileCommentThreads={view.fileCommentThreads}
                fileCommentReviews={view.fileCommentReviews}
                fileCommentsLoaded={view.fileCommentsLoaded}
                fileLineRequest={view.fileLineRequest}
                fileCommentRequest={view.fileCommentRequest}
                onExtract={extractFiles}
                isOverlayOpen={view.isOverlayOpen}
              />
            ) : (
              <p className="detail-empty">No working directory to browse.</p>
            )}
          </div>
        )}
      </div>

      {live && <div ref={actionFeedbackRef} />}
      <RemoteControlMovedNotice session={session} rc={remoteControl} />
      <RemoteControlToast rc={remoteControl} />
      <footer className="detail-foot">
        {/* No ModePicker here: it leads the header cluster now. Keeping a copy in both
            places would be exactly the duplication this band was tightened to remove. */}
        <span className="detail-agent">{AGENT_IDENTITY[session.agent].label}</span>
        <span className="dot-sep">·</span>
        <span className="mono dim">pid {session.pid}</span>
        {!session.instrumented && (
          <Tooltip label="No hooks reporting - status is coarse">
            <span className="hint">uninstrumented</span>
          </Tooltip>
        )}
        <span className="detail-seen dim">
          {session.lastActivity ? relativeTime(session.lastActivity) : uptime(session.startedAt)}
        </span>
        <span className="detail-foot-spacer" />
        {live && (
          <ActionBar
            session={session}
            feedbackTarget={actionFeedbackRef}
            hasReply={hasReply || inboxReplyBox}
            onToggleQueue={() => setTab((t) => (t === "queue" ? "conversation" : "queue"))}
            onFocusReply={() => focusReply()}
            registerActions={view.registerActions}
            onReset={() => view.onReset(session.id)}
            onComplete={() => view.onComplete(session.id)}
            onKill={() => view.onKill(session.id)}
            onRequeue={() => view.onRequeue(session.id)}
            workflowRun={workflowRun}
          />
        )}
      </footer>
    </div>
  );
}

/**
 * The Foreman slot at the far end of the detail tab strip. One control, three states,
 * because whether Foreman is in this session is one question.
 *
 * In the tab row but NOT a tab - no `role="tab"`, and pushed past a flexible gap. Work
 * queue, Gate and Diff are things this session HAS; Foreman is an observer talking about
 * it, so it opens a surface rather than switching the body.
 *
 *  1. **Uninvited and live** - `＋ Invite foreman`, in the Foreman purple so it reads as
 *     an action rather than a status. Every neighbour here is muted until hovered, and a
 *     muted "Invite foreman" reads as a label for a state. No confirm step: the write is
 *     cheap, immediately visible, and undone by the drawer's Withdraw.
 *  2. **Invited, no history** - `Foreman intent`, and now ALWAYS, where this used to be
 *     gated on an objective or an episode existing. That gate made the slot vanish for
 *     the seconds right after an invite, taking the drawer - and with it the only way to
 *     withdraw - out of reach at the moment the operator is most likely to want it.
 *  3. **Invited, with history** - `Foreman · N` and the attention dot, unchanged.
 *
 * Uninvited and NOT live renders nothing at all: an exited session has no work left for
 * Foreman to be invited to. Uninvited sessions also show no route to their past episodes;
 * that history still exists and comes back with the invite, and keeping the slot
 * single-purpose is worth more than a reading nobody was asking for.
 *
 * Its own component so all three states can be rendered by a test. The rail's episode
 * count arrives from a fetch inside `ConsoleDetail`, which no `renderToStaticMarkup` test
 * can make return - so state 3 was unpinnable while this was written inline.
 */
export function ForemanRail({
  session,
  episodes,
  live,
  drawerOpen,
  busy,
  onToggleDrawer,
  onInvite,
}: {
  session: Session;
  episodes: ForemanEpisode[];
  live: boolean;
  drawerOpen: boolean;
  /** An invite write is in flight, so a second click cannot race the first. */
  busy: boolean;
  onToggleDrawer: () => void;
  onInvite: () => void;
}): React.JSX.Element | null {
  if (session.foremanInvite === null) {
    if (!live) return null;
    return (
      <Tooltip label="Foreman is not in this session. Invite it to triage, wrap up, and follow PRs here.">
        <button className="foreman-rail invite" disabled={busy} onClick={onInvite}>
          {/* Decoration, so a screen reader does not announce "full-width plus sign"
              ahead of the words that say what the button does. It is also what this
              button is drawn as once the tab row's ladder takes the word - the offer
              survives as a purple ＋ with its tooltip and accessible name intact. */}
          <span className="fr-plus" aria-hidden="true">
            <Icon icon={Plus} size="xs" />
          </span>
          <span className="fr-word">Invite foreman</span>
        </button>
      </Tooltip>
    );
  }

  const openCount = openEpisodeCount(episodes);
  return (
    <Tooltip label={drawerOpen ? "Close Foreman's session reading" : "Inspect Foreman's objective and decision history"}>
      <button className="foreman-rail" aria-expanded={drawerOpen} onClick={onToggleDrawer}>
        {/* One mark, two meanings, rather than two marks. It is Foreman's purple dot -
            the same thing the topbar's Foreman control keeps when the ladder takes ITS
            word - and it turns amber when episodes are waiting on a decision. A second
            element for the waiting state would have put two dots side by side at exactly
            the width where the word is gone and the marks are all there is. */}
        <span className={openCount > 0 ? "fr-mark fr-dot" : "fr-mark"} aria-hidden="true" />
        <span className="fr-word">
          {episodes.length > 0 ? `Foreman · ${episodes.length}` : "Foreman intent"}
        </span>
      </button>
    </Tooltip>
  );
}
