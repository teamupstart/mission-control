import { ArrowUp } from "lucide-react";
import { withoutRequestLine, parseWrittenReply } from "@shared/voice-direct-answers.ts";
import { Icon } from "./Icon.tsx";
import { CONTEXT_NOTICE_LABELS } from "@shared/context-fit.ts";
import { VoiceIndicator, useVoiceComposerHint } from "./VoiceIndicators.tsx";
import { useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComposerFocusReport } from "../lib/composer-focus.ts";
import { ComposerPauseButton, ComposerPausedBand } from "./PauseControls.tsx";
import { usePauseConsoleControls } from "../lib/pause-controls.ts";
import type {
  ForemanEpisode,
  PendingTurn,
  ReviewItem,
  SteeredTurn,
  SteerReceipt,
  ToolCall,
  TranscriptMessage,
  TranscriptStreamMsg,
  TurnOriginSession,
  Session,
  SubagentEntry,
} from "@shared/types.ts";
import { isFrozen, pausedAt } from "@shared/pause.ts";
import type { ConversationView } from "@shared/protocol.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { withAttachments } from "@shared/attachments.ts";
import { imageInputFor } from "@shared/harness-capabilities.ts";
import { MAX_INJECT_IMAGES } from "@shared/protocol.ts";

import { COMPOSER_UNAVAILABLE_TEXT, composerUnavailableSentence, messageBlockReason } from "@shared/pane.ts";
import { pipelineDrivenSentence } from "@shared/pipeline.ts";
import { liveActivity } from "@shared/session.ts";
import { remoteTurnTag } from "@shared/remote-control.ts";
import { pipelineRunHash } from "../workflows/useWorkflowRoute.ts";
import { api, fetchSubagentLaunch, fetchTranscriptBefore } from "../lib/api.ts";
import { composerAnswerCommand, inputCommandDraft, pastedCommandDraft, recalledCommandDraft, type CommandDraft } from "../lib/answer-command-draft.ts";
import { clearDraft, markDraftRecalled, readDraft, readDraftPaste, readDraftRecalled, writeDraft } from "../lib/drafts.ts";
import { useComposerActivity } from "../lib/composer-activity.ts";
import { composerEditorRequested, composerKeysHint } from "../lib/composer-editor.ts";
import { chordFromEvent, formatChord, useKeybindings } from "../lib/keybindings.ts";
import { sdkDeliveryConfirmation } from "../lib/sdk-delivery.ts";
import { revealPaneDialog } from "../lib/pane-dialog-anchor.ts";
import { PendingMessageDelivery } from "./MessageDelivery.tsx";
import {
  latestEditablePendingTurn,
  PENDING_TURN_HELD_REASON,
  PENDING_TURN_HELD_STATUS,
  pendingTurnHold,
  pendingTurnStatus,
  type PendingTurnHold,
  RECALL_ACKNOWLEDGEMENT_LOST_MESSAGE,
  recallPendingTurnIntoDraft,
  sentAgo,
  shouldRecallPendingTurn,
  receiptsToLabel,
} from "../lib/pending-turns.ts";
import {
  appendLive,
  backAnchor,
  dropHistory,
  flattenHistory,
  markVoiceRefresh,
  prependPage,
  readHistory,
  resumeAnchor,
  resumeTail,
  seedTail,
} from "../lib/transcript-history.ts";
import { toolChip, toolLineTarget, transcriptRows } from "@shared/transcript-tools.ts";
import { useWorkspacePaths, type FileSelectOptions, type SessionFilesController } from "../lib/sessionFiles.ts";
import { mergeConversation, type ConversationRow, type ReviewHistory, type ReviewRowDelivery } from "../lib/episodes.ts";
import type { ReportItem } from "@shared/reports.ts";
import type { ReportEntryControls } from "../lib/sessionReports.ts";
import { ReportEntryCard } from "./ReportEntryCard.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { projectLaunchPresentation } from "../lib/launch-presentation.ts";
import { collapseSteerEchoes } from "@shared/message-delivery.ts";
import { parseForemanTerminalReview } from "../lib/foreman-terminal.ts";
import {
  collectHits,
  hitsInScope,
  hitsInWindow,
  buildMatcher,
  stepIndex,
  toolLineText,
  toolSearchText,
  turnWho,
  type FindHit,
  type FindScope,
} from "../lib/find.ts";
import { ConversationActivity, useRailTab } from "./ConversationActivity.tsx";
import { BackgroundAgentsTray, type LaunchSearch } from "./BackgroundAgentsTray.tsx";
import { launchStep, pagingStalled } from "../lib/launch-lookup.ts";
import { ConversationFindBar, ConversationFindRail } from "./ConversationFind.tsx";
import { Highlighted } from "./Highlighted.tsx";
import { ConversationTimestamp } from "./ConversationTimestamp.tsx";
import { TerminalStatusLine, TerminalTitlebar } from "./ConversationTerminal.tsx";
import { SessionToolbarIcon, SessionToolbarMenu } from "./SessionToolbarMenu.tsx";
import { CONVERSATION_VIEW_OPTIONS, useSessionConversationView } from "../lib/conversation-view.ts";
import { duration, promptPath } from "../lib/format.ts";
import { ForemanEpisodeCard } from "./ForemanEpisodeCard.tsx";
import { ReceivedMessage, ReviewAnswerCard, UnavailableReviewCard, type ReviewCardDelivery } from "./ReviewAnswer.tsx";
import { AskedQuestionCard, ClosedQuestionCard } from "./AskedQuestion.tsx";
import { AttentionDismissalsContext } from "../lib/async-questions.ts";
import { SnoozedReviewCard } from "./ReviewSnooze.tsx";
import { useRichText } from "../lib/rich-text.ts";
import { updateUiConfig, useUiConfig } from "../lib/uiConfig.ts";
import { Markdown } from "./Markdown.tsx";
import type { WorkspaceLinkHandler } from "./Markdown.tsx";
import { agentAccentStyle } from "./session-bits.tsx";
import {
  AttachmentStrip,
  readyAttachments,
  readyImages,
  imageRefusalFor,
  recalledAttachments,
  revokeAttachments,
  useImageDrop,
  type PendingAttachment,
} from "./ImageDrop.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { ConversationArtifacts } from "./ConversationArtifacts.tsx";
import { AdvisorNote } from "./AdvisorNote.tsx";
import { pendingRevealAction, shapedTurnFor, ShapingTurnCard, useDeliveredShaping, type ShapedTurn } from "./ShapingTurnCard.tsx";
import { shapingRevealKey } from "./ShapingChip.tsx";
import { InProgressRow } from "./InProgressRow.tsx";
import { useDisplayChoice, useDisplayItems } from "../lib/board-card.ts";
import { hasSubagents } from "@shared/subagents.ts";
import { currentTurnStartedAt } from "../lib/working-indicator.ts";
import { ComposerEditorModal } from "./ComposerEditorModal.tsx";
import {
  conversationArtifacts,
  retainDiscoveredArtifacts,
  unlistedArtifactTurn,
} from "../lib/conversationArtifacts.ts";

/**
 * Reconnect backoff for the transcript stream, which this panel drives itself rather than
 * leaving to `EventSource` (see the stream effect for why).
 *
 * The floor is short because the common drop is a daemon restart and the reader is
 * watching the log while it happens; the ceiling keeps a session whose transcript has gone
 * for good from retrying in a tight loop for as long as the card stays open.
 */
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 8000;

/**
 * How long a jumped-to turn keeps its flash.
 *
 * Long enough to find with the eye after the scroll settles, short enough that it has
 * gone by the time the reader has finished the message. The stylesheet fades the ring
 * out across the same span, so this is when the class comes off rather than when the
 * flash becomes invisible.
 */
const TURN_FLASH_MS = 2000;
const EMPTY_FILE_PATHS: ReadonlySet<string> = new Set();
const NO_STEERED_TURNS: readonly SteeredTurn[] = [];
const NO_STEER_RECEIPTS: readonly SteerReceipt[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
/** How long a transcript turn says "received" after it replaced a steered row. */
const STEER_RECEIVED_MS = 4000;
/**
 * How long after the daemon finds a receipt this log still labels its turn on arrival.
 * Counted from the receipt, not from acceptance: a steer can wait minutes for the agent's
 * next step, and its turn reaches this log on a different stream from the receipt.
 */
const STEER_WATCH_MS = 30_000;
/**
 * Steers whose receipt this dashboard has already labelled. Module scope, not component
 * state: closing and reopening a conversation remounts the panel, and a receipt it already
 * showed must not look new again while it is still inside `STEER_WATCH_MS`. Bounded so a
 * dashboard left open for days does not collect every steer it ever saw.
 */
const labelledSteers = new Set<string>();
const LABELLED_STEERS_KEPT = 200;

/** A clock for "sent 0:42 ago", running only while something on screen is counting. */
function useSecondClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * The transcript turns that just replaced a steered row, so each can say it was received.
 *
 * Decoration only, and entirely the daemon's answer: it publishes the exact turn it matched
 * (`Session.steerReceipts`), and this marks that turn for a few seconds once it is in the
 * log. Nothing here searches the log for a match, because the log also holds earlier turns
 * with the same words that the daemon, reading only what came after the steer, never took.
 */
function useSteerReceipts(
  receipts: readonly SteerReceipt[],
  messages: readonly TranscriptMessage[],
): ReadonlySet<string> {
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [received, setReceived] = useState<ReadonlySet<string>>(NO_IDS);
  useEffect(() => {
    const present = new Set(messages.map((message) => message.id));
    const due = receiptsToLabel(receipts, present, labelledSteers, Date.now(), STEER_WATCH_MS);
    if (due.length === 0) return;
    for (const receipt of due) labelledSteers.add(receipt.steerId);
    // Oldest first, in insertion order, so the ones dropped are long past their window.
    for (const old of labelledSteers) {
      if (labelledSteers.size <= LABELLED_STEERS_KEPT) break;
      labelledSteers.delete(old);
    }
    const hits = due.map((receipt) => receipt.messageId);
    setReceived((prev) => new Set([...prev, ...hits]));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setReceived((prev) => {
        const next = new Set(prev);
        for (const hit of hits) next.delete(hit);
        return next;
      });
    }, STEER_RECEIVED_MS);
    timers.current.add(timer);
  }, [receipts, messages]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
    };
  }, []);
  return received;
}

/**
 * Whether every message on its way to the agent is scrolled out of the log's view.
 *
 * Those rows sit at the log's tail, so a reader who scrolled up has left them behind; the
 * log then pins a pill to its bottom edge instead. Observed rather than computed from
 * scroll offsets, because a row's height changes with wrapping and nothing else here needs
 * to know it.
 *
 * Follows the rendered ELEMENTS, not the ids. A row keeps its id when React replaces its
 * element - a `sending` row becoming the steered row, or the conversation switching drawing -
 * and an observer keyed on ids would go on watching a detached node. So after every render
 * the current elements are looked up (a handful of attribute queries) and the observer is
 * rebuilt only when they differ from the ones it watches.
 */
function useOffscreenInFlight(
  logRef: React.RefObject<HTMLDivElement | null>,
  ids: readonly string[],
): boolean {
  const [offscreen, setOffscreen] = useState(false);
  const watching = useRef<{ observer: IntersectionObserver; rows: Element[] } | null>(null);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Runs after every render on purpose (see above): row elements change without any dep changing. Its one direct setState writes false, which React bails out of once held, so it cannot loop.
  useEffect(() => {
    const root = logRef.current;
    const rows = root
      ? ids
        .map((id) => root.querySelector(`[data-in-flight="${CSS.escape(id)}"]`))
        .filter((row): row is Element => row !== null)
      : [];
    const current = watching.current;
    if (current && current.rows.length === rows.length && current.rows.every((row, i) => row === rows[i])) return;
    current?.observer.disconnect();
    watching.current = null;
    if (!root || rows.length === 0 || typeof IntersectionObserver === "undefined") {
      setOffscreen(false);
      return;
    }
    const visible = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      setOffscreen(visible.size === 0);
    }, { root });
    for (const row of rows) observer.observe(row);
    watching.current = { observer, rows };
  });
  useEffect(() => () => watching.current?.observer.disconnect(), []);
  return offscreen;
}

/** How long a recalled screenshot may wait for the daemon to confirm it before it reads as unavailable. */
const RECALL_CHECK_DEADLINE_MS = 8000;

/**
 * Imperative surface the detail holds so the send shortcut can reach this panel's reply box.
 */
export interface TranscriptHandle {
  /** Focus the reply box, reporting whether one is mounted. */
  /** Focus the reply box at the end of its draft. `report` hears whether the box took the caret. */
  focusReply: (report?: ComposerFocusReport) => boolean;
  /** Scroll to the inline Foreman entry for this episode marker, if it's rendered. */
  scrollToEpisode: (marker: string | null) => void;
  /** Move the conversation reader by an arrow step or a whole visible page. */
  scrollByKeyboard: (direction: -1 | 1, distance: TranscriptScrollDistance) => void;
  /** Open find-in-conversation and focus its box. Reports false when there is no
   *  panel mounted, so the caller can reveal the conversation first. */
  openFind: () => boolean;
  /**
   * Scroll to the task context card, flash its turn and open it. True when a card is drawn, or
   * will be once its text has loaded; false when none is drawn - no shaped turn is loaded, the
   * turn is paged out, or find is highlighting it, which draws the turn whole. A card still
   * waiting on its text is revealed when the text arrives, and if none is drawn then,
   * `onUnavailable` runs instead, so the caller's fallback is never lost.
   */
  revealTaskContext: (onUnavailable?: () => void) => boolean;
}

export type TranscriptScrollDistance = "arrow" | "page";

/** Scroll the transcript by the distance promised by its keyboard gesture. */
export function scrollTranscript(
  element: Pick<HTMLElement, "clientHeight" | "scrollBy">,
  direction: -1 | 1,
  distance: TranscriptScrollDistance,
): void {
  const top = distance === "page"
    ? element.clientHeight
    : Math.max(80, element.clientHeight * 0.18);
  element.scrollBy({ top: direction * top });
}

/**
 * What the fleet-wide find chord can do to a mounted transcript. Deliberately one
 * verb: find is a surface the panel owns, and App's job is to ask for it, not to
 * hold its query.
 */
export interface TranscriptFindHandle {
  open: () => void;
}

/** What one open find session holds. Closed is the absence of this, not a flag on it. */
interface FindState {
  query: string;
  caseSensitive: boolean;
  scope: FindScope;
  /** Index into the SCOPED hits, or -1 when nothing matches. */
  index: number;
}

const FIND_INITIAL: FindState = { query: "", caseSensitive: false, scope: "all", index: 0 };

/**
 * A session detail's live conversation. Opens a dedicated SSE stream to the
 * session's transcript (the server tails the JSONL file), renders the turns, and
 * offers an inline reply that types straight into the agent's prompt. Images can
 * be dropped or pasted onto the reply box; they upload as they land and ride along
 * as paths. Closing the panel closes the stream, so the server stops tailing.
 */
/** Shared composer Send / Queue / Uploading button so all three states render and test directly. */
export function ComposerSendButton({
  canSend,
  dialogOpen,
  sending,
  uploading,
  paused,
  onSend,
}: {
  canSend: boolean;
  dialogOpen: boolean;
  sending: boolean;
  uploading: boolean;
  paused: boolean;
  onSend: () => void;
}): React.JSX.Element {
  return (
    <Tooltip
      label={
        !canSend
          ? COMPOSER_UNAVAILABLE_TEXT["no-pane"]
          : dialogOpen
            ? "Answer the prompt above first"
            : uploading
              ? "Waiting for the attachments to finish uploading"
              : paused
                ? "Queue this reply - it is delivered when the session resumes (Enter)"
                : "Send this reply to the agent's prompt (Enter)"
      }
    >
      <button
        className={`btn btn-send${paused ? " is-queue" : ""}${uploading ? " is-uploading" : ""}`}
        disabled={!canSend || dialogOpen || sending || uploading}
        onClick={onSend}
      >
        {/* A paused session holds what you send in its queue, so the button says what
            pressing it will actually do. Normal Send keeps its visually-hidden label
            beside the upward send arrow so role/text queries still read "Send". */}
        <Icon icon={ArrowUp} size="sm" />
        <span className="send-label">
          {uploading ? "Uploading…" : paused ? "Queue" : "Send"}
        </span>
      </button>
    </Tooltip>
  );
}

export function TranscriptPanel({
  session,
  canSend,
  dialogOpen = false,
  episodes = [],
  reviews = [],
  reviewHistory,
  reports = [],
  reportControls,
  onAnswerQuestion,
  onReplyBox,
  onOpenFile,
  onCommentInFiles,
  onViewInFiles,
  onOpenFilePath,
  files,
  registerFind,
  resetNonce = 0,
  compact,
  ref,
}: {
  /**
   * The whole session, not an id and an agent.
   *
   * It was those two fields until the launchers landed above the log, which need the
   * checkout, the runtime, the pane handles and the conversation id to decide what they
   * can do. Both call sites already hold the session, so passing it whole is fewer props
   * rather than more - and it keeps this panel from growing one prop per new fact the
   * toolbar learns to read.
   */
  session: Session;
  canSend: boolean;
  /**
   * Embedded chrome, for a panel that lives inside another surface (the Copilot console): the
   * chat rendering whatever view the session would otherwise open in, so no terminal titlebar or
   * status line, no Observed activity rail beside the log, and `placeholder` in the reply box.
   * Absent everywhere else, which keeps every session view exactly as it was.
   */
  compact?: { placeholder: string };
  /**
   * Whether the session is parked on an option menu right now.
   *
   * Typing is CLOSED while one is up, and this is a correctness guard rather than a
   * nicety: a dialog swallows pasted text entirely - nothing is focused to receive it -
   * and the Enter that follows confirms whichever row was already highlighted. So a reply
   * sent at a menu doesn't fail, it silently answers a question with the default and
   * attributes it to the human (see `pane-dialog.ts`). The rows are offered as buttons
   * just above this box; that is the only safe way to answer one.
   */
  dialogOpen?: boolean;
  /**
   * Foreman's decisions on this session, interleaved into the log by timestamp.
   *
   * They arrive as a prop rather than being fetched here because they are not part of
   * the transcript: the JSONL knows nothing about them, and the SSE stream this panel
   * opens would have no way to carry them. The owner fetches them and re-renders when
   * the note moves.
   */
  episodes?: ForemanEpisode[];
  /**
   * The human's answers to this session's reviews, interleaved into the log by the time
   * they were GIVEN.
   *
   * A prop for the same reason the episodes are: they are not in the transcript and the SSE
   * stream this panel opens could not carry them. A review's answer travels to the agent as
   * an MCP tool result, which every harness parser drops as machine noise - so without this
   * the log shows the agent's question as a grey tool chip and then nothing at all where the
   * decision was made. The owner supplies them (`useTimelineReviews`) and re-renders when
   * one is answered.
   */
  reviews?: ReviewItem[];
  /**
   * Whether the review history behind `reviews` has loaded, and the reviews a runtime-transfer
   * predecessor asked (`useTimelineReviews`). Read only to draw delivered answers: while the
   * history is loading, an answer whose review is not in hand is drawn as loading, not as gone.
   */
  reviewHistory?: ReviewHistory;
  /**
   * Every report this session posted, every version, each
   * drawn where it was posted (`useSessionReports`).
   */
  reports?: ReportItem[];
  /** Opening an entry and marking it read. Without them report entries are not drawn. */
  reportControls?: ReportEntryControls;
  /**
   * Open the card that answers one of this session's open questions, from its Asked entry, given
   * that question's review id. Without it an open Asked entry has no Answer button.
   */
  onAnswerQuestion?: (reviewId: string) => void;
  /**
   * Bumped whenever this session is reset. The reply box is uncontrolled - its text
   * lives in the draft map, re-read only on mount - so a reset that clears the draft
   * wouldn't empty a box that's open on screen. Keying the textarea on this remounts
   * it, re-hydrating from the (now-empty) draft, so reset visibly clears the reply the
   * same way it clears the queue.
   */
  resetNonce?: number;
  /**
   * Whether this panel is currently rendering a reply box, reported as it mounts and
   * unmounts. The card's send box may only be open when there is none, and whether
   * there is one is this panel's fact alone.
   */
  onReplyBox?: (present: boolean) => void;
  /** Claim links that resolve to a file in this transcript's session checkout. */
  onOpenFile?: WorkspaceLinkHandler;
  /** Open one presented artifact in Files with comment mode armed. */
  onCommentInFiles?: (path: string) => void;
  /** Open one presented artifact in Files, in Preview, with nothing armed. */
  onViewInFiles?: (path: string) => void;
  /**
   * Open one exact checkout path in Files. Its one caller here is the task context review's Open
   * file, which asks for a read-only open (`options.readOnly`).
   */
  onOpenFilePath?: (path: string, options?: FileSelectOptions) => void;
  /**
   * The session files store, for the checkout listing that decides which bare paths in
   * the prose are real files. Only ever read through `useWorkspacePaths` below - this
   * panel does not browse files, it only needs to know which words name one.
   */
  files?: SessionFilesController;
  registerFind?: (id: string, handle: TranscriptFindHandle | null) => void;
  ref?: React.Ref<TranscriptHandle>;
}): React.JSX.Element {
  // The body below was written against these two names and still is; only the PROP changed.
  const sessionId = session.id;
  const voiceHint = useVoiceComposerHint(sessionId);
  const voiceHintId = useId();
  const agent = session.agent;
  const { bindings } = useKeybindings();
  const sendChord = formatChord(bindings.send);
  const expandChord = bindings.composerEditor;
  // ConsoleDetail builds `onOpenFile` as a fresh closure every render, and `Markdown` is
  // memoized on its props, including
  // this one, because it must be: a skipped render leaves the rendered anchors calling
  // the previous closure, which carries App's active layout and sessions. Handing the same
  // wrapper down every time makes that comparison true HONESTLY, so the turns below stay
  // memoized through every SSE frame while a click still reaches the newest handler.
  const openFileRef = useRef(onOpenFile);
  openFileRef.current = onOpenFile;
  const openFile = useCallback<WorkspaceLinkHandler>(
    (href, probe) => openFileRef.current?.(href, probe) ?? false,
    [],
  );
  const linkHandler = onOpenFile ? openFile : undefined;
  const commentInFilesRef = useRef(onCommentInFiles);
  commentInFilesRef.current = onCommentInFiles;
  const commentInFiles = useCallback(
    (path: string) => commentInFilesRef.current?.(path),
    [],
  );
  const commentHandler = onCommentInFiles ? commentInFiles : undefined;
  // Held through a ref for `openFile`'s reason: the turn list is memoised on its handlers, and
  // a fresh closure per render would rebuild every row whenever the detail re-rendered.
  const viewInFilesRef = useRef(onViewInFiles);
  viewInFilesRef.current = onViewInFiles;
  const viewInFiles = useCallback(
    (path: string) => viewInFilesRef.current?.(path),
    [],
  );
  const viewHandler = onViewInFiles ? viewInFiles : undefined;
  // The same ref-held shape for the review's Open file, so a new closure per render never rebuilds the turn list.
  const openFilePathRef = useRef(onOpenFilePath);
  openFilePathRef.current = onOpenFilePath;
  const openFilePath = useCallback(
    (path: string, options?: FileSelectOptions) => openFilePathRef.current?.(path, options),
    [],
  );
  const openFilePathHandler = onOpenFilePath ? openFilePath : undefined;
  // Hydrated from the history map rather than starting empty, so re-opening a session
  // you had scrolled back through shows that scroll-back immediately instead of blanking
  // to the stream's tail and making you find your place again.
  const [durableMessages, setMessages] = useState<TranscriptMessage[]>(() =>
    flattenHistory(readHistory(sessionId)),
  );
  const [live, setLive] = useState<{ sessionId: string; turn: TranscriptMessage } | null>(null);
  const messages = useMemo(() => live?.sessionId === sessionId && !durableMessages.some((m) => m.id === live.turn.id)
    ? [...durableMessages, live.turn] : durableMessages, [durableMessages, live, sessionId]);
  // Only a session with a checkout and a handler that can open one has any use for the
  // listing; without both, a path in the prose stays the text the agent typed. Keyed on the
  // newest message once the session is between turns, so a file written while you watch
  // links in the turn that names it - even when the turn was too quick to be seen working.
  // Mid-turn it is keyed on a turn presenting a page the listing lacks, because a turn that
  // presents mock-ups and then blocks on `request_input` stays working for as long as the
  // operator is deciding between them.
  const working = session.state === "working";
  const presenting = useMemo(
    () => (working ? unlistedArtifactTurn(messages, files?.pathIndex?.[sessionId] ?? null) : null),
    [files?.pathIndex, messages, sessionId, working],
  );
  const filePaths = useWorkspacePaths(
    files,
    sessionId,
    Boolean(session.cwd && onOpenFile),
    working ? null : (messages.at(-1)?.id ?? ""),
    presenting,
  );
  const [canLoadOlder, setCanLoadOlder] = useState(() => backAnchor(readHistory(sessionId)) !== null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const retrySpokenPage = useRef<((end: number) => void) | null>(null);
  const voiceHistoryRestore = useRef<{ to: number; askedFrom: number | null } | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [status, setStatus] = useState<"connecting" | "live" | "unavailable">("connecting");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ text: string; ok: boolean } | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  /**
   * Find-in-conversation. `null` is closed, and closed means the rail is not mounted
   * at all - see `ConversationFind` for why that is the invariant rather than a
   * detail. The query survives a close/reopen the way a browser's find does.
   */
  const [find, setFind] = useState<FindState | null>(null);
  /**
   * The narrow layout's Observed-activity disclosure. Closed by default because the
   * rail is ambient rather than asked for: a narrow card's height belongs to the
   * transcript until the reader chooses otherwise. Wide layouts ignore this - the
   * stylesheet shows the list and hides the toggle above the container breakpoint.
   */
  const [activityOpen, setActivityOpen] = useState(false);
  /** A per-machine preference rather than local state, so one fold holds for every session. */
  const railCollapsed = useUiConfig().conversationRailCollapsed;
  /**
   * The conversation half of the background sub-agent treatment the operator chose: the
   * Background agents tray above the reply box (Nested sub-cards), or the rail's Agents tab
   * (Chip and popover). The tab is offered only while there are agents to list, like the tray.
   */
  const agentsChip = useDisplayChoice("backgroundAgentsStyle") === "chip";
  // The console's pause controls the operator chose; this panel draws the composer's.
  const pauseControls = usePauseConsoleControls();
  const railAgents = agentsChip && hasSubagents(session.subagents) ? session.subagents : null;
  /**
   * Which of the secondary rail's tabs is up. Held HERE rather than in the rail so
   * it survives find: find unmounts the rail entirely while it owns the column, and a
   * reader who was working through their own messages should get that list back when
   * they close it, not be silently returned to Activity. `useRailTab` also leaves Agents
   * for good once it stops being offered, so its coming back does not pull the rail off
   * Activity.
   */
  const [railTab, setRailTab] = useRailTab(railAgents !== null);
  /**
   * The turn the "Yours" rail last jumped to.
   *
   * The nonce is what makes clicking the SAME row twice work: keyed on the id alone the
   * state would be unchanged, so the effects below would not re-run and the second click
   * would do nothing at all for a reader who had scrolled away since the first. With it,
   * the log re-centres on the turn and the flash's timer starts again.
   */
  const [jump, setJump] = useState<{ id: string; nonce: number } | null>(null);
  /**
   * The turn currently flashing, cleared on a timer.
   *
   * The two ends of a jump are deliberately different: the RAIL row stays marked, because
   * "which message am I reading?" stays true, while the TURN only flashes, because the
   * log is a conversation and a turn wearing a permanent ring would read as a state the
   * message is in rather than as somewhere the reader was just taken.
   */
  const [flashedTurnId, setFlashedTurnId] = useState<string | null>(null);
  const turnFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * The background agent whose launch is being looked for, and the call id that launched it.
   *
   * `toolUseId` is null while the daemon is still being asked which call the transcript file
   * records for an agent its source did not name (`fetchSubagentLaunch`). A launch can be
   * older than the loaded window, so finding it may then take several pages; `launchStep`
   * decides each step. The nonce tells a reply apart from a later click on the same agent.
   */
  const [launchSearch, setLaunchSearch] = useState<{ agentId: string; toolUseId: string | null; nonce: number } | null>(
    null,
  );
  /**
   * The back anchor (byte offset) the current search last asked for an older page from, or
   * null before it has asked. A page that lands without moving the anchor means paging has
   * stopped advancing, which is the one thing that ends a search short of the start - a page
   * that moves it while adding no turn is progress (`pagingStalled`).
   */
  const launchAskedAt = useRef<number | null>(null);
  /** The search and the session as of this render, for a daemon reply to check it still applies. */
  const launchSearchRef = useRef(launchSearch);
  launchSearchRef.current = launchSearch;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  /** Searches that ended without a turn, by agent id, so their row can say so. Cleared by a retry. */
  const [launchMisses, setLaunchMisses] = useState<ReadonlyMap<string, LaunchSearch>>(() => new Map());
  /**
   * The session the launch-search state above belongs to. Today's hosts remount this panel
   * per session, but the panel itself follows a `sessionId` change (its stream and paging
   * reset on one), so a search started for one session must not run against the next: it
   * would page through the new transcript for the old session's call id. Reset during
   * render, not in an effect, so no effect of the new session ever sees the old search.
   */
  const [launchSession, setLaunchSession] = useState(sessionId);
  if (launchSession !== sessionId) {
    setLaunchSession(sessionId);
    setLaunchSearch(null);
    setLaunchMisses(new Map());
    launchAskedAt.current = null;
  }
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Why the reply box would refuse the caret now, for a voice focus that lands on it.
  const blockedRef = useRef("");
  blockedRef.current = !canSend ? composerUnavailableSentence(messageBlockReason(session) ?? "no-pane")
    : dialogOpen ? composerUnavailableSentence("menu") : "It did not take the cursor.";
  const composerActivity = useComposerActivity(sessionId);
  /**
   * WHY this session cannot be replied to, when it cannot: the reason behind `canSend`.
   *
   * Read off the session rather than taken as a prop, because `canSend` is the boolean every
   * host already computes from the same fact (`canMessage`) and threading a second prop
   * beside it would let a host pass a reason that disagrees with its own gate. Null on every
   * session that can be replied to, which is the overwhelmingly common case.
   */
  const block = messageBlockReason(session);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const atBottom = useRef(true);
  const historyEpoch = useRef(0);
  /**
   * Scroll height captured just before a page of older turns is spliced in above the
   * reader, so the layout effect below can put back what prepending pushed down.
   * Null when no restore is pending.
   */
  const pendingRestore = useRef<number | null>(null);
  /**
   * The full-size editor's seed text, or null while it is closed. The TEXT rather than a
   * boolean, captured when the chord is pressed: the reply box is uncontrolled, so "what is
   * in it" is a DOM read, and the dialog must not open on a value the box no longer has.
   */
  const [composerEditorText, setComposerEditorText] = useState<string | null>(null);
  const imageMode = imageInputFor(session.agent, session.runtime);
  const drop = useImageDrop({
    attachments,
    onChange: setAttachments,
    disabled: !canSend,
    // The daemon refuses a message naming more images than this, so stop at the cap on the chip.
    ...(imageMode === "blocks" && { maxAttachments: MAX_INJECT_IMAGES }),
    refusal: imageRefusalFor(imageMode),
    onRefused: (reason) => showFlash({ text: reason, ok: false }, 5000),
  });

  // The reply box is deliberately NOT conditioned on the transcript. Replying needs a
  // pane to paste into (`canSend`) and nothing else - the transcript is how you READ a
  // session, not how you write to it. An auto-discovered session whose JSONL we can't
  // resolve is exactly the one you most want to answer from here, and gating the box on
  // the stream left it with only the action bar's cramped fallback input, which can't
  // take newlines or images. So: mounted panel, reply box - reported as such.
  const notifyRef = useRef(onReplyBox);
  notifyRef.current = onReplyBox;

  /**
   * The conversation as a person should READ it, derived from `messages` and never stored.
   *
   * Everything below this line is a display consumer and takes this array; everything that
   * touches the transcript as a FILE - the SSE merge, the history cache, `loadOlder`, and
   * the byte offsets both of those carry - keeps taking `messages`. Paging anchors describe
   * native transcript bytes, so a projection that reached them would couple resume
   * correctness to how many rows happen to be visible.
   *
   * Today this substitutes the human task request for a Mission Control launch contract.
   * See `projectLaunchPresentation` for why that has to happen exactly once, here, rather
   * than inside the turn component. It also draws once a steer the agent recorded twice
   * (`collapseSteerEchoes`).
   */
  const voiceEnabled = useFeatureFlag("voice");
  const visible = useMemo(() => collapseSteerEchoes(projectLaunchPresentation(messages, voiceEnabled)).map(message => {
    if (message.verifiedReplyReceipt) {
      const final = parseWrittenReply(message.text);
      if (final?.receipt === message.verifiedReplyReceipt) return { ...message, text: final.answer };
    }
    // A confirmed delivery, or one still awaiting its record: either way the line is Mission
    // Control's own, so the operator never sees it, not even for the first draw.
    const requestId = message.verifiedRequestId ?? message.pendingRequestId;
    if (requestId && !message.presentation) {
      return { ...message, text: withoutRequestLine(message.text, requestId) };
    }
    return message;
  }), [messages, voiceEnabled]);
  /**
   * The turn that carried this session's task context section, drawn with a collapsed card
   * (`ShapingTurnCard`). Chosen over the projection, never the native messages, so the turn it
   * names and the text a handover is cut from are the ones the log draws and find searches.
   */
  const deliveredShaping = useDeliveredShaping(session);
  // Bumped by `revealTaskContext`; the card opens when it sees a value it did not mount with.
  const [revealNonce, setRevealNonce] = useState(0);
  const shapedTurn = useMemo(() => {
    const turn = shapedTurnFor(visible, deliveredShaping);
    return turn ? { ...turn, reveal: revealNonce } : null;
  }, [visible, deliveredShaping, revealNonce]);
  // What the handle reads, because it is built once and must see the draw it is called after.
  // The launch the card is for: a reveal is asked for one launch's card, never for whichever comes next.
  const launchKey = deliveredShaping ? shapingRevealKey(deliveredShaping.record, deliveredShaping.taskId) : null;
  const shapedRef = useRef({ turn: shapedTurn, loading: deliveredShaping?.delivered.kind === "loading", launchKey });
  shapedRef.current = { turn: shapedTurn, loading: deliveredShaping?.delivered.kind === "loading", launchKey };
  const pendingReveal = useRef<{ launchKey: string; onUnavailable?: () => void } | null>(null);
  /**
   * The conversation as rows, computed once and shared by the renderer and the
   * search. Both MUST walk the same list: hits are addressed by row id and offset,
   * so a search over a differently-folded list would highlight the wrong span.
   */
  const dismissed = useContext(AttentionDismissalsContext);
  const rows = mergeConversation(
    transcriptRows(visible),
    episodes,
    reviews,
    session.pendingTurns,
    reviewHistory,
    reportControls ? reports : [],
    dismissed,
  );
  // Report rows exist only when the controls do (above), so the entries below are always drawn
  // with real callbacks: a missing one is a wiring error to surface, never a card that does nothing.
  const entryControls = reportControls as ReportEntryControls;
  const agentLabel = AGENT_IDENTITY[agent].speaker;
  /**
   * What the turn currently arriving is doing, or null when nothing is arriving.
   *
   * The log's rows are the record - turns that were written and read back out of a
   * transcript file. This one line is not in that record and never will be: it is the
   * agent's own report of the step it is on, and the next real turn overwrites it. That
   * is exactly why it belongs at the tail rather than in a band above the pane, and why
   * it is drawn as provisional rather than as another turn.
   *
   * It is NOT the "Observed activity" rail beside this log. That rail is derived from
   * `messages` and lists invocations the transcript recorded, claiming nothing about
   * whether any of them is still running; this is the live report and claims exactly
   * that, for one step, from the session rather than from the log.
   */
  const inProgress = liveActivity(session);
  /**
   * The opt-in working marks (Display > Working indicator), both gated on `inProgress` so
   * neither can say "working" once the row itself has gone. The row's clock is not among
   * them: it is part of the row. `turnStartedAt` is its origin, read from `messages` rather
   * than `visible` because the launch projection rewrites text, and only the native
   * record's timestamp is the moment the prompt was sent.
   */
  const shown = useDisplayItems();
  const workingPinned = inProgress !== null && shown("workingPinned");
  const workingProgressBar = inProgress !== null && shown("workingProgressBar");
  const turnStartedAt = inProgress === null ? null : currentTurnStartedAt(messages);
  /**
   * Which rendering this conversation is drawn in - the shipped chat log, or the Native
   * PTY terminal stream. One resolved answer, from one module: this session's own
   * override if it has one, the daemon-stored default otherwise.
   *
   * It changes only the DRAWING. Everything below this line - the stream, the paging, the
   * find state, the pending turns, the composer's draft and attachments - is shared, and
   * that is the whole design: a second conversation implementation is how the two would
   * drift apart on the next fix that only landed in one of them.
   */
  const { view: chosenView } = useSessionConversationView(sessionId);
  // Embedded, the conversation is always the chat log: a terminal frame inside a console is
  // chrome on chrome, and its titlebar names a session the console already names.
  const view = compact ? "chat" : chosenView;
  const terminal = view === "terminal";
  const replyPrompt = compact
    ? compact.placeholder
    : terminal
      ? "Send the next instruction to this process…"
      : "Reply to this session…  (Enter to send, Shift+Enter for newline, drop or paste images)";
  const composerVoiceHint = canSend && !dialogOpen ? voiceHint : null;
  // The prompt's `~/leaf`, not the whole checkout: a worktree path is 60 characters of
  // pool bookkeeping and the strip directly above already prints it in full. `promptPath`
  // owns the whole displayed string, prefix included - see its note on why a leaf plus a
  // renderer that adds `~/` is the wrong split.
  const promptCwd = promptPath(session.cwd);

  // Derived, never stored. A streamed turn arriving re-runs the search, which is what
  // keeps the count honest as the conversation grows underneath an open find.
  // Searched with the text the CURRENT rendering puts on screen. The terminal record
  // shows a call's literal input where a chat chip shows the capped summary, so the two
  // renderings have different visible text for the same call - and this module's whole
  // contract is that what is counted is what can be seen.
  const allHits = find
    ? collectHits(
        rows,
        find.query,
        { caseSensitive: find.caseSensitive },
        agentLabel,
        terminal ? toolLineText : toolSearchText,
      )
    : [];
  const hits = find ? hitsInScope(allHits, find.scope) : [];
  // Clamped on read rather than stored clamped: the hit list changes shape as the
  // query, the scope, and the transcript itself move, and a stored index that outlived
  // its list is how a "current" ring ends up pointing at nothing.
  const hitIndex = hits.length === 0 ? -1 : Math.min(find?.index ?? 0, hits.length - 1);
  const current: FindHit | null = hitIndex < 0 ? null : (hits[hitIndex] ?? null);
  const currentKey = current?.key ?? null;

  // Bring the current match into view. Instant, not smooth: a browser's find does not
  // animate, and stepping quickly through matches with Enter outruns a 250ms animation
  // so the view lands somewhere between two hits.
  useEffect(() => {
    if (!currentKey) return;
    const el = logRef.current?.querySelector(`[data-find-key="${CSS.escape(currentKey)}"]`);
    el?.scrollIntoView({ block: "center" });
  }, [currentKey]);

  /**
   * Bring a turn the rail selected into view.
   *
   * Queried out of the DOM rather than held in a ref map, for the reason the episode
   * jump already gives: the target may not be mounted. Both conversation renderings tag
   * their turn roots with `data-turn-id`, so this one effect serves the chat log and the
   * terminal rendering without knowing which is up.
   *
   * `block: "center"` and instant, matching find's jump: the reader asked to land on a
   * message and read what surrounds it, which is the entire point of indexing rather
   * than filtering. A passive effect, not a layout one, so it runs AFTER the tail-follow
   * layout effect and wins the tick they both fire on - the same ordering find relies on.
   */
  useEffect(() => {
    if (!jump) return;
    const log = logRef.current;
    const target = turnElement(log, jump.id);
    if (!log || !target) return;
    target.scrollIntoView({ block: "center" });
    // Say where the reader now is at once, not when the scroll event arrives a frame later.
    // A session upsert landing in between - background agents send them steadily - re-runs
    // the tail-follow layout effect, which would read the stale "at the bottom" and snap the
    // log straight back down past the turn the reader just asked to see.
    atBottom.current = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  }, [jump, terminal]);

  /**
   * Take the reader to the task context card and open it. The card is looked up in the DOM, as
   * the jump above does for any turn, because "drawn" is a fact about what is on screen: the turn
   * may be paged out, or drawn whole and literal while find highlights it.
   */
  const revealCard = useCallback((): boolean => {
    const turn = shapedRef.current.turn;
    if (!turn || !turnElement(logRef.current, turn.id)?.querySelector(".task-context-turn")) return false;
    setJump((j) => ({ id: turn.id, nonce: (j?.nonce ?? 0) + 1 }));
    setRevealNonce((n) => n + 1);
    return true;
  }, []);
  // A reveal that arrived while the card's text was loading runs once it has loaded.
  useEffect(() => {
    const pending = pendingReveal.current;
    if (!pending) return;
    const action = pendingRevealAction(pending.launchKey, launchKey, deliveredShaping?.delivered.kind === "loading");
    if (action === "wait") return;
    pendingReveal.current = null;
    if (action === "run" && !revealCard()) pending.onUnavailable?.();
  }, [deliveredShaping, launchKey, shapedTurn, revealCard]);

  /**
   * Flash the turn that was jumped to, then let it settle back into the conversation.
   *
   * Separate from the scroll above so that switching rendering mid-read re-centres the
   * turn without re-flashing it: the reader did not ask to be taken anywhere the second
   * time. The timer is cleared and restarted per jump, so a run of quick clicks leaves
   * exactly one turn flashing rather than several fading at once.
   *
   * The rewind is what makes a SECOND click on the same row flash again. Setting the id
   * it already holds is a state update React bails on, so the class never leaves the DOM
   * and the CSS animation - which only replays when the class is removed and re-added -
   * would sit at its faded end state while the timer quietly extended. Rewinding the
   * running animation instead restarts the ring without a re-render, without the class
   * flicker a clear-then-set would cost, and without remounting the turn. It finds
   * nothing on a first click, which is correct: there is no animation yet, and applying
   * the class below starts one.
   */
  useEffect(() => {
    if (!jump) return;
    const el = turnElement(logRef.current, jump.id);
    for (const animation of el?.getAnimations() ?? []) animation.currentTime = 0;
    setFlashedTurnId(jump.id);
    if (turnFlashTimer.current) clearTimeout(turnFlashTimer.current);
    turnFlashTimer.current = setTimeout(() => {
      turnFlashTimer.current = null;
      setFlashedTurnId(null);
    }, TURN_FLASH_MS);
  }, [jump]);

  useEffect(
    () => () => {
      if (turnFlashTimer.current) clearTimeout(turnFlashTimer.current);
    },
    [],
  );

  // Registered the same way the launchers are: App holds a per-session map and reaches
  // the mounted panel through it. Deregistering on unmount is what stops the chord from
  // opening find on a card that has since collapsed.
  const registerFindRef = useRef(registerFind);
  registerFindRef.current = registerFind;
  useEffect(() => {
    const reg = registerFindRef.current;
    if (!reg) return;
    reg(sessionId, { open: () => setFind((f) => f ?? FIND_INITIAL) });
    return () => reg(sessionId, null);
  }, [sessionId]);

  function closeFind(): void {
    setFind(null);
    // Hand the keyboard back to the grid rather than leaving focus on a box that no
    // longer exists.
    logRef.current?.focus?.();
  }

  function stepFind(direction: 1 | -1): void {
    setFind((f) => (f ? { ...f, index: stepIndex(hits.length, hitIndex, direction) } : f));
  }

  function showFlash(next: { text: string; ok: boolean }, duration: number): void {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlash(next);
    flashTimer.current = setTimeout(() => {
      flashTimer.current = null;
      setFlash(null);
    }, duration);
  }

  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );
  useEffect(() => {
    notifyRef.current?.(true);
    // Retract on unmount without depending on the callback identity - a card whose
    // transcript has gone owns its send box again.
    return () => notifyRef.current?.(false);
  }, []);

  // The panel deliberately never takes focus on its own (see below), but the send
  // shortcut is an explicit "I want to type now" - so it gets a way in. Reported as a
  // boolean rather than assumed: the detail may have another tab mounted and must know
  // whether to fall back to its own send box.
  useImperativeHandle(ref, () => ({
    focusReply: (report) => {
      const el = inputRef.current;
      if (!el) return false;
      el.focus();
      // Land at the end of a re-hydrated draft, where you'd resume typing - not at
      // whatever offset the last mount happened to leave behind.
      const end = el.value.length;
      el.setSelectionRange(end, end);
      // A disabled box takes no focus: only the caret really being there counts.
      if (report) report(el.ownerDocument.activeElement === el ? { result: "focused" }
        : { result: "box-unavailable", reason: blockedRef.current });
      return true;
    },
    scrollToEpisode: (marker) => {
      if (!marker) return;
      // Queried out of the DOM rather than tracked in a ref map, because the target
      // may not be mounted: the episode list and the transcript load independently,
      // and the strip is clickable before either has settled. A missing node is a
      // no-op, which is the right outcome for "scroll to something not on screen".
      const el = logRef.current?.querySelector(`[data-episode-marker="${CSS.escape(marker)}"]`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
    },
    scrollByKeyboard: (direction, distance) => {
      const el = logRef.current;
      if (!el) return;
      scrollTranscript(el, direction, distance);
    },
    openFind: () => {
      // Reopening keeps the last query, like a browser - `ConversationFind` selects it
      // on mount so typing replaces it.
      setFind((f) => f ?? FIND_INITIAL);
      return true;
    },
    revealTaskContext: (onUnavailable) => {
      if (revealCard()) return true;
      if (!shapedRef.current.loading || !shapedRef.current.launchKey) return false;
      pendingReveal.current = { launchKey: shapedRef.current.launchKey, onUnavailable };
      return true;
    },
  }), [revealCard]);

  // The reply's attachments are the panel's own, and unlike the TEXT beside them they
  // do not survive a collapse - so their thumbnails are ours to release. Read through
  // a ref because the cleanup runs once, at unmount, and must see the list as it ended
  // - not as it was on the render that armed it.
  //
  // The asymmetry is deliberate, not an oversight to tidy up later. Parking these in
  // the draft map would strand any drop still uploading when the card closed: the
  // upload's callback patches its row through THIS mount's `setAttachments`, so the
  // path would land nowhere and the chip would re-hydrate stuck on "uploading"
  // forever, wedging the Send button that waits on it. Persisting them means hoisting
  // the uploads out of this component first (what DispatchLayer does for its draft).
  // Losing a chip is at least visible: the strip is plainly empty, which is a far
  // better failure than a prompt that cites an image the agent never got.
  const attachRef = useRef(attachments);
  attachRef.current = attachments;
  useEffect(() => () => revokeAttachments(attachRef.current), []);

  // A reset discards the task, so the reply's pending images go with its text: the
  // textarea's remount drops the words, this drops the chips (and frees their previews).
  // Read through the ref so it sees the list as it stands at reset, and depend on the
  // nonce alone so an ordinary drop can't wipe itself. On the first mount the list is
  // empty, so both calls no-op.
  useEffect(() => {
    revokeAttachments(attachRef.current);
    setAttachments([]);
  }, [resetNonce]);

  useEffect(() => {
    historyEpoch.current += 1;
    // Show whatever this session already has while the stream connects, instead of
    // clearing to "Loading…" and throwing away scroll-back the map still holds.
    const held = readHistory(sessionId);
    let refreshFrom = held && (held.spokenDeferred || (voiceEnabled && held.voiceRefreshFrom !== undefined)) ? markVoiceRefresh(held) : undefined;
    if (held && !voiceEnabled) markVoiceRefresh(held);
    setMessages(flattenHistory(held));
    setCanLoadOlder(backAnchor(held) !== null);
    voiceHistoryRestore.current = null;
    setLoadingOlder(false);
    setOlderError(null);
    setStatus("connecting");
    setNote("");
    // The reconnect is OURS, not the browser's.
    //
    // `EventSource` retries the URL it was constructed with, which would pin `?from=` to
    // whatever offset this mount started at - so a reconnect an hour in would ask the
    // server to replay an hour of turns it already has. Reconnecting by hand is what lets
    // each attempt carry the offset the reader has actually reached, which is the whole
    // point of resuming: the anchor never moves, so the pages scrolled back to survive.
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let delay = RECONNECT_MIN_MS;
    let closed = false;

    let proofRetry: ReturnType<typeof setTimeout> | undefined;
    let proofDelay = RECONNECT_MIN_MS;
    const proofAbort = new AbortController();
    const retryDisclosure = (end: number) => {
      const heldPage = readHistory(sessionId);
      if (!heldPage || closed) return;
      heldPage.spokenDeferred = true;
      if (proofRetry !== undefined) return;
      // Probe in the background. The existing stream keeps advancing while proof is
      // unavailable. Once readable, reseed and restore the full range the operator held.
      proofRetry = setTimeout(async () => {
        const probe = await fetchTranscriptBefore(sessionId, end, proofAbort.signal);
        proofRetry = undefined;
        if (closed) return;
        if (!probe.ok || probe.spokenDeferred) {
          retryDisclosure(end);
          return;
        }
        const history = readHistory(sessionId);
        if (!history?.spokenDeferred) return;
        refreshFrom = markVoiceRefresh(history);
        historyEpoch.current += 1;
        setLoadingOlder(false);
        if (retry) clearTimeout(retry);
        es?.close();
        connect();
      }, proofDelay);
      proofDelay = Math.min(proofDelay * 2, RECONNECT_MAX_MS);
    };
    retrySpokenPage.current = retryDisclosure;

    const connect = (): void => {
      if (closed) return;
      // A byte resume only returns new turns. Refresh the held range to acquire spoken attribution.
      const cached = readHistory(sessionId);
      if (cached?.spokenDeferred) refreshFrom = markVoiceRefresh(cached);
      const from = refreshFrom === undefined ? resumeAnchor(sessionId) : null;
      const base = `/api/sessions/${encodeURIComponent(sessionId)}/transcript/stream`;
      const params = new URLSearchParams();
      if (from !== null) {
        params.set("from", String(from));
        const history = readHistory(sessionId);
        if (voiceEnabled && history?.spokenReceipt) params.set("spokenReceipt", history.spokenReceipt);
        if (voiceEnabled && history?.spokenCursor) params.set("spokenCursor", history.spokenCursor);
      }
      es = new EventSource(from === null ? base : `${base}?${params}`);
      es.onopen = () => {
        delay = RECONNECT_MIN_MS;
      };
      es.onmessage = (ev) => {
        if (closed) return;
        let msg: TranscriptStreamMsg;
        try {
          msg = JSON.parse(ev.data) as TranscriptStreamMsg;
        } catch {
          return;
        }
        if (msg.type === "unavailable") setLive(null);
        else if (msg.live !== undefined || msg.type === "init" || msg.type === "resume") {
          setLive(msg.live ? { sessionId, turn: msg.live } : null);
        }
        if (msg.type === "init") {
          // The start-over path: a first connect, or a resume the server refused because
          // the file moved or too much was written to bridge. `seedTail` keeps whatever
          // pages still abut this window and reports what survived.
          const previous = readHistory(sessionId);
          if (msg.refreshSpoken && previous) {
            refreshFrom = markVoiceRefresh(previous);
            historyEpoch.current += 1;
            setLoadingOlder(false);
            setOlderError(null);
          }
          if (refreshFrom !== undefined) dropHistory(sessionId);
          const next = seedTail(sessionId, msg);
          next.spokenReceipt = msg.spokenReceipt;
          next.spokenCursor = msg.spokenCursor;
          if (!voiceEnabled) markVoiceRefresh(next);
          if (refreshFrom !== undefined) {
            next.voiceRefreshFrom = refreshFrom;
            voiceHistoryRestore.current = { to: refreshFrom, askedFrom: null };
            refreshFrom = undefined;
          }
          setMessages(flattenHistory(next));
          setCanLoadOlder(backAnchor(next) !== null);
          setStatus("live");
        } else if (msg.type === "resume") {
          // The reconnect path: the reader keeps every page and the anchor stays put, so
          // only genuinely missed turns arrive. A cache that has since been dropped (a
          // reset, an eviction) leaves nothing to continue, so fall back to seeding.
          const next = resumeTail(sessionId, msg);
          if (next) {
            next.spokenCursor = msg.spokenCursor;
            setMessages(flattenHistory(next));
            setCanLoadOlder(backAnchor(next) !== null);
          } else {
            setMessages((prev) => mergeById(prev, msg.messages));
          }
          setStatus("live");
        } else if (msg.type === "append") {
          const next = appendLive(sessionId, msg.messages, msg.pos);
          if (next) {
            next.spokenCursor = msg.spokenCursor;
            setMessages(flattenHistory(next));
          } else setMessages((prev) => mergeById(prev, msg.messages));
        } else if (msg.type === "unavailable") {
          setStatus("unavailable");
          setNote(msg.reason);
        }
        if (msg.type !== "unavailable" && msg.spokenDeferred) retryDisclosure(msg.pos);
      };
      es.onerror = () => {
        // Close before retrying: left open, the browser starts its own reconnect against
        // the stale URL and we would have two streams on one session.
        es?.close();
        es = null;
        if (closed) return;
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      };
    };
    connect();

    return () => {
      closed = true;
      historyEpoch.current += 1;
      if (retry) clearTimeout(retry);
      clearTimeout(proofRetry);
      proofAbort.abort();
      retrySpokenPage.current = null;
      es?.close();
    };
  }, [resetNonce, sessionId, voiceEnabled]);

  /**
   * Fetch the page above what we hold and splice it in.
   *
   * Guarded on `loadingOlder` because the scroll handler fires continuously while the
   * reader sits at the top: without it one flick would launch a dozen overlapping
   * requests for the same anchor, and the winners would each try to prepend the same
   * range.
   */
  const loadOlder = useCallback(async () => {
    if (loadingOlder) return;
    const anchor = backAnchor(readHistory(sessionId));
    if (anchor === null) {
      setCanLoadOlder(false);
      return;
    }
    setLoadingOlder(true);
    setOlderError(null);
    const requestEpoch = historyEpoch.current;
    const res = await fetchTranscriptBefore(sessionId, anchor);
    if (requestEpoch !== historyEpoch.current) return;
    if (!res.ok) {
      setOlderError(res.error);
      setLoadingOlder(false);
      return;
    }
    // Measured before the state change so the layout effect can hold the reader's place;
    // React commits the taller list before paint, so reading it here is the last chance.
    pendingRestore.current = logRef.current?.scrollHeight ?? null;
    const next = prependPage(sessionId, res);
    if (next) {
      if (res.spokenDeferred) retrySpokenPage.current?.(res.end);
      setMessages(flattenHistory(next));
      setCanLoadOlder(backAnchor(next) !== null);
    } else {
      // The page did not abut what we hold - the file moved under the request. Nothing is
      // spliced, so nothing needs restoring.
      pendingRestore.current = null;
      setCanLoadOlder(backAnchor(readHistory(sessionId)) !== null);
    }
    setLoadingOlder(false);
  }, [loadingOlder, sessionId]);

  // A fresh tail can be shorter than the range the operator already loaded. Reuse ordinary
  // scrollback paging, including its scroll anchoring, cancellation and retry controls.
  useEffect(() => {
    const restore = voiceHistoryRestore.current;
    if (!restore) return;
    const held = readHistory(sessionId);
    if (!held) return;
    const anchor = backAnchor(held);
    if (anchor === null || anchor <= restore.to) {
      if (voiceEnabled) delete held.voiceRefreshFrom;
      voiceHistoryRestore.current = null;
    } else if (!loadingOlder && !olderError && !pagingStalled(restore.askedFrom, anchor, loadingOlder)) {
      restore.askedFrom = anchor;
      void loadOlder();
    }
  }, [voiceEnabled, sessionId, messages, loadingOlder, olderError, loadOlder]);

  /**
   * Run "Jump to launch" one step at a time: jump when the launching turn is loaded, page
   * older turns in while it is not and the transcript has more, and record a miss once the
   * start is reached or a page fails. Re-run by every page that lands, through `visible` and
   * the paging state, so a launch any number of pages back is found without the reader
   * scrolling.
   *
   * Searched in `visible` - the turns the log draws - because the jump below lands on a drawn
   * element; `messages` holds the same calls, but a turn the projection replaced has no row.
   */
  useEffect(() => {
    // Nothing to search for until the daemon has said which call launched the agent.
    if (!launchSearch?.toolUseId) return;
    const step = launchStep(visible, launchSearch.toolUseId, {
      canLoadOlder,
      loadingOlder,
      failed: olderError !== null,
      stalled: pagingStalled(launchAskedAt.current, backAnchor(readHistory(sessionId)), loadingOlder),
    });
    switch (step.kind) {
      case "found":
        setLaunchSearch(null);
        setJump((j) => ({ id: step.turnId, nonce: (j?.nonce ?? 0) + 1 }));
        break;
      case "load":
        launchAskedAt.current = backAnchor(readHistory(sessionId));
        void loadOlder();
        break;
      case "wait":
        break;
      case "miss":
        setLaunchSearch(null);
        setLaunchMisses((prev) => new Map(prev).set(launchSearch.agentId, step.reason));
        break;
      default: {
        const exhaustive: never = step;
        return exhaustive;
      }
    }
  }, [launchSearch, visible, messages, canLoadOlder, loadingOlder, olderError, loadOlder, sessionId]);

  function jumpToLaunch(agent: SubagentEntry): void {
    launchAskedAt.current = null;
    // A failure from before this search is not this search's failure.
    setOlderError(null);
    setLaunchMisses((prev) => {
      if (!prev.has(agent.id)) return prev;
      const next = new Map(prev);
      next.delete(agent.id);
      return next;
    });
    const nonce = (launchSearch?.nonce ?? 0) + 1;
    setLaunchSearch({ agentId: agent.id, toolUseId: agent.launchTurnId, nonce });
    if (agent.launchTurnId) return;
    // The source named no launching call: ask which call the transcript file records as
    // launching this agent, then search for it like any other. A reply that arrives after
    // another click, or after this panel moved to another session, is dropped.
    const asked = sessionId;
    void fetchSubagentLaunch(sessionId, agent.id).then((res) => {
      const current = launchSearchRef.current;
      if (asked !== sessionIdRef.current || current?.nonce !== nonce || current.agentId !== agent.id) return;
      if (res.ok && res.toolUseId) {
        setLaunchSearch({ ...current, toolUseId: res.toolUseId });
        return;
      }
      setLaunchSearch(null);
      setLaunchMisses((prev) => new Map(prev).set(agent.id, res.ok ? "missing" : "error"));
    });
  }

  /** What each tray row's link says: a search under way, or one that ended without a turn. */
  const launches: ReadonlyMap<string, LaunchSearch> = launchSearch
    ? new Map(launchMisses).set(launchSearch.agentId, "searching")
    : launchMisses;

  /**
   * Keep the reader's place across both kinds of list growth.
   *
   * Prepending older turns pushes everything down by exactly the height that arrived, so
   * the scroll offset has to gain the same amount or the content the reader was looking
   * at slides off the bottom of the viewport. That correction must happen before paint -
   * in a passive effect it renders as a visible jump - which is what makes this the one
   * layout effect in the panel. Appends are the ordinary case and only follow the tail
   * when the reader was already there.
   *
   * `inProgress` is a dependency for the same reason the other two are: it is a row in this
   * log, so it changes `scrollHeight` when it appears and when it goes.
   *
   * Measured honestly, it is currently redundant - and listed anyway. An activity change
   * can only reach the browser as a whole-session upsert, and `session.pendingTurns` is
   * re-parsed to a fresh array by every one of those, so the entry beside it already
   * re-runs this effect on the same tick. That is an accident of the transport, not a
   * contract: the day anything memoizes that array, or hands back the same empty one, the
   * masking goes with it and a reader pinned to the bottom starts drifting off by a row
   * with nothing else in the log having moved. An effect that follows the log's height
   * should say which of its own values changes that height.
   */
  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const before = pendingRestore.current;
    if (before !== null) {
      pendingRestore.current = null;
      el.scrollTop += el.scrollHeight - before;
      return;
    }
    if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, session.pendingTurns, inProgress]);

  /**
   * Keep a reader at the tail there when the LOG itself changes height.
   *
   * The effect above follows the content. This follows the box: the Background agents tray
   * appears, grows a row, folds or goes between the log and the composer, and the composer
   * grows as a reply is typed. Each takes height from the log without moving `scrollTop` and
   * without a scroll event, so a pinned reader's last lines would slide under the tray and
   * `atBottom` would still claim they were in view.
   */
  useEffect(() => {
    const el = logRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
    // The terminal frame wraps the log in a different parent, so switching view remounts it.
  }, [terminal]);

  // Deliberately don't grab focus when the panel opens. Focus mode is opened with
  // `e` and closed with `e`, and the app's global keys (including that toggle)
  // stand down while a text field is focused - so auto-focusing the reply box
  // would swallow the close press. The reader stays on the detail; one click on
  // the (prominent, full-width) reply box drops in when it's time to respond.
  function onScroll(): void {
    const el = logRef.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    // Reaching for the top is the request to see what came before. Fired a little short
    // of the edge so the page is already arriving by the time the reader gets there, and
    // never while one is in flight or the file has nothing older.
    if (canLoadOlder && !loadingOlder && el.scrollTop < 120) void loadOlder();
  }

  /**
   * Deliver the reply as ONE submission via `/inject`'s bracketed paste, rather
   * than `/send`'s literal send-keys.
   *
   * `/send` types the text character by character, so every newline in it lands as
   * an Enter and submits - which makes the "Shift+Enter for newline" this box
   * advertises a lie (a two-line reply arrives as two half-prompts), and makes
   * attachment paths on their own lines impossible. One paste, one Enter, one turn.
   */
  async function send(): Promise<void> {
    const text = inputRef.current?.value.trim() ?? "";
    const ready = readyAttachments(attachments);
    // Image blocks travel as upload ids beside the words; a path-reading agent gets the paths in them.
    const images = imageMode === "blocks" ? readyImages(attachments) : [];
    const imageCount = imageMode === "blocks" ? images.length : ready.length;
    // An image mid-upload has no path yet, and sending now would quietly leave it
    // out of the very prompt it was dropped on. The button says so; this guards the
    // Enter key, which doesn't.
    // `dialogOpen` is re-checked here and not only on the disabled textarea, because the
    // menu can open in the gap between reading the box and sending it. Everything else in
    // this guard is a nuisance if it slips; this one silently answers a question.
    if (dialogOpen || drop.uploading || sending || (!text && imageCount === 0)) return;
    // A screenshot the daemon can no longer find is not dropped quietly: the words refer to it, so
    // the send waits until the operator removes the chip or attaches it again.
    if (imageMode === "blocks" && attachments.some((a) => a.status === "error")) {
      showFlash({ text: "Remove the unavailable screenshot before sending.", ok: false }, 4000);
      return;
    }
    setSending(true);
    const delivered = imageMode === "blocks" ? text : withAttachments(text, ready);
    const command = composerAnswerCommand(inputRef.current?.value ?? "", readDraftPaste(sessionId, "reply"), delivered);
    const r = await api.injectPrompt(sessionId, delivered, true, undefined, command, readDraftRecalled(sessionId, "reply"), images);
    setSending(false);
    if (r.ok) {
      const confirmation = sdkDeliveryConfirmation(r.delivery);
      if (confirmation) {
        showFlash({ text: confirmation, ok: true }, 5000);
      }
      // Delivered - so this is the one path that forgets the draft. A failed send
      // leaves it be: the text is all the human has, and it's about to be retried.
      clearDraft(sessionId, "reply");
      if (inputRef.current) inputRef.current.value = "";
      revokeAttachments(attachments);
      setAttachments([]);
    } else {
      showFlash({ text: r.error ?? "send failed", ok: false }, 3500);
    }
  }

  /**
   * Put the editor's text back in the reply box, unsent, and close the dialog.
   *
   * The DOM value and the draft move together, never one without the other: the box is
   * uncontrolled, so React will not push this value in, and the draft is what re-hydrates it
   * on the next mount. Updating only one would look right until the card was collapsed.
   */
  function stageComposerText(next: string, paste?: CommandDraft): void {
    const el = inputRef.current;
    writeDraft(sessionId, "reply", next, paste ?? null);
    setComposerEditorText(null);
    if (!el) return;
    el.value = next;
    el.focus();
    el.setSelectionRange(next.length, next.length);
    // The signal typing raises, which Foreman reads to stay out of a conversation somebody
    // is mid-sentence in. Writing in the editor is as mid-sentence as writing in the strip.
    composerActivity.onInput();
  }

  async function recall(turn: PendingTurn): Promise<void> {
    const input = inputRef.current;
    if (!input || pendingAction) return;
    if (input.value.length > 0 || attachments.length > 0) {
      showFlash({ text: "Clear the current reply before editing a queued message.", ok: false }, 3500);
      return;
    }
    setPendingAction(turn.id);
    const result = await recallPendingTurnIntoDraft({
      client: api,
      sessionId,
      turn,
      restore: (text) => {
        input.value = text;
        writeDraft(sessionId, "reply", text, recalledCommandDraft(text, turn.answerCommand ?? (turn.answerChoice === false ? false : undefined)) ?? null);
        markDraftRecalled(sessionId, "reply", turn.spokenWords !== undefined ? turn.id : undefined);
        input.focus();
        input.setSelectionRange(text.length, text.length);
      },
      restoreImages: (restored) => {
        const chips = recalledAttachments(restored);
        setAttachments(chips);
        // An upload expires after a week. The chips wait as "uploading", which holds Send, until the
        // daemon confirms each file; a gone one becomes an unavailable chip while the words are
        // still here to keep, and Send stays held until it is removed.
        for (const chip of chips) {
          const settle = (fields: Partial<PendingAttachment>): void =>
            setAttachments((current) => current.map((a) => (a.id === chip.id ? { ...a, ...fields } : a)));
          // Fresh from the daemon, never the cache, and only a success confirms the file.
          void fetch(chip.previewUrl, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(RECALL_CHECK_DEADLINE_MS) }).then((res) => {
            if (res.ok) settle({ status: "ready" });
            else if (res.status === 404) settle({ status: "error", error: `${chip.name} has expired. Remove it, then attach it again.` });
            else settle({ status: "error", error: `${chip.name} could not be checked. Remove it, then attach it again.` });
          }).catch(() => settle({ status: "error", error: `${chip.name} could not be checked in time. Remove it, then attach it again.` }));
        }
      },
    });
    setPendingAction(null);
    if (!result.ok) {
      showFlash({ text: result.error ?? "That message is no longer editable.", ok: false }, 3500);
      return;
    }
    if (result.acknowledgementLost) {
      showFlash(
        {
          text: RECALL_ACKNOWLEDGEMENT_LOST_MESSAGE,
          ok: false,
        },
        6000,
      );
    }
  }

  async function retry(turn: PendingTurn): Promise<void> {
    if (pendingAction) return;
    setPendingAction(turn.id);
    const result = await api.retryPendingTurn(sessionId, turn.id, turn.revision);
    setPendingAction(null);
    if (!result.ok) showFlash({ text: result.error ?? "Retry failed.", ok: false }, 3500);
  }

  async function markSent(turn: PendingTurn): Promise<void> {
    if (pendingAction) return;
    setPendingAction(turn.id);
    const result = await api.resolvePendingTurn(sessionId, turn.id, turn.revision);
    setPendingAction(null);
    if (!result.ok) showFlash({ text: result.error ?? "Could not resolve message.", ok: false }, 3500);
  }

  async function deliverPending(turn: PendingTurn, action: "steer" | "interrupt"): Promise<void> {
    if (pendingAction) return;
    setPendingAction(turn.id);
    const result = await api.deliverPendingTurn(sessionId, turn.id, turn.revision, action);
    setPendingAction(null);
    if (!result.ok) showFlash({ text: result.error ?? "Delivery could not be started", ok: false }, 5000);
  }

  const latestEditable = latestEditablePendingTurn(session.pendingTurns);

  /**
   * Steered messages the agent has not read yet, exactly as the daemon says. It owns the
   * receipt: it retires a steer when the transcript shows it, so nothing here re-decides it.
   */
  const steered = session.steeredTurns ?? NO_STEERED_TURNS;
  // A steered row can arrive one upsert before the refresh that retires its outbox row.
  const outboxRows = session.pendingTurns.filter((turn) => !steered.some((row) => row.id === turn.id));
  const received = useSteerReceipts(session.steerReceipts ?? NO_STEER_RECEIPTS, messages);
  const sendingRows = outboxRows.filter((turn) => turn.state === "sending");
  const inFlight = [
    ...steered.map((turn) => ({ id: turn.id, label: "Steered", text: turn.operatorWords ?? turn.text, since: turn.acceptedAt })),
    ...sendingRows.map((turn) => ({ id: turn.id, label: "Sent", text: turn.text, since: turn.claimedAt ?? turn.updatedAt })),
  ];
  const inFlightPill = inFlight[0] ? { ...inFlight[0], more: inFlight.length - 1 } : null;
  const pinned = useOffscreenInFlight(logRef, inFlight.map((row) => row.id));
  const inFlightClock = useSecondClock(inFlight.length > 0);

  /**
   * Bring the row the pill stands for into view. Not the log's tail: queued rows drawn after
   * a steer can push it above the viewport even with the log scrolled to the bottom.
   */
  function jumpToInFlight(): void {
    const row = inFlightPill
      ? logRef.current?.querySelector(`[data-in-flight="${CSS.escape(inFlightPill.id)}"]`)
      : null;
    row?.scrollIntoView({ block: "nearest" });
  }

  /**
   * The conversation itself - the log and the box you answer it in.
   *
   * Held in a variable rather than duplicated down two branches so the terminal frame can
   * wrap exactly this, and so there is no chance of a fix landing on one rendering's copy
   * of the composer and not the other's.
   */
  const conversation = (
    <>
      {/* The split's secondary column has exactly one owner at a time: find while it
          is open, Observed activity otherwise. Both render at the same width, so the
          takeover and the restore never reflow the conversation being read - and the
          log element itself stays mounted throughout, so the reader's scroll position
          survives the swap. */}
      <div className="find-split" data-find={find ? "open" : "closed"}>
        <div className="find-logwrap">
          {find && (
            <ConversationFindBar
              query={find.query}
              onQuery={(query) => setFind((f) => (f ? { ...f, query, index: 0 } : f))}
              caseSensitive={find.caseSensitive}
              onCaseSensitive={(caseSensitive) =>
                setFind((f) => (f ? { ...f, caseSensitive, index: 0 } : f))
              }
              hits={hits}
              index={hitIndex}
              onStep={stepFind}
              onClose={closeFind}
            />
          )}
      <div className="transcript-log" ref={logRef} onScroll={onScroll}>
        {/* An unavailable transcript still shows Foreman's record, and this is the
            case that most needs it: a session with no resolvable JSONL is exactly
            where its decisions are the ONLY account of what happened. The reason
            line stays above them, so "no transcript" is still said rather than
            implied by its absence. */}
        {status === "unavailable" && <p className="transcript-empty">{note}</p>}
        {(canLoadOlder || loadingOlder || olderError) && (
          <div className="transcript-older">
            {olderError ? (
              <Tooltip label={olderError}>
                <button type="button" className="transcript-older-btn" onClick={() => void loadOlder()}>
                  Couldn't load older messages - retry
                </button>
              </Tooltip>
            ) : loadingOlder ? (
              <span className="transcript-older-note">Loading older messages…</span>
            ) : (
              <Tooltip label="Read further back in this session's transcript">
                <button type="button" className="transcript-older-btn" onClick={() => void loadOlder()}>
                  Load older messages
                </button>
              </Tooltip>
            )}
          </div>
        )}
        {status !== "unavailable" && rows.length === 0 && (
          <p className="transcript-empty">{status === "connecting" ? "Loading…" : "No messages yet."}</p>
        )}
        {rows.map((row) =>
              row.kind === "episode" ? (
                <div
                  key={`ep-${row.episode.id}`}
                  className="transcript-episode"
                  data-episode-marker={row.episode.marker}
                >
                  <ForemanEpisodeCard episode={row.episode} absoluteTime />
                </div>
              ) : row.kind === "asked" ? (
                <AskedQuestionCard key={`ask-${row.review.id}`} review={row.review} session={session} onAnswer={onAnswerQuestion} />
              ) : row.kind === "closed" ? (
                <ClosedQuestionCard key={`closed-${row.review.id}`} review={row.review} />
              ) : row.kind === "report" ? (
                <ReportEntryCard
                  key={`report-${row.report.id}`}
                  report={row.report}
                  open={entryControls.openReportId === row.report.id}
                  onToggle={() => entryControls.onToggle(row.report)}
                  onMarkRead={() => entryControls.onMarkRead(row.report)}
                  onOpenDocument={() => entryControls.onOpenDocument(row.report)}
                />
              ) : row.kind === "review" ? (
                (row.delivery ? row.delivery.envelope === "remind-later" : row.review.status === "snoozed") ? (
                  <SnoozedReviewCard
                    key={`rv-${row.review.id}-${row.delivery?.turnId ?? "entry"}`}
                    review={row.review}
                    delivery={reviewCardDelivery(row, hits, find?.query ?? "", currentKey)}
                  />
                ) : (
                  <ReviewAnswerCard
                    key={`rv-${row.review.id}-${row.delivery?.turnId ?? "entry"}`}
                    review={row.review}
                    delivery={reviewCardDelivery(row, hits, find?.query ?? "", currentKey)}
                  />
                )
              ) : row.kind === "delivered" ? (
                <UnavailableReviewCard
                  key={`rv-gone-${row.reviewId}-${row.delivery.turnId}`}
                  envelope={row.delivery.envelope}
                  loading={row.loading}
                  unreadable={row.unreadable}
                  delivery={deliveredCard(row.delivery, hits, find?.query ?? "", currentKey)}
                />
              ) : row.kind === "tools" ? (
                terminal ? (
                  <TerminalToolRun
                    key={row.id}
                    tools={row.tools}
                    ts={row.ts}
                    endTs={row.endTs}
                    agentLabel={agentLabel}
                    find={findFor(hits, row.id, find?.query ?? "", currentKey)}
                    turnIds={row.turnIds}
                    flashed={flashedTurnId !== null && row.turnIds.includes(flashedTurnId)}
                  />
                ) : (
                  <ToolRun
                    key={row.id}
                    tools={row.tools}
                    ts={row.ts}
                    agentLabel={agentLabel}
                    find={findFor(hits, row.id, find?.query ?? "", currentKey)}
                    turnIds={row.turnIds}
                    flashed={flashedTurnId !== null && row.turnIds.includes(flashedTurnId)}
                  />
                )
              ) : terminal ? (
                <TerminalTurn
                  key={row.id}
                  m={row.message}
                  sessionId={sessionId}
                  agentLabel={agentLabel}
                  cwd={promptCwd}
                  fullCwd={session.cwd}
                  onOpenFile={linkHandler}
                  onCommentInFiles={commentHandler}
                  onViewInFiles={viewHandler}
                  onOpenFilePath={openFilePathHandler}
                  filePaths={filePaths}
                  find={findFor(hits, row.id, find?.query ?? "", currentKey)}
                  flashed={row.id === flashedTurnId}
                  shaped={shapedTurn?.id === row.message.id ? shapedTurn : null}
                />
              ) : (
                <Turn
                  key={row.id}
                  m={row.message}
                  sessionId={sessionId}
                  agentLabel={agentLabel}
                  onOpenFile={linkHandler}
                  onCommentInFiles={commentHandler}
                  onViewInFiles={viewHandler}
                  onOpenFilePath={openFilePathHandler}
                  filePaths={filePaths}
                  find={findFor(hits, row.id, find?.query ?? "", currentKey)}
                  flashed={row.id === flashedTurnId}
                  receivedBy={received.has(row.message.id) ? agentLabel : undefined}
                  shaped={shapedTurn?.id === row.message.id ? shapedTurn : null}
                />
              ),
        )}
        {inProgress && (
          <InProgressRow
            agentLabel={agentLabel}
            activity={inProgress}
            terminal={terminal}
            startedAt={turnStartedAt}
            pinned={workingPinned}
            frozenAt={isFrozen(session) ? pausedAt(session.pause!) : null}
          />
        )}
        {/* AFTER the in-progress row, and the order is the conversation's own. A pending
            turn is a message the human has queued and the agent has NOT yet received; the
            row above is the step it is on right now. Drawn the other way round the queue
            would read as already answered - the log would show messages, then the work
            that supposedly followed them, when in fact that work is what has to finish
            before any of them is delivered. */}
        {/* Before the outbox rows: these were delivered ahead of anything still queued. */}
        {steered.map((turn) => (
          <SteeredTurnView key={turn.id} turn={turn} agentLabel={agentLabel} now={inFlightClock} />
        ))}
        {outboxRows.map((turn) => (
          <PendingTurnView
            key={turn.id}
            turn={turn}
            agentLabel={agentLabel}
            now={inFlightClock}
            editable={latestEditable?.id === turn.id}
            busy={pendingAction === turn.id}
            hold={pendingTurnHold(turn, session)}
            onGoToReview={() => revealPaneDialog(sessionId)}
            onEdit={() => void recall(turn)}
            onRetry={() => void retry(turn)}
            onMarkSent={() => void markSent(turn)}
            deliveryControls={<PendingMessageDelivery session={session} turn={turn} busy={pendingAction !== null}
              onDeliver={action => void deliverPending(turn, action)} />}
          />
        ))}
          </div>
          {/* A sibling of the log, so it floats over the log's bottom edge instead of
              scrolling with it: the row it stands for is below the reader, and this is
              how a message on its way stays in view until the agent reads it. */}
          {pinned && inFlightPill && (
            <Tooltip label="Scroll to the message that is on its way to the agent">
              <button
                type="button"
                className={`in-flight-pill${workingPinned ? " is-above-working-row" : ""}`}
                onClick={jumpToInFlight}
              >
                <span className="in-flight-pulse" aria-hidden />
                <span className="in-flight-pill-label">
                  {inFlightPill.label} {sentAgo(inFlightPill.since, inFlightClock)}
                  {inFlightPill.more > 0 && ` · +${inFlightPill.more}`}
                </span>
                <span className="in-flight-pill-text">{inFlightPill.text}</span>
                <span className="in-flight-pill-jump">Jump to it ↓</span>
              </button>
            </Tooltip>
          )}
        </div>
        {/* Sibling of the log wrapper, not a child of it: `.find-split` is the flex row
            that gives the rail its 244px column, and the container query that stacks it
            under the log at narrow widths flips THIS element's direction. Nested inside
            the wrapper the rail would sit above the conversation at every width. */}
        {/* The Copilot console's compact log has no activity rail; find still gets its rail. */}
        {(find || !compact) && (<>
        {find ? (
          <ConversationFindRail
            query={find.query}
            scope={find.scope}
            onScope={(scope) => setFind((f) => (f ? { ...f, scope, index: 0 } : f))}
            hits={hits}
            index={hitIndex}
            onJump={(i) => setFind((f) => (f ? { ...f, index: i } : f))}
            loadedOnly={canLoadOlder}
            onLoadOlder={() => void loadOlder()}
          />
        ) : (
          <ConversationActivity
            messages={visible}
            open={activityOpen}
            onToggle={() => setActivityOpen((v) => !v)}
            tab={railTab}
            onTab={(next) => {
              setRailTab(next);
              // Picking a tab reveals it. At rail widths the list is already showing and
              // this changes nothing; at narrow widths the list is behind the disclosure,
              // and choosing a tab whose contents stay hidden is a dead end - the reader
              // asked to see that list, which is the same request the caret makes.
              setActivityOpen(true);
            }}
            selectedTurnId={jump?.id ?? null}
            onSelectTurn={(id) => setJump((j) => ({ id, nonce: (j?.nonce ?? 0) + 1 }))}
            collapsed={railCollapsed}
            onCollapsed={(next) => void updateUiConfig({ conversationRailCollapsed: next })}
            subagents={railAgents}
          />
        )}
        </>)}
      </div>

      {/* Between the split and the composer, as a sibling of both: inside `.find-split` it
          would share the rail's column and vanish with it, and inside `.transcript-compose`
          it would sit under that box's image-drop handlers. Here it stays in view whatever
          the rail shows and wherever the log is scrolled. Draws nothing without agents. */}
      {/* Only under Nested sub-cards: Chip and popover lists the agents on the rail's Agents tab. */}
      {!agentsChip && <BackgroundAgentsTray session={session} launches={launches} onJumpToLaunch={jumpToLaunch} />}
      {session.permissionModeNotice && (
        <p className="compose-notice" role="status">{session.permissionModeNotice}</p>
      )}
      {/* The provider refused the last turn as too long: its plain explanation, on every such
          turn, beside the box the next message goes into. The conversation itself shows only
          the harness's own words, which after the first refusal are a bare "Prompt is too long". */}
      {session.contextNotice?.kind === "turn_overflow" && (
        <p className="compose-notice compose-notice-context" role="alert">
          <span className="compose-notice-kind">{CONTEXT_NOTICE_LABELS.turn_overflow}</span>
          <span>{session.contextNotice.message}</span>
        </p>
      )}

      {/*
        An engine-driven session gets a SENTENCE where the box would be, not a disabled box.
        The two are different claims and the difference is the whole point of this phase: a
        greyed-out composer says "not right now", which is what a busy agent's looks like, and
        an operator waits for it to come back. This one never does - the process is running
        under `--print` and reads nothing at all - so the surface says who IS driving it and
        where to act instead. `messageBlockReason` decides; `canMessage` already refused the
        Send box, the mode picker and the work queue through the same fact.
      */}
      {block === "pipeline" && session.pipeline ? (
        <div className="transcript-compose">
          <p className="compose-notice">
            <span className="cn-glyph" aria-hidden>
              ⇶
            </span>
            {pipelineDrivenSentence(session.pipeline)}
            <Tooltip label="Open this pipeline in Runs - its steps, its gate verdicts, and what it is waiting on">
              <a className="cn-link" href={pipelineRunHash(session.pipeline)}>
                Open its run
              </a>
            </Tooltip>
          </p>
        </div>
      ) : (
      <div className="transcript-compose" {...drop.dropProps}>
        {/* What pausing means for what you type, above the box it is about. */}
        {pauseControls.has("composer") && <ComposerPausedBand session={session} />}
        <AttachmentStrip attachments={attachments} onRemove={drop.remove} />
        {composerVoiceHint && <span className="vi-composer-hint" id={voiceHintId}>{composerVoiceHint}</span>}
        <div className="compose-row">
          <VoiceIndicator id="composer" />
          {/* The decorative prompt shows the resolved Send binding. */}
          <span className="pty-prompt" aria-hidden="true">
            {`mission${sendChord ? ` (${sendChord})` : ""} >`}
          </span>
          <textarea
            // Remount on reset so an open box drops the text the reset discarded;
            // `defaultValue` then re-hydrates from the emptied draft. See `resetNonce`.
            key={resetNonce}
            ref={inputRef}
            className={workingProgressBar ? "transcript-input has-progress-bar" : "transcript-input"}
            aria-label={composerVoiceHint ? replyPrompt : undefined}
            aria-describedby={composerVoiceHint ? voiceHintId : undefined}
            placeholder={
              !canSend
                ? COMPOSER_UNAVAILABLE_TEXT["no-pane"]
                : dialogOpen
                  ? COMPOSER_UNAVAILABLE_TEXT.menu + " - pick an option above to answer it"
                  : replyPrompt
            }
            rows={terminal ? 1 : 2}
            disabled={!canSend || dialogOpen}
            // Stays uncontrolled - that's why typing here has never re-rendered the
            // log above it, and a reply written against a streaming transcript can't
            // afford to start. `defaultValue` re-hydrates whatever the last mount was
            // holding when the card collapsed; `onChange` keeps that copy current at
            // the cost of a Map set per keystroke.
            defaultValue={readDraft(sessionId, "reply")}
            onFocus={composerActivity.onFocus}
            onBlur={composerActivity.onBlur}
            onChange={(e) => {
              writeDraft(sessionId, "reply", e.currentTarget.value, inputCommandDraft(readDraftPaste(sessionId, "reply"), e.currentTarget, e.nativeEvent) ?? null);
              composerActivity.onInput();
            }}
            onPaste={event => {
              drop.onPaste(event);
              if (event.defaultPrevented) return;
              const paste = pastedCommandDraft(readDraftPaste(sessionId, "reply"), event.currentTarget, event.clipboardData.getData("text/plain"));
              if (paste) writeDraft(sessionId, "reply", paste.text, paste);
            }}
            onKeyDown={(e) => {
              if (
                latestEditable &&
                shouldRecallPendingTurn({
                  key: e.key,
                  value: e.currentTarget.value,
                  selectionStart: e.currentTarget.selectionStart,
                  selectionEnd: e.currentTarget.selectionEnd,
                  composing: e.nativeEvent.isComposing,
                  modified: e.altKey || e.ctrlKey || e.metaKey || e.shiftKey,
                  busy: sending || pendingAction !== null,
                  hasAttachments: attachments.length > 0,
                })
              ) {
                e.preventDefault();
                void recall(latestEditable);
                return;
              }
              // Dispatched by the FIELD, because App's handler returns before its action
              // table whenever the cursor is in a text box - which is the premise of this
              // gesture. `composerEditorRequested` re-checks the chord is typing-safe; the
              // registry refuses to store any other, so this is a second lock, not a policy.
              if (
                composerEditorRequested(chordFromEvent(e.nativeEvent), expandChord, {
                  altGraph: e.nativeEvent.getModifierState("AltGraph"),
                })
              ) {
                e.preventDefault();
                setComposerEditorText(e.currentTarget.value);
                return;
              }
              // The Enter that commits an IME candidate (Japanese/Chinese/Korean) is
              // the same keystroke as the one that sends, and the browser tells them
              // apart only by `isComposing`. Without this, picking a candidate fires
              // off the half-composed reply.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape") {
                // Blur back to the grid so card keyboard nav (Enter to collapse) works.
                e.currentTarget.blur();
              }
            }}
          />
          {/* The composer's SECOND COLUMN, and it is the same column the conversation above
              already has: the box sits under the log, and Send plus the key legend sit under
              the Observed activity rail, in a slot the same width. That is what keeps Send on
              the edge the rail shares with it - as a plain row item, a legend long enough to
              name the expand chord simply dragged Send inward off that edge, and giving the
              legend the full row width instead pushed it under the box and cost the
              transcript a line. Inside this column the legend wraps. */}
          {pauseControls.has("composer") && <ComposerPauseButton session={session} />}
          <ComposerSendButton
            canSend={canSend}
            dialogOpen={dialogOpen}
            sending={sending}
            uploading={drop.uploading}
            paused={Boolean(session.pause)}
            onSend={() => void send()}
          />
          {/* One row, two columns, matching the conversation above it: the box and Send are
              the first and end where the log ends, and this legend is the second, the same
              width as the Observed activity rail it sits under. Fixed width rather than sized
              to its text, because a legend that grew with its content was exactly what dragged
              Send inward off the edge it shares with the rail; inside a pinned column the text
              wraps instead.

              TERMINAL ONLY, and hidden below the container width where the split stacks and
              the rail stops being a column at all. Chat teaches its keys through the
              placeholder; the expand chord is named in Settings and in the docs. */}
          {terminal && (
            <span className="pty-sendkey">{composerKeysHint(expandChord)}</span>
          )}
        </div>
        {flash && (
          <span className={`action-flash${flash.ok ? " is-ok" : ""}`} role="status">
            {flash.text}
          </span>
        )}
        {drop.dropping && <div className="drop-veil">Drop images to attach</div>}
      </div>
      )}
      {/* Outside `.transcript-compose` though it is that box's dialog: that element carries
          the image-drop handlers, so a full-screen backdrop inside it would raise the "Drop
          images to attach" veil on every drag across the dialog. */}
      {composerEditorText !== null && (
        <ComposerEditorModal
          text={composerEditorText}
          paste={readDraftPaste(sessionId, "reply")}
          reopenHint={formatChord(expandChord)}
          // This panel's own handle, not a second one: one client id, one lease, one
          // heartbeat across both boxes. See the prop's note.
          activity={composerActivity}
          onStage={stageComposerText}
          onClose={() => {
            setComposerEditorText(null);
            // Closing discards the edit, not the person's place: a reply box left
            // unfocused by a dismissed dialog is one they have to click to resume.
            inputRef.current?.focus();
          }}
        />
      )}
    </>
  );

  return (
    // Stop clicks inside the panel from changing the selected session. The accent
    // is set here rather than per turn: every assistant byline in this log belongs to
    // the same harness, and the stylesheet then names no agent to colour them.
    <div
      className="transcript"
      role="presentation"
      data-view={view}
      style={agentAccentStyle(agent)}
      onClick={(e) => e.stopPropagation()}
    >
      {terminal ? (
        // A region rather than a bare div: the frame is a named part of the page, and
        // naming it is what lets a reader (and a browser test) address the terminal as
        // the thing it is rather than as "the div around the log".
        <section className="pty-frame" aria-label="Conversation terminal">
          <TerminalTitlebar session={session} attach={status} />
          {conversation}
          <TerminalStatusLine session={session} />
        </section>
      ) : (
        conversation
      )}
    </div>
  );
}

/** Per-session view menu; the caller still owns the shared conversation-view state. */
export function ConversationViewToggle({
  terminal,
  overridden,
  onChange,
}: {
  terminal: boolean;
  overridden: boolean;
  onChange: (next: ConversationView) => void;
}): React.JSX.Element {
  return (
    <SessionToolbarMenu label={`Conversation view: ${terminal ? "Terminal" : "Chat"}`} title="Conversation view"
      icon={<SessionToolbarIcon kind={terminal ? "terminal" : "chat"} />}
      className={`conv-view-btn${overridden ? " is-overridden" : ""}`}>
      {close => <>{CONVERSATION_VIEW_OPTIONS.map(({ id: view, label, description }) => <Tooltip key={view} label={description}><button type="button"
        role="menuitemradio" aria-checked={terminal === (view === "terminal")} className="session-toolbar-option"
        onClick={() => { onChange(view); close(); }}>
        <SessionToolbarIcon kind={view} /><span>{label}</span>
        <span className="session-toolbar-check" aria-hidden="true">{terminal === (view === "terminal") ? "✓" : ""}</span>
      </button></Tooltip>)}</>}
    </SessionToolbarMenu>
  );
}

/**
 * What one row needs to draw its share of an open search: the hits inside it, the
 * live query, and which hit is the current one. Null when find is closed, which is
 * what lets every row below take its pre-existing render path unchanged.
 */
interface RowFind {
  hits: FindHit[];
  query: string;
  currentKey: string | null;
  caseSensitive: boolean;
}

/**
 * Narrow the hit list to one row. Null when there is no search running.
 *
 * Takes the SCOPED hits, not every hit in the log. What is highlighted and what is
 * counted have to be the same set: fed the unscoped list, picking "You" would report a
 * count over user turns while the agent's turns stayed lit up, so the number on the bar
 * described a different search than the one on screen.
 */
function findFor(
  scoped: FindHit[],
  rowId: string,
  query: string,
  currentKey: string | null,
): RowFind | null {
  if (!query) return null;
  const hits = scoped.filter((h) => h.rowId === rowId);
  return { hits, query, currentKey, caseSensitive: false };
}

/**
 * How one review row's card says it reached the agent, when it went as a message: still in the
 * outbox, or delivered at the turn it is drawn at. The delivered text is disclosed on the last
 * card of its delivery, highlighted for an open find, and held open while it has the current
 * match so a jump lands on something visible.
 */
function reviewCardDelivery(
  row: Extract<ConversationRow, { kind: "review" }>,
  scoped: FindHit[],
  query: string,
  currentKey: string | null,
): ReviewCardDelivery | undefined {
  if (row.queued) return { state: "queued" };
  return row.delivery ? deliveredCard(row.delivery, scoped, query, currentKey) : undefined;
}

/** A card's "Delivered to the agent" line, and on the last card of its turn the disclosure. */
function deliveredCard(
  delivery: ReviewRowDelivery,
  scoped: FindHit[],
  query: string,
  currentKey: string | null,
): Extract<ReviewCardDelivery, { state: "delivered" }> {
  if (!delivery.last) return { state: "delivered", turnId: delivery.turnId, at: delivery.at };
  const hits = findFor(scoped, delivery.turnId, query, currentKey)?.hits ?? [];
  return {
    state: "delivered",
    turnId: delivery.turnId,
    at: delivery.at,
    received: {
      text: hits.length ? <Highlighted text={delivery.text} hits={hits} currentKey={currentKey} /> : delivery.text,
      open: hits.some((hit) => hit.key === currentKey),
    },
  };
}

export function PendingTurnView({
  turn,
  editable,
  agentLabel,
  now,
  busy = false,
  hold = null,
  onEdit,
  onRetry,
  onMarkSent,
  onGoToReview,
  deliveryControls,
}: {
  turn: PendingTurn;
  editable: boolean;
  /** Who will read it; a sending row says it is waiting on them by name. */
  agentLabel?: string;
  /** The panel's shared clock, for how long a sending row has been on its way. */
  now?: number;
  busy?: boolean;
  /** What is withholding this row from the agent, if anything. See `pendingTurnHold`. */
  hold?: PendingTurnHold;
  onEdit?: () => void;
  onRetry?: () => void;
  onMarkSent?: () => void;
  onGoToReview?: () => void;
  deliveryControls?: React.ReactNode;
}): React.JSX.Element {
  // Crossed the boundary and waiting for pickup: the same claim a steered row makes, drawn
  // the same way, so a terminal delivery and a steer read alike while they are on their way.
  const voiceEnabled = useFeatureFlag("voice");
  const inFlight = turn.state === "sending" && !hold;
  return (
    <div
      className={`turn turn-user pending-turn is-${turn.state}${hold ? " is-held" : ""}`}
      data-pending-state={turn.state}
      data-pending-held={hold ?? undefined}
      data-in-flight={inFlight ? turn.id : undefined}
    >
      <div className="turn-role pending-turn-role">
        <span>You</span>
        {voiceEnabled && turn.spokenWords !== undefined && <small className="turn-spoken">Spoken</small>}
        {inFlight && <span className="in-flight-pulse" aria-hidden />}
        <span className="pending-turn-state" role="status">
          {hold
            ? PENDING_TURN_HELD_STATUS
            : inFlight
            ? `sent · waiting for ${agentLabel ?? "the agent"} to pick it up`
            : pendingTurnStatus(turn)}
        </span>
      </div>
      <div className="turn-text">{turn.spokenWords ?? turn.text}</div>
      {turn.images && turn.images.length > 0 && (
        <div className="turn-text pending-turn-images">
          {turn.images.length === 1 ? "1 screenshot attached" : `${turn.images.length} screenshots attached`}
        </div>
      )}
      <div className="pending-turn-actions">
        {inFlight && now !== undefined && (
          <span className="in-flight-age">Sent {sentAgo(turn.claimedAt ?? turn.updatedAt, now)} ago</span>
        )}
        {deliveryControls}
        {turn.state === "queued" && editable && (
          <Tooltip label="Move this queued message back into the reply box">
            <button type="button" className="pending-turn-action" disabled={busy} onClick={onEdit}>
              Edit
            </button>
          </Tooltip>
        )}
        {turn.state === "uncertain" && (
          <>
            <Tooltip label="Queue this message again because it was not delivered">
              <button type="button" className="pending-turn-action" disabled={busy} onClick={onRetry}>
                Retry
              </button>
            </Tooltip>
            <Tooltip label="Remove this warning because the agent already received the message">
              <button type="button" className="pending-turn-action" disabled={busy} onClick={onMarkSent}>
                Mark sent
              </button>
            </Tooltip>
          </>
        )}
        {/* The reason takes the hint's place rather than sitting beside it. Both are
            secondary text on one line, and a held row's answer to "why is this still
            here" outranks a keystroke the Edit button next to it already offers. */}
        {hold ? (
          <span className="pending-turn-held">
            {/* A text-style glyph, not the emoji stop sign: this line is 10.5px and an
                emoji renders in its own colours at its own weight, which at that size is a
                coloured smudge that ignores the amber the rest of the row is saying it in.
                Same reason `.compose-notice` uses a bare arrow. */}
            <span className="pth-glyph" aria-hidden>
              ⊘
            </span>
            {PENDING_TURN_HELD_REASON[hold]}
            {/* A jump only where there is something to jump TO. `activePaneDialog` reports
                nothing for a dying session, so `ConsoleDetail` renders no dialog card in
                the `shutdown` window and this button would land on an anchor that is not
                in the document. */}
            {hold === "review" && onGoToReview && (
              <>
                {" · "}
                <Tooltip label="Scroll to the review that is holding this message, and focus it">
                  <button type="button" className="pending-turn-jump" onClick={onGoToReview}>
                    Go to review
                  </button>
                </Tooltip>
              </>
            )}
          </span>
        ) : (
          turn.state === "queued" &&
          editable && <span className="pending-turn-hint">Up Arrow in an empty reply box</span>
        )}
        {turn.lastError && <span className="pending-turn-error">{turn.lastError}</span>}
      </div>
    </div>
  );
}

/**
 * A message the agent accepted into its running turn and has not read yet.
 *
 * Deliberately the queued row's own shape, in the same place, so the row the operator
 * steered is the row they watch: only its state line changes, from queued to steered, and
 * then the transcript turn that proves it was read takes its place.
 */
export function SteeredTurnView({ turn, agentLabel, now }: {
  turn: SteeredTurn;
  agentLabel: string;
  now: number;
}): React.JSX.Element {
  return (
    <div className="turn turn-user pending-turn is-steered" data-in-flight={turn.id}>
      <div className="turn-role pending-turn-role">
        <span>You</span>
        <span className="in-flight-pulse" aria-hidden />
        <span className="pending-turn-state" role="status">
          steered · waiting for {agentLabel} to read it
        </span>
      </div>
      <div className="turn-text">{turn.text}</div>
      <div className="pending-turn-actions">
        <span className="in-flight-age">Sent {sentAgo(turn.acceptedAt, now)} ago</span>
        {/* Prose, not a byline: the speaker id is lowercase and only the byline's
            small caps disguise it, so the sentence names the agent properly. */}
        <span>{agentLabel.charAt(0).toUpperCase() + agentLabel.slice(1)} reads steering at its next step</span>
      </div>
    </div>
  );
}

function Turn({
  m,
  sessionId,
  agentLabel,
  onOpenFile,
  onCommentInFiles,
  onViewInFiles,
  onOpenFilePath,
  filePaths,
  find,
  flashed,
  receivedBy,
  shaped,
}: {
  m: TranscriptMessage;
  sessionId: string;
  agentLabel: string;
  onOpenFile?: WorkspaceLinkHandler;
  onCommentInFiles?: (path: string) => void;
  onViewInFiles?: (path: string) => void;
  /** The exact-path opener for the task context review's Open file, which asks for a read-only open. */
  onOpenFilePath?: (path: string, options?: FileSelectOptions) => void;
  filePaths?: ReadonlySet<string> | null;
  find?: RowFind | null;
  /** The "Yours" rail just jumped here, so say so briefly. */
  flashed?: boolean;
  /** This turn just replaced a steered row: who read it, said briefly. */
  receivedBy?: string;
  /** This turn carried the session's task context section (`shapedTurnFor`). */
  shaped?: ShapedTurn | null;
}): React.JSX.Element {
  const [richText] = useRichText();
  const textHits = find ? find.hits.filter((h) => h.toolIndex === null) : [];
  // A turn the human didn't type says who did. Much of the "user" side of a supervised
  // session is Foreman delivering work or the dashboard reloading skills, and reading
  // those back as "you" makes the log claim the human asked for things they never asked
  // for - while hiding the machinery that did.
  const who = turnWho(m, agentLabel);
  /**
   * A turn that CONTAINS matches renders its literal text while find is open, even
   * with markdown on. Offsets are computed over `m.text`, and parsed markdown is a
   * different string - the syntax characters are gone - so a highlight placed by
   * source offset would land beside the match or on nothing at all. Rendering the
   * bytes the match was found in is the only way every counted match is also a
   * visible one, which is the property the whole count depends on.
   *
   * Scoped to matching turns rather than the whole log, so typing into find does not
   * reflow a conversation wholesale: the turns you are not being sent to keep their
   * formatting.
   */
  const highlight = textHits.length > 0;
  const { prose, card, rest } = shapedTurnParts(m.text, shaped, highlight, onOpenFilePath);
  const artifacts = useMemo(
    () => retainDiscoveredArtifacts(
      sessionId,
      m.id,
      m.text,
      conversationArtifacts(m.text, filePaths ?? EMPTY_FILE_PATHS),
    ),
    [filePaths, m.id, m.text, sessionId],
  );
  return (
    // An `article`, matching what the terminal rendering has always drawn a turn as: one
    // turn is a self-contained composition, and having both renderings say so means a
    // reader - or a test - can address "the turn holding this message" without reaching
    // for a class. `data-turn-id` is what the rail's jump effect queries, so a click on a
    // row lands on the turn itself rather than on the nearest thing carrying an id.
    //
    // Named by its author, which is what the ARIA feed pattern asks of an article in a
    // stream of them: unnamed, every turn announces as a bare "article" and a reader
    // moving between them is told nothing about which is which. The name is the byline
    // already drawn below, so it repeats one word rather than the message.
    <article
      className={`turn turn-${m.origin === "remote" ? "user turn-remote" : m.origin ?? m.role}${flashed ? " is-flashed" : ""}${receivedBy ? " is-received" : ""}`}
      aria-label={who}
      data-turn-id={m.id}
    >
      {/* Not searched: a byline is chrome, not conversation. Were it included,
          "you" would match the label above every message the human ever sent. */}
      <div className="turn-role">
        {m.origin === "session" && m.originSession ? <DelegatedByline source={m.originSession} /> : who}
        {m.origin === "remote" && <span className="turn-remote-tag">{remoteTurnTag(m.clientPlatform)}</span>}
        {m.presentation?.kind === "spoken" && <small className="turn-spoken">Spoken</small>}
        {receivedBy && <span className="turn-received" role="status">✓ received by {receivedBy}</span>}
        <ConversationTimestamp at={m.ts} className="turn-time" />
      </div>
      {prose && (
        // Formatted turns still wear `turn-text` - the bubble's colour, padding, and per-role
        // tint are the same either way. Only what's inside it changes, and `markdown` swaps
        // the `pre-wrap` raw text for parsed blocks.
        <div className={`turn-text${richText && !highlight ? " markdown" : ""}`}>
          <TurnProse
            text={prose}
            hits={textHits}
            currentKey={find?.currentKey ?? null}
            richText={richText}
            onOpenFile={onOpenFile}
            filePaths={filePaths}
          />
        </div>
      )}
      {card}
      {rest && (
        <div className={`turn-text${richText ? " markdown" : ""}`}>
          <TurnProse text={rest} hits={[]} currentKey={null} richText={richText} onOpenFile={onOpenFile} filePaths={filePaths} />
        </div>
      )}
      {m.presentation?.kind === "spoken" && <ReceivedMessage text={m.presentation.received} />}
      {m.advisor && <AdvisorNote advisor={m.advisor} />}
      {m.tools.length > 0 && <ToolChips tools={m.tools} find={find} />}
      <ConversationArtifacts
        sessionId={sessionId}
        artifacts={artifacts}
        onOpenFile={onOpenFile}
        onCommentInFiles={onCommentInFiles}
        onViewInFiles={onViewInFiles}
      />
    </article>
  );
}

/**
 * A delegated turn's byline: the delegation itself, then the session that sent it. Two
 * parts so the source reads as its own fact, never as the human or Foreman typing.
 */
function DelegatedByline({ source }: { source: TurnOriginSession }): React.JSX.Element {
  return (
    <>
      <span className="turn-delegated-tag">Delegated session</span>
      <Tooltip label={`Sent by session ${source.id}`}>
        <span className="turn-delegated-from">
          from <span className="turn-delegated-source">{source.name}</span>
        </span>
      </Tooltip>
    </>
  );
}

/**
 * A turn's text around the task context card. A handover's section is cut out of the prose and
 * drawn as the card, with Mission Control's own text after it, if any, below the card. While find
 * has matches in the turn it is drawn whole and literal with no card, because the offsets are over
 * the whole text and every counted match has to stay visible. A launch turn's drawn text never
 * held the section, so its card simply follows the prose.
 */
function shapedTurnParts(
  text: string,
  shaped: ShapedTurn | null | undefined,
  highlight: boolean,
  onOpenFilePath?: (path: string, options?: FileSelectOptions) => void,
): { prose: string; card: React.ReactNode; rest: string } {
  if (!shaped) return { prose: text, card: null, rest: "" };
  const card = <ShapingTurnCard shaped={shaped} onOpenFilePath={onOpenFilePath} />;
  if (!shaped.split) return { prose: text, card, rest: "" };
  if (highlight) return { prose: text, card: null, rest: "" };
  // `after` is empty or opens with the blank line that separated it from the section.
  return { prose: shaped.split.before, card, rest: shaped.split.after.slice(2) };
}

/**
 * One turn's words: the literal bytes while a match is being highlighted inside them,
 * parsed markdown when formatting is on, and the raw text otherwise.
 *
 * Shared by both renderings rather than written twice, because the middle branch is the
 * subtle one (see `Turn`'s note on source offsets) and a terminal copy of it would be a
 * second place for that rule to be got wrong. The wrapper element differs between the two
 * - a bubble there, a stdout block here - so only the CONTENTS live here.
 */
function TurnProse({
  text,
  hits,
  currentKey,
  richText,
  onOpenFile,
  filePaths,
}: {
  text: string;
  hits: FindHit[];
  currentKey: string | null;
  richText: boolean;
  onOpenFile?: WorkspaceLinkHandler;
  filePaths?: ReadonlySet<string> | null;
}): React.JSX.Element {
  if (hits.length > 0) return <Highlighted text={text} hits={hits} currentKey={currentKey} />;
  if (richText) {
    return (
      <Markdown breaks copyButton onLinkClick={onOpenFile} filePaths={filePaths}>
        {text}
      </Markdown>
    );
  }
  return <>{text}</>;
}

/**
 * The element a turn id lands on: the turn's own root, or the folded tool row that holds it.
 *
 * A tool-only turn that joined a run has no element of its own - the run keeps its first
 * turn's id - so a jump keyed on the others would find nothing. Real Claude transcripts write
 * each tool call as its own record, so a launch is usually one of those joined turns. Rows
 * list every turn they hold in `data-turn-ids`, and `~=` matches one entry of that list.
 */
function turnElement(log: HTMLElement | null, id: string): Element | null {
  const quoted = CSS.escape(id);
  return log?.querySelector(`[data-turn-id="${quoted}"], [data-turn-ids~="${quoted}"]`) ?? null;
}

/**
 * A run of back-to-back tool-only turns, on one line. Reads as a single sentence -
 * "claude executed  bash ls  bash wc" - because to the person watching, that's what
 * it was: one stretch of the agent working, not a dozen turns worth a header each.
 */
function ToolRun({
  tools,
  ts,
  agentLabel,
  find,
  turnIds,
  flashed,
}: {
  tools: ToolCall[];
  /** Start of the folded run: transcriptRows deliberately keeps its first turn's time. */
  ts: number;
  agentLabel: string;
  find?: RowFind | null;
  /** Every turn folded into this row, so a jump to any of them lands here (`turnElement`). */
  turnIds: readonly string[];
  flashed?: boolean;
}): React.JSX.Element {
  return (
    <div className={`turn turn-assistant turn-toolrun${flashed ? " is-flashed" : ""}`} data-turn-ids={turnIds.join(" ")}>
      <div className="turn-role">{agentLabel} executed</div>
      <ToolChips tools={tools} find={find} />
      {/* The same byline time as a prose turn, but a child of the row rather than of the
          label: a folded run lays its label and its chips along one line, so the right
          edge the timestamp is pinned to belongs to the row, not to the byline. */}
      <ConversationTimestamp at={ts} className="turn-time" />
    </div>
  );
}

/**
 * One turn, drawn as terminal traffic: what you typed is a prompt line, what the agent
 * said is stdout under a speaker header.
 *
 * The split is on ROLE, not on authorship, because that is what the metaphor is about -
 * input versus output. Who typed the input is still said: `turnWho` decides the host part
 * exactly as it decides the chat byline, so a turn Foreman sent reads `foreman@mission`
 * and never claims the operator asked for it.
 */
function TerminalTurn({
  m,
  sessionId,
  agentLabel,
  cwd,
  fullCwd,
  onOpenFile,
  onCommentInFiles,
  onViewInFiles,
  onOpenFilePath,
  filePaths,
  find,
  flashed,
  shaped,
}: {
  m: TranscriptMessage;
  sessionId: string;
  agentLabel: string;
  /** The prompt's working directory as it is DRAWN - `~/leaf`, or `~` with no checkout. */
  cwd: string;
  /** The whole path the leaf above stands for, for the tooltip. */
  fullCwd: string | null;
  onOpenFile?: WorkspaceLinkHandler;
  onCommentInFiles?: (path: string) => void;
  onViewInFiles?: (path: string) => void;
  /** The exact-path opener for the task context review's Open file, which asks for a read-only open. */
  onOpenFilePath?: (path: string, options?: FileSelectOptions) => void;
  filePaths?: ReadonlySet<string> | null;
  find?: RowFind | null;
  /** The "Yours" rail just jumped here, so say so briefly. */
  flashed?: boolean;
  /** This turn carried the session's task context section (`shapedTurnFor`). */
  shaped?: ShapedTurn | null;
}): React.JSX.Element {
  const [richText] = useRichText();
  const textHits = find ? find.hits.filter((h) => h.toolIndex === null) : [];
  const who = turnWho(m, agentLabel);
  const currentKey = find?.currentKey ?? null;
  const { prose, card, rest } = shapedTurnParts(m.text, shaped, textHits.length > 0, onOpenFilePath);
  const artifacts = useMemo(
    () => retainDiscoveredArtifacts(
      sessionId,
      m.id,
      m.text,
      conversationArtifacts(m.text, filePaths ?? EMPTY_FILE_PATHS),
    ),
    [filePaths, m.id, m.text, sessionId],
  );
  // Tagged in BOTH renderings, and with the same attribute: the terminal view is the
  // shipped default, so a rail that could only jump in chat mode would not work for most
  // readers most of the time.
  if (m.role === "user") {
    const foreman = m.origin === "foreman";
    const delegated = m.origin === "session";
    const remote = m.origin === "remote";
    // A delegated turn's shell host is the sending session, on the `session` host; a Remote
    // Control turn is the operator on claude.ai (picked mock-up view 6).
    const host = delegated && m.originSession
      ? `${m.originSession.name.replace(/\s+/g, "-")}@session`
      : `${who.replace(/\s+/g, "-")}@${remote ? "claude.ai" : "mission"}`;
    return (
      <article
        className={`pty-entry pty-user${foreman ? " pty-foreman" : ""}${delegated ? " pty-session" : ""}${remote ? " pty-remote" : ""}${flashed ? " is-flashed" : ""}`}
        aria-label={who}
        data-turn-id={m.id}
      >
        <p className="pty-commandline">
          {/* A shell host is one token, so a two-word author becomes one: "mission
              control" is `mission-control@mission`, the same name the titlebar uses. */}
          {/* A delegated host names the sending session; hover it for that session's id. */}
          {delegated && m.originSession ? (
            <Tooltip label={`Sent by session ${m.originSession.id}`}>
              <span className="pty-host">{host}</span>
            </Tooltip>
          ) : (
            <span className="pty-host">{host}</span>
          )}
          {/* `~/leaf` is the shell's own shorthand and the shape the mockup drew, which
              means it is short by leaving something out. The whole path is one hover
              away, so the abbreviation never has to be taken at face value. Rendered
              verbatim: `promptPath` has already decided whether there is a leaf to show. */}
          <Tooltip label={fullCwd ?? "this session has no checkout"}>
            <span className="pty-cwd">{cwd}</span>
          </Tooltip>
          <span className="pty-caret" aria-hidden="true">
            ❯
          </span>
          {/* Never markdown, whatever the formatting preference says: this is the command
              line, and a command line shows what was typed. Highlighting still applies -
              a match must be visible wherever it was counted. */}
          {!foreman && (
            <span className="pty-command">
              {textHits.length > 0 ? (
                <Highlighted text={m.text} hits={textHits} currentKey={currentKey} />
              ) : (
                prose
              )}
            </span>
          )}
          {remote && <span className="pty-remote-tag">{remoteTurnTag(m.clientPlatform)}</span>}
          {m.presentation?.kind === "spoken" && <small className="turn-spoken">Spoken</small>}
          {!foreman && <ConversationTimestamp at={m.ts} className="pty-time" />}
        </p>
        {m.presentation?.kind === "spoken" && <ReceivedMessage text={m.presentation.received} />}
        {foreman && (
          <ForemanTerminalMessage
            text={prose}
            ts={m.ts}
            hits={textHits}
            currentKey={currentKey}
          />
        )}
        {card}
        {rest && (
          <p className="pty-commandline">
            <span className="pty-command">{rest}</span>
          </p>
        )}
        {m.tools.length > 0 && <ToolChips tools={m.tools} find={find} lines />}
        <ConversationArtifacts
          sessionId={sessionId}
          artifacts={artifacts}
          onOpenFile={onOpenFile}
          onCommentInFiles={onCommentInFiles}
          onViewInFiles={onViewInFiles}
        />
      </article>
    );
  }
  const highlight = textHits.length > 0;
  return (
    <article
      className={`pty-entry pty-agent${flashed ? " is-flashed" : ""}`}
      aria-label={who}
      data-turn-id={m.id}
    >
      <header className="pty-speaker">
        {who} / stdout
        <ConversationTimestamp at={m.ts} className="pty-time" />
      </header>
      {m.text && (
        // Wears `turn-text` as well as `pty-copy`, which is what buys the whole markdown
        // stylesheet (`.turn-text.markdown pre`, tables, headings) for free rather than a
        // second copy of it under a terminal selector. `.pty-copy` then strips the bubble
        // the chat log wants and this one does not.
        <div className={`turn-text pty-copy${richText && !highlight ? " markdown" : ""}`}>
          <TurnProse
            text={m.text}
            hits={textHits}
            currentKey={currentKey}
            richText={richText}
            onOpenFile={onOpenFile}
            filePaths={filePaths}
          />
        </div>
      )}
      {/* Lines, like the folded record's - so EVERY tool call in this rendering is drawn
          the same way. Not a nicety: the panel searches this rendering with
          `toolLineText`, and a call drawn as a chip here would be searched over text it
          does not show. */}
      {m.advisor && <AdvisorNote advisor={m.advisor} />}
      {m.tools.length > 0 && <ToolChips tools={m.tools} find={find} lines />}
      <ConversationArtifacts
        sessionId={sessionId}
        artifacts={artifacts}
        onOpenFile={onOpenFile}
        onCommentInFiles={onCommentInFiles}
        onViewInFiles={onViewInFiles}
      />
    </article>
  );
}

/**
 * A Foreman-authored terminal turn.
 *
 * It remains input on the stream: the shell prompt above says where it went, and the
 * timeline node keeps its place among the surrounding traffic. The bounded panel only
 * changes how the machine-authored payload is read. Completion reviews use the fixed
 * template's real fields; every other message stays literal beneath the same provenance
 * header, so styling never invents a verdict Foreman did not make.
 */
function ForemanTerminalMessage({
  text,
  ts,
  hits,
  currentKey,
}: {
  text: string;
  ts: number;
  hits: FindHit[];
  currentKey: string | null;
}): React.JSX.Element {
  const review = parseForemanTerminalReview(text);
  const highlighted = hits.length > 0;
  return (
    <section className="pty-foreman-message" aria-label="Foreman message">
      <header className="pty-foreman-head">
        <span className="pty-foreman-mark" aria-hidden>◆</span>
        <span className="pty-foreman-badge">Foreman</span>
        <span className="pty-foreman-status">
          {review ? "review · needs work" : "automated turn"}
        </span>
        <ConversationTimestamp at={ts} className="pty-time" />
      </header>
      {highlighted ? (
        <div className="pty-foreman-copy">
          <Highlighted text={text} hits={hits} currentKey={currentKey} />
        </div>
      ) : review ? (
        <div className="pty-foreman-review">
          <p className="pty-foreman-intro">{review.intro}</p>
          <p className="pty-foreman-request">{review.request}</p>
          <p className="pty-foreman-summary">{review.summary}</p>
          <div className="pty-foreman-findings">
            {review.findings.map((finding) => (
              <section className="pty-foreman-finding" key={finding.number}>
                <header className="pty-foreman-finding-head">
                  <span>{finding.number}.</span>
                  <span className="pty-foreman-kind">[{finding.kind}]</span>
                  <strong>{finding.path}</strong>
                </header>
                <p>
                  <span>What&apos;s missing:</span> {finding.detail}
                </p>
                <p>
                  <span>Suggested fix:</span> {finding.fix}
                </p>
              </section>
            ))}
          </div>
          <p className="pty-foreman-safety">{review.safety}</p>
        </div>
      ) : (
        <div className="pty-foreman-copy">{text}</div>
      )}
    </section>
  );
}

/**
 * A folded run of tool-only turns, as a disclosure record under the output.
 *
 * Closed by default: the mockup's point is that a stretch of tool work is ONE event to
 * the person reading, and opening it is asking for the detail. Open, it lists the literal
 * command or path per call - `toolChip().title`, the same uncapped string the chat chip
 * puts in its tooltip - because a terminal record that named `bash` nine times would be
 * the very non-information the fold exists to delete.
 *
 * The trailing `· 1m 04s` is the span between the run's first and last turn, and appears
 * only when there is more than one turn and at least a second between them. It is NOT a
 * duration for any tool: nothing in the transcript records one, and the tooltip says which
 * of the two this number is.
 */
function TerminalToolRun({
  tools,
  ts,
  endTs,
  agentLabel,
  find,
  turnIds,
  flashed,
}: {
  tools: ToolCall[];
  ts: number;
  endTs: number;
  agentLabel: string;
  find?: RowFind | null;
  turnIds: readonly string[];
  flashed?: boolean;
}): React.JSX.Element {
  const span = endTs > ts && ts > 0 ? endTs - ts : 0;
  // Open when it holds a match, because a closed record is not on screen: find counts a
  // hit the reader cannot see, and stepping onto it would scroll to nothing. Uncontrolled
  // otherwise - `open` as a starting state, so the reader's own click still wins.
  const hasHit = (find?.hits.length ?? 0) > 0;
  return (
    <details
      className={`pty-toolrun${flashed ? " is-flashed" : ""}`}
      open={hasHit || undefined}
      data-turn-ids={turnIds.join(" ")}
    >
      {/* One tooltip on the row rather than one per part: the span needs a sentence saying
          which of the two times it is, and a second bubble nested inside this one would
          fire under the same pointer. */}
      <Tooltip
        label={
          span >= 1000
            ? `Show the commands in this run · ${duration(span)} between its first and last call, which is not how long any of them took`
            : "Show the commands in this run"
        }
      >
        <summary>
          <b>
            {agentLabel} executed {tools.length} {tools.length === 1 ? "command" : "commands"}
          </b>
          {span >= 1000 && <span className="pty-span"> · {duration(span)}</span>}
          <ConversationTimestamp at={ts} className="pty-time" />
        </summary>
      </Tooltip>
      <ToolChips tools={tools} find={find} lines />
    </details>
  );
}

/**
 * The tool calls a row made, in one of two shapes.
 *
 * `chips` (the default) is the inline row the chat log has always drawn. `lines` is the
 * terminal record's list, one call per line with the literal input around the same target
 * span - and it is a VARIANT of this component rather than a component of its own on
 * purpose: hits are addressed by offset into `"<name> <detail>"`, and a second renderer
 * doing that arithmetic separately is how one of them ends up marking the wrong span.
 */
function ToolChips({
  tools,
  find,
  lines = false,
}: {
  tools: ToolCall[];
  find?: RowFind | null;
  lines?: boolean;
}): React.JSX.Element {
  // Tool calls are searchable because this is where the file paths are, and a path is
  // the single most likely thing to be looking for in an agent's transcript. The searched
  // string is the call AS RENDERED, so what matches is what the reader can see - which is
  // why the two variants search different strings: a chip shows the capped summary, a line
  // shows the literal input. `toolLineText`/`toolSearchText` are the same two projections
  // the panel hands `collectHits`, so a hit's offsets and these windows always agree.
  const matcher = find ? buildMatcher(find.query, { caseSensitive: find.caseSensitive }) : null;
  return (
    <div className={lines ? "turn-tools turn-tools-lines" : "turn-tools"}>
      {tools.map((t, i) => {
        // The name alone ("Bash", nine times over) is frame without content; the chip
        // carries what the call actually touched, and the line the literal input.
        const chip = toolChip(t);
        const chipHits = find ? find.hits.filter((h) => h.toolIndex === i) : [];
        // The one span after the name, and the ONE string it draws. Deliberately not the
        // chip's detail spliced into its own title: that split put text on screen which
        // no offset addressed, so `status --short` was readable in an opened record and
        // uncountable by find - the exact "a wrong number looks like a right one" failure
        // the find model exists to prevent.
        const target = lines ? toolLineTarget(t) : chip.detail;
        const searchText = lines ? toolLineText(t) : toolSearchText(t);
        const targetOffset = searchText.length - (target?.length ?? 0);
        // Hits are collected over "<name> <target>" but rendered as two spans, so each
        // is re-expressed in its own span's coordinates. `hitsInWindow` clips rather
        // than filters, which is what lets a match spanning the two - "read prompt" -
        // mark both halves instead of neither.
        const nameHits = hitsInWindow(chipHits, 0, chip.name.length);
        const targetHits = hitsInWindow(chipHits, targetOffset, searchText.length);
        const body = (
          <span className={`tool-chip${chipHits.length ? " has-find-hit" : ""}`}>
            <span className="tool-chip-name">
              {nameHits.length && matcher ? (
                <Highlighted text={chip.name} hits={nameHits} currentKey={find?.currentKey ?? null} />
              ) : (
                chip.name
              )}
            </span>
            {/* A real space, and only on a line. The chat chip separates its two spans with
                flex `gap`, which is a gap in the LAYOUT and not in the text - fine for a
                pill you read, wrong for a line you copy, which is the whole point of this
                record: `bash` and `git status --short` would come off the clipboard as
                `bashgit status --short`. Adding it in both variants would instead give the
                chip an anonymous flex item and a second gap. */}
            {lines && target && " "}
            {target &&
              (targetHits.length && matcher ? (
                <span className="tool-chip-detail">
                  <Highlighted
                    text={target}
                    hits={targetHits}
                    currentKey={find?.currentKey ?? null}
                  />
                </span>
              ) : (
                <span className="tool-chip-detail">{target}</span>
              ))}
          </span>
        );
        // No tooltip on a line: the line already shows what the chip's tooltip was for.
        return lines ? (
          <span key={`${t.name}-${i}`} className="tool-line">
            {body}
          </span>
        ) : (
          <Tooltip key={`${t.name}-${i}`} label={chip.title}>
            {body}
          </Tooltip>
        );
      })}
    </div>
  );
}


/** Append only turns we haven't already shown (init and append can overlap). */
function mergeById(prev: TranscriptMessage[], next: TranscriptMessage[]): TranscriptMessage[] {
  if (next.length === 0) return prev;
  const seen = new Set(prev.map((m) => m.id));
  const add = next.filter((m) => !seen.has(m.id));
  return add.length ? [...prev, ...add] : prev;
}
