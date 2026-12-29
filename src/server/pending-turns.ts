import { liveRun, LiveRunDraining } from "./live-run.ts";
import { PromptRefusedBeforeSubmit } from "./prompt-refusal.ts";
import { transferForNote, transferHold } from "./session-transfers/store.ts";
import { randomUUID } from "node:crypto";
import type { MessageSendDisposition, PendingTurn, PendingTurnImage, ServerEvent, Session, SdkSendDisposition, SteeredTurn, DeliveredTurnOrigin } from "@shared/types.ts";
import {
  AFTER_WORK_SKILLS_TURN_PREFIX, MESSAGE_INTERRUPT_WATCHDOG_MS, canSteerMessage, deliverySchedule, deliveryStage, idleOnlyTurn,
  assignSteerReceipts, supportsDeliveryAction, type MessageDeliveryAction,
} from "@shared/message-delivery.ts";
import { canMessage } from "@shared/pane.ts";
import { activePaneDialog, settledIdle } from "@shared/session.ts";
import { resolveUploadImages } from "./uploads.ts";
import { injectPrompt, interruptPaneSession, type InjectResult } from "./actions.ts";
import {
  followSpokenConversationKey, prepareSpokenTranscript, reserveSpokenHandoff,
  SPOKEN_TRANSCRIPT_CHANGED, SpokenTranscriptChanged, SpokenTranscriptUnavailable, type PreparedSpokenTranscript,
} from "./delivery-ledgers.ts";
import { getUiConfig } from "./ui-config.ts";
import type { VoiceConversationCoordinator } from "./voice/conversation.ts";
import { appendBeforeRequestLine } from "@shared/voice-direct-answers.ts";
import { ConversationMode, type ConversationTransition } from "./voice/conversation-guidance.ts";
import { markOperatorRequest, operatorAnswerLevel, operatorAnswerPolicy, operatorRequestsMarked } from "./voice/direct-answer-policy.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_TURN_PREFIX, openQuestionsNote, spokenMessageText } from "@shared/voice-delivery.ts";
import { isAgentAsk } from "@shared/async-input.ts";
import type { ReviewContinuationKind } from "./reviews.ts";
import {
  type ClaimedPendingTurn,
  claimNextPendingTurn,
  createPendingTurn,
  expeditePendingTurn,
  recordPendingTurnInterrupt,
  createReviewContinuationPendingTurn,
  createSnoozeInstructionPendingTurn,
  SNOOZE_INSTRUCTION_TURN_PREFIX,
  MESSAGE_ANSWER_TURN_PREFIX,
  afterWorkTurnOwed,
  deleteClaimedPendingTurn,
  dropStaleConversationClaim,
  failSpokenPreparation,
  retireDeliveredPendingTurnKey,
  anchorOperatorRequest,
  AWAITING_INITIAL_SDK_IDENTITY,
  deletePersistedGeminiRecoveryEvidence,
  dropQueuedAfterWorkTurn,
  dropQueuedPendingTurns,
  markPendingTurnUncertain,
  recallPendingTurn,
  recordPersistedGeminiRecoveryEvidence,
  recoverSendingPendingTurns,
  rekeyGeminiRecoveryEvidence,
  rekeyPendingTurns,
  releasePendingTurn,
  releaseUnreservedSpokenClaim,
  resolveUncertainPendingTurn,
  retryPendingTurn,
} from "./db.ts";
import { getSdkSession } from "./sdk/store.ts";
import { noteKeyFor, type Registry } from "./registry.ts";
import type { SdkTurn } from "./harness/types.ts";
import { sdkFor, sessionMessages, type SessionMessages } from "./harness/index.ts";
import { journalScoutPrompt } from "./scouts/prompt-journal.ts";
import { noteOtherSend, withdrawOtherSend, type OtherSendHandle } from "./delegated-turns.ts";
import {
  confirmReviewDelivery,
  followNativeConversationKey,
  releaseReviewDelivery,
  reserveReviewDelivery,
  stampReviewDeliveryHandoff,
} from "./review-deliveries.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { detachedResidentTurn, getResidentRun, recoverEndedResidentTurns, residentMove, residentTurnBinding, retainStaleResidentTurn, RESIDENT_OPENING_PREFIX, RESIDENT_REQUEST_PREFIX } from "./residents/store.ts";
import { INBOX_MESSAGES, INBOX_MESSAGE_TURN_PREFIX, type InboxMessageKind } from "@shared/inbox.ts";
import { INTENT_NOTICE_TURN_PREFIX } from "@shared/intent.ts";
import { isRecoveryNoteText, WORKFLOW_PUBLISH_TURN_PREFIX, WORKFLOW_RECOVERY_NOTE_TURN_PREFIX } from "@shared/workflow-recovery-moves.ts";
import { isReviewMessageTurn } from "@shared/review-message-envelope.ts";
import {
  cancelDeferredRecoveryNoteEvidence,
  confirmHumanEcho,
  expectHumanEcho,
  markHumanEchoCaptured,
  notePersonDelivery,
  confirmReservedInjection,
  recordRecoveryNoteEvidence,
  releaseHumanEcho,
  releaseInjection,
  reserveInjection,
  revokeRecoveryNoteEvidence,
  AutomatedAttributionError,
  PersonAttributionError,
  withdrawPersonDelivery,
  type HumanEchoTicket,
  type InjectionTurnEvidence,
  type PersonDelivery,
  injectionFingerprint,
} from "./injections.ts";
import { unref } from "./util/timers.ts";
import { countMatchingUserTurnsBetween } from "./workflows/context.ts";

const DEFAULT_IDLE_SETTLE_MS = 1_500;
/** How long, and how many, recalled spoken rows can still be sent back as voice requests. */
export const RECALLED_SPOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const RECALLED_SPOKEN_LIMIT = 200;
/** Why a queued after-work prompt was not delivered: task shaping was off when its turn came. */
export const AFTER_WORK_FLAG_OFF = "Task shaping was turned off before the prompt was delivered.";
/** Why an after-work turn was refused: a later launch of its task replaced the launch it was for. */
export const AFTER_WORK_SUPERSEDED = "A later launch of the task replaced the launch this after-work prompt was for.";
/**
 * Why an after-work turn was held back, not refused: whether its launch still owns it could not be
 * read. It stays queued, undelivered and unsettled, and is checked again (`afterWorkRecheckMs`).
 */
export const AFTER_WORK_UNVERIFIED = "Mission Control could not check that this after-work prompt's launch still owns it.";
const SPOKEN_PROOF_RETRY = "The transcript changed or could not be read. Retrying the spoken message.";
const SPOKEN_PROOF_RETRY_MS = 1_000;
const CONVERSATION_ENDED = "Conversation ended. Rebuilding the spoken message without its guidance.";
const DEFAULT_PICKUP_TIMEOUT_MS = 15_000;

export interface IdleSdkSender {
  sendWhenIdle(
    id: string,
    turn: SdkTurn,
    beforeSend?: () => string | null,
  ): Promise<"started" | null>;
  send(id: string, turn: SdkTurn, beforeSend?: () => string | null): Promise<SdkSendDisposition>;
  interruptForDelivery(id: string, beforeInterrupt: () => string | null): Promise<void>;
  /**
   * Whether this session's driver must not be handed a turn yet: a hibernated task's woken
   * driver before Resume binds the task to it (`SdkSupervisor.wakeBound`). Rows stay queued,
   * and the `session_upsert` the binding emits re-arms their delivery. Optional, because only
   * the supervisor has woken drivers.
   */
  holdsDelivery?(id: string): boolean;
}

export interface PendingTurnSubmitResult {
  ok: boolean;
  /**
   * A refusal that can clear without anyone acting: the outbox was still starting, or a live
   * session could not take messages at that moment. Absent on a refusal that cannot, such as a
   * session that is gone or has exited.
   */
  retryable?: boolean;
  pasted: false;
  submitVerified: false;
  delivery?: MessageSendDisposition;
  pendingTurn?: PendingTurn;
  error?: string;
}

/** What a queued message carries besides its words and the authorship prefix. */
interface QueueMessageOptions {
  utteranceId?: string;
  onQueued?: (turnId: string) => void;
  operatorRequest?: boolean;
  answerAloud?: boolean;
  answerCommand?: boolean;
  handoff?: { runId: string; joinQueue: () => void };
  scope?: "conversation";
  images?: readonly PendingTurnImage[];
}

interface PendingTurnDeps {
  conversationDelivery: () => Pick<VoiceConversationCoordinator, "guidance" | "hasGrant" | "canSteer" | "queueNotice" | "deliveryStatus" | "delivered" | "awaitRead"> | undefined;
  unseenReports: (session: Session) => string | null;
  /**
   * Text the daemon puts ahead of an operator's own words as the turn is claimed: a loop-off
   * resident's standing task, restated after a compaction (`ResidentLoop.prefaceHumanTurn`).
   * The operator's words stay `operatorWords`, so goal capture and the journal record only them.
   */
  prefaceTurn: (session: Session, turnId: string) => string | null;
  now: () => number;
  id: () => string;
  inject: typeof injectPrompt;
  idleSettleMs: number;
  pickupTimeoutMs: number;
  interruptTimeoutMs: number;
  interruptPane: typeof interruptPaneSession;
  /** Where a session's transcript is read, for noticing that a steer has been read. */
  messagesFor: (session: Session) => SessionMessages | null;
  steerReceiptPollMs: number;
  /**
   * Whether task shaping is on, read when an after-work turn is about to be delivered. A turn
   * queued while it was on is dropped rather than sent once it is off, including after a restart.
   */
  afterWorkEnabled: () => boolean;
  /** Whether an after-work turn's launch still owns it (`afterWorkTurnOwed`). */
  afterWorkTurnOwed: (turnId: string) => boolean;
  /** How long an after-work turn whose ownership could not be read waits before it is checked again. */
  afterWorkRecheckMs: number;
  /** Retire a delivered turn with its after-work prompt row and return the committed outbox key. */
  retireDelivered: typeof retireDeliveredPendingTurnKey;
}

/**
 * How often a conversation with an unread steer re-reads its transcript tail. Close to the
 * dashboard's own transcript stream, so the steered row and the turn that replaces it
 * change hands within about a second of each other. Idle whenever nothing is waiting.
 */
const DEFAULT_STEER_RECEIPT_POLL_MS = 500;
const DEFAULT_AFTER_WORK_RECHECK_MS = 1_000;
const RESIDENT_BINDING_RECHECK_MS = 1_000;
/** The first and the longest wait before a delivered turn's failed retire is tried again. */
const RETIRE_RETRY_BASE_MS = 1_000;
const RETIRE_RETRY_MAX_MS = 5 * 60_000;

/** How far one conversation's receipt scan has read its transcript. */
type QueuedSpeechRead = SteeredTurn & {
  sessionId: string;
  acceptedGeneration: number;
  matched: boolean;
  result: ReturnType<Registry["queuedSpokenRead"]>;
};

interface SteerReceiptScan {
  /** Null until the transcript can be located; the scan then reads it from the start. */
  path: string | null;
  pos: number;
  /**
   * Transcript turns already paired with a steer. A later steer can rewind `pos` over turns
   * this scan has read before, and one of those must never answer a second steer.
   */
  claimed: Set<string>;
  /** SDK-queued speech waits beyond the running turn. It is no longer an editable
   * outbox row, nor a steer to display as part of the running turn. */
  queued: Map<string, QueuedSpeechRead>;
}

interface PickupCandidate {
  sessionId: string;
  drainBoundary?: TerminalDrainBoundary;
  turn: PendingTurn;
  transition: ConversationTransition | undefined;
  boundaryAt: number;
  generation: number;
  spokenReservationId: string | null;
  callerIdentity: string | null;
  injectionSucceeded: boolean;
  pickupObserved: boolean;
  pickupObservedAt: number | null;
  ownershipUncertain: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface TerminalDrainBoundary {
  sessionId: string;
  turnId?: string;
  retryAuthorized?: boolean;
  attemptRevision?: number;
  writeBoundaryAt: number;
  activityObservedAt: number | null;
  generationFloor: number;
  completionAtFloor: number;
  priorCompletionCredited: boolean;
  passiveStartCredited: number | null;
}

interface SdkHandoff {
  sessionId: string;
  turn: ClaimedPendingTurn;
  acceptanceBoundaryCrossed: boolean;
  ownershipUncertain: boolean;
}

interface ArmedDrain {
  timer: ReturnType<typeof setTimeout>;
  /** The next idle-settle boundary or message escalation instant. */
  drainAt: number;
}

/**
 * Durable human-turn outbox shared by embedded and terminal conversations.
 *
 * Delivery follows registry evidence and the one message-delivery policy. SDK drivers
 * re-check the appropriate busy or idle boundary while accepting, and terminal
 * rows remain claimed until a hook or passive reader observes work beginning. That keeps an
 * editable row on Mission Control's side of the line and makes every ambiguous terminal
 * outcome an explicit human decision instead of an automatic duplicate.
 */
/**
 * Who WROTE a queued row, when it was not the operator. Every row is the operator's words
 * except the ones the daemon composes: a snoozed question's "carry on" instruction, the answer
 * to a message-mode question, whoever gave it, a Stuck row's fixed
 * Nudge, Continue or push message (`inbox`), and an intent notice. Those are reserved and recorded
 * as `harness` authorship like any other daemon-typed text, an intent notice as `intent`, so the
 * agent's prompt hook does not take them for the human's Goal and the scout trail does not archive
 * them as something the operator said. Authorship changes nothing about escalation: `nextDelivery` steers and
 * interrupts these rows on the same clock as an operator message.
 */
export function daemonAuthorOf(turn: PendingTurn): DeliveredTurnOrigin | null {
  if (turn.id.startsWith(INTENT_NOTICE_TURN_PREFIX)) return "intent";
  if (turn.id.startsWith(WORKFLOW_RECOVERY_NOTE_TURN_PREFIX)) return "workflow";
  return turn.id.startsWith(SNOOZE_INSTRUCTION_TURN_PREFIX)
    || turn.id.startsWith(MESSAGE_ANSWER_TURN_PREFIX)
    || turn.id.startsWith(AFTER_WORK_SKILLS_TURN_PREFIX)
    || turn.id.startsWith(RESIDENT_OPENING_PREFIX)
    || turn.id.startsWith(INBOX_MESSAGE_TURN_PREFIX)
    ? "harness"
    : null;
}

/**
 * How one outbox send was recorded before it was attempted, so a refusal can give it back.
 *
 * A row carrying a review marker reserves a delivery of its own
 * (`review-deliveries.ts`), which is what lets the conversation draw its turn as answer cards
 * and what keeps its prompt-hook echo out of the Goal, across a restart too. It is deliberately
 * NOT also noted as another send: that record would contest the very delivery it describes.
 * Every other row is noted as a send that contests a recorded delivery of the same words.
 */
type OutboxSend =
  | { kind: "review"; noteKey: string; id: string }
  | { kind: "spoken"; words: string; reservationId: string | null }
  | { kind: "other"; handle: OtherSendHandle };

function recordOutboxSend(session: Session, turn: PendingTurn): OutboxSend {
  if (turn.spokenWords !== undefined) {
    return { kind: "spoken", words: turn.spokenWords, reservationId: null };
  }
  const conversation = { key: noteKeyFor(session), transcript: sessionMessages(session) };
  // Only a row the daemon queued about a review: an operator's message that happens to begin
  // with the marker line is the operator's, and is noted like any other send.
  const id = isReviewMessageTurn(turn) ? reserveReviewDelivery(conversation, turn.text, session.workCycle) : null;
  return id ? { kind: "review", noteKey: conversation.key, id } : { kind: "other", handle: noteOtherSend(conversation, turn.text) };
}

/** Both transports run this guard immediately before the write. Only a current, stamped
 * attempt may reserve a transcript occurrence. A crash before the guard leaves no reservation. */
function handoffSpokenTurn(send: OutboxSend, session: Session, turn: PendingTurn, generation: number, now: number,
  prepared?: PreparedSpokenTranscript, sdkInput?: SdkTurn): string | null {
  if (send.kind !== "spoken" || send.reservationId !== null) return null;
  const conversation = { key: turn.noteKey, transcript: sessionMessages(session), session };
  try {
    const row = reserveSpokenHandoff(conversation, turn, send.words,
      sdkInput !== undefined && sdkFor(session.agent)?.clientMessageIds === true, generation, now, prepared);
    if (!row) return "The spoken turn is no longer claimed for delivery.";
    send.reservationId = row.id;
    if (sdkInput && row.messageId) sdkInput.clientMessageId = row.messageId;
    return null;
  } catch (error) {
    if (error instanceof SpokenTranscriptChanged) return error.message;
    throw error;
  }
}

/** Positive evidence that nothing landed: give the record back. */
function withdrawOutboxSend(send: OutboxSend): void {
  if (send.kind === "review") releaseReviewDelivery(send.noteKey, send.id);
  else if (send.kind === "other") withdrawOtherSend(send.handle);
  // Spoken reservations are withdrawn in the same transaction that requeues the claim.
}

/**
 * Record that a review delivery was accepted. The acceptance itself is already a fact the runtime
 * reported: a failed bookkeeping write must not turn it into a transport failure, which would make
 * an accepted answer retryable (SDK) or strand a pasted one without its pickup timeout (terminal).
 * The row stays reserved but unconfirmed, which binding already treats as a delivery that may
 * have landed.
 */
function confirmReviewSend(noteKey: string, id: string, options: Parameters<typeof confirmReviewDelivery>[2]): void {
  try {
    confirmReviewDelivery(noteKey, id, options);
  } catch (err) {
    console.error(`[pending-turns] could not record review delivery ${id} as confirmed:`, errorMessage(err));
  }
}

export class PendingTurnManager {
  private readonly deps: PendingTurnDeps;
  private readonly conversation = new ConversationMode(() => getUiConfig(false).operatorName);
  private readonly draining = new Set<string>();
  /** After-work turns a delivery guard held back because their launch could not be checked. */
  private readonly unverifiedAfterWork = new Set<string>();
  /** A native read can arrive while durable retirement is backing off. */
  private readonly retiringSpeech = new Map<string, "unread" | "read">();
  /** Failed database settlements retried by reservation or turn id. */
  private readonly settlementRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly idleTimers = new Map<string, ArmedDrain>();
  private readonly pickup = new Map<string, PickupCandidate>();
  private readonly terminalDrainBoundaries = new Map<string, Set<TerminalDrainBoundary>>();
  private readonly sdkHandoffs = new Map<string, SdkHandoff>();
  private readonly interruptions = new Map<string, { turn: PendingTurn; cancel: () => void }>();
  private readonly interruptHolds = new Map<string, number>();
  private readonly activeDeliveries = new Map<string, Promise<void>>();
  private readonly resetPreserve = new Map<string, Set<string>>();
  private readonly knownKeys = new Map<string, string>();
  private readonly steerScans = new Map<string, SteerReceiptScan>();
  /**
   * Spoken rows recalled into a composer, by their old turn id: the conversation each was queued
   * for and when it was recalled. Sending the recalled draft, edited or not, is still the
   * operator's voice request (`submitRecalled`). Tab-scoped like the draft that holds the id, so
   * a restart forgets them and the draft goes out typed.
   */
  private readonly recalledSpoken = new Map<string, { noteKey: string; at: number }>();
  private steerTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private stopped = false;

  constructor(
    private readonly registry: Registry,
    private readonly sdk: IdleSdkSender,
    deps: Partial<PendingTurnDeps> = {},
  ) {
    this.deps = {
      conversationDelivery: deps.conversationDelivery ?? (() => undefined),
      unseenReports: deps.unseenReports ?? (() => null),
      prefaceTurn: deps.prefaceTurn ?? (() => null),
      now: deps.now ?? Date.now,
      id: deps.id ?? randomUUID,
      inject: deps.inject ?? injectPrompt,
      idleSettleMs: deps.idleSettleMs ?? DEFAULT_IDLE_SETTLE_MS,
      pickupTimeoutMs: deps.pickupTimeoutMs ?? DEFAULT_PICKUP_TIMEOUT_MS,
      interruptTimeoutMs: deps.interruptTimeoutMs ?? MESSAGE_INTERRUPT_WATCHDOG_MS,
      interruptPane: deps.interruptPane ?? interruptPaneSession,
      messagesFor: deps.messagesFor ?? sessionMessages,
      steerReceiptPollMs: deps.steerReceiptPollMs ?? DEFAULT_STEER_RECEIPT_POLL_MS,
      afterWorkEnabled: deps.afterWorkEnabled ?? (() => featureEnabled("task-shaping")),
      afterWorkTurnOwed: deps.afterWorkTurnOwed ?? afterWorkTurnOwed,
      afterWorkRecheckMs: deps.afterWorkRecheckMs ?? DEFAULT_AFTER_WORK_RECHECK_MS,
      retireDelivered: deps.retireDelivered ?? retireDeliveredPendingTurnKey,
    };
  }

  /** Begin recovery and delivery only after the daemon has won its loopback port. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    recoverSendingPendingTurns(this.deps.now());
    recoverEndedResidentTurns();
    this.unsubscribe = this.registry.subscribe((event) => this.observe(event));
    for (const session of this.registry.sessionList()) {
      followSpokenConversationKey(session.id, session.id, noteKeyFor(session));
      this.knownKeys.set(session.id, noteKeyFor(session));
      this.registry.refreshPendingTurns(noteKeyFor(session));
      this.observeSession(this.registry.getSession(session.id) ?? session);
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const armed of this.idleTimers.values()) clearTimeout(armed.timer);
    for (const candidate of this.pickup.values()) {
      if (candidate.timer) clearTimeout(candidate.timer);
    }
    this.idleTimers.clear();
    this.pickup.clear();
    for (const timer of this.settlementRetries.values()) clearTimeout(timer);
    this.settlementRetries.clear();
    this.retiringSpeech.clear();
    this.terminalDrainBoundaries.clear();
    this.sdkHandoffs.clear();
    if (this.steerTimer) clearTimeout(this.steerTimer);
    this.steerTimer = null;
    this.steerScans.clear();
  }

  /** Retain submitted turns until pickup and completion are observed or their owner leaves. */
  hasInFlightTerminalWork(): boolean {
    return this.pickup.size > 0 || this.terminalDrainBoundaries.size > 0;
  }

  /** Register before writing and return a release for a confirmed refusal of this paste. */
  retainTerminalSubmission(sessionId: string, writeBoundaryAt: number, turnId?: string, attemptRevision?: number): (() => void) | undefined {
    if (this.stopped || liveRun.deadline === null) return;
    const session = this.registry.getSession(sessionId);
    if (!session || session.runtime !== "terminal") return;
    const key = noteKeyFor(session);
    const boundary: TerminalDrainBoundary = {
      sessionId, turnId, attemptRevision, writeBoundaryAt, activityObservedAt: null,
      generationFloor: (session.workCycle?.generation ?? 0) + (session.workCycle?.active ? 1 : 0),
      completionAtFloor: session.workCycle?.completedAt ?? session.lastActivity ?? writeBoundaryAt - 1,
      priorCompletionCredited: false,
      passiveStartCredited: session.state === "idle" ? this.registry.passiveTurnStartedAt(session) : null,
    };
    this.addTerminalDrainBoundary(key, boundary);
    this.cancelIdleTimer(key);
    return () => {
      const currentKey = this.knownKeys.get(sessionId) ?? key;
      if (this.removeTerminalDrainBoundaries(currentKey, entry => entry === boundary)) this.scheduleDrain(currentKey);
    };
  }

  private addTerminalDrainBoundary(key: string, boundary: TerminalDrainBoundary): void {
    const boundaries = this.terminalDrainBoundaries.get(key) ?? new Set<TerminalDrainBoundary>();
    boundaries.add(boundary);
    this.terminalDrainBoundaries.set(key, boundaries);
  }

  private removeTerminalDrainBoundaries(key: string, remove: (boundary: TerminalDrainBoundary) => boolean): boolean {
    const boundaries = this.terminalDrainBoundaries.get(key);
    if (!boundaries) return false;
    const size = boundaries.size;
    for (const boundary of boundaries) {
      if (remove(boundary)) boundaries.delete(boundary);
    }
    if (!boundaries.size) this.terminalDrainBoundaries.delete(key);
    return boundaries.size !== size;
  }

  /**
   * Establish reset as a delivery boundary before reset policy clears durable rows.
   *
   * A queued row is safe for reset to discard. A row whose SDK handoff or terminal paste
   * may already have crossed is not: settle the active delivery and return its id so reset
   * retains the resulting `uncertain` row for explicit operator resolution.
   */
  async invalidateForReset(sessionId: string): Promise<readonly string[]> {
    const session = this.registry.getSession(sessionId);
    if (!session) return [];
    const key = noteKeyFor(session);
    const preserve = this.resetPreserve.get(sessionId) ?? new Set<string>();
    for (const turn of session.pendingTurns) {
      if (turn.state === "uncertain") preserve.add(turn.id);
    }
    this.resetPreserve.set(sessionId, preserve);
    this.cancelIdleTimer(key);
    this.removeTerminalDrainBoundaries(key, entry => entry.sessionId === sessionId);

    const active = this.activeDeliveries.get(sessionId);
    if (active) {
      try {
        await active;
      } catch {
        // Delivery owns its durable transition. Reset still performs the defensive pickup
        // check below in case an unexpected failure left a terminal candidate behind.
      }
    }

    const current = this.registry.getSession(sessionId);
    // An accepted turn may have installed this boundary just before the reset marker became
    // visible. Reset owns all later work, so an old turn must not hold its new outbox closed.
    this.removeTerminalDrainBoundaries(key, entry => entry.sessionId === sessionId);
    if (this.steerScans.get(key)?.queued.size) {
      this.scanSteerReceiptsFor(key);
      this.reconcileQueuedReads(key);
    }
    for (const turn of current?.pendingTurns ?? []) {
      if (turn.state === "uncertain") preserve.add(turn.id);
    }

    const candidate = this.pickup.get(key);
    if (candidate) {
      if (candidate.sessionId === sessionId) {
        this.markResetUncertain(
          sessionId,
          candidate.turn,
          "Session reset began after terminal delivery may have crossed its write boundary.",
        );
      } else {
        candidate.ownershipUncertain = true;
        preserve.add(candidate.turn.id);
      }
    }
    const sdkHandoff = this.sdkHandoffs.get(key);
    if (sdkHandoff) {
      if (sdkHandoff.sessionId === sessionId) {
        this.markResetUncertain(
          sessionId,
          sdkHandoff.turn,
          "Session reset began while the SDK was accepting this message.",
        );
      } else {
        sdkHandoff.ownershipUncertain = true;
        preserve.add(sdkHandoff.turn.id);
      }
    }
    return [...preserve];
  }

  /** Resume a safely refused queued row only after reset's registry marker is gone. */
  finishReset(sessionId: string): void {
    if (this.registry.sessionResetInProgress(sessionId)) return;
    this.resetPreserve.delete(sessionId);
    const session = this.registry.getSession(sessionId);
    if (session) this.scheduleDrain(noteKeyFor(session));
  }

  /** Queue one message in the operator's words. */
  submit(sessionId: string, text: string, operatorRequest = false, answerAloud?: boolean, answerCommand?: boolean, images?: readonly PendingTurnImage[]): PendingTurnSubmitResult {
    return this.queueMessage(sessionId, text, "", { operatorRequest, answerAloud, answerCommand, images });
  }

  submitResidentHandoff(sessionId: string, text: string, joinQueue: () => void, runId: string): PendingTurnSubmitResult {
    return this.queueMessage(sessionId, text, "", { handoff: { runId, joinQueue } });
  }

  submitSpoken(sessionId: string, words: string, utteranceId: string, onQueued?: (turnId: string) => void,
    scope?: "conversation"): PendingTurnSubmitResult {
    return this.queueMessage(sessionId, words, VOICE_TURN_PREFIX, { utteranceId, onQueued, operatorRequest: true, scope });
  }

  /**
   * The operator's composer send of a draft recalled from `recalledTurnId`. A recalled spoken
   * message stays the operator's voice request, edited or not (the operator's decision), and goes
   * back out under a fresh capture id because a capture id enters the outbox once. Another
   * conversation's row, a typed row, or one this daemon no longer remembers is a typed send.
   */
  submitRecalled(sessionId: string, text: string, recalledTurnId: string, answerAloud?: boolean, answerCommand?: boolean, images?: readonly PendingTurnImage[]): PendingTurnSubmitResult {
    let recalled = this.recalledSpoken.get(recalledTurnId);
    // Expiry is judged here too: pruning runs only when a later recall is stored.
    if (recalled && this.deps.now() - recalled.at > RECALLED_SPOKEN_TTL_MS) {
      this.recalledSpoken.delete(recalledTurnId);
      recalled = undefined;
    }
    const session = this.registry.getSession(sessionId);
    if (!recalled || !session || recalled.noteKey !== noteKeyFor(session)) {
      return this.submit(sessionId, text, true, answerAloud, answerCommand, images);
    }
    // Spent the moment the outbox row commits, before the registry refresh that follows it can
    // throw: a retried send of the same draft must not queue a second voice row.
    return this.queueMessage(sessionId, text, VOICE_TURN_PREFIX, {
      utteranceId: this.deps.id(),
      onQueued: () => { this.recalledSpoken.delete(recalledTurnId); },
      operatorRequest: true,
      answerAloud,
      answerCommand,
      images,
    });
  }

  /**
   * Queue a Stuck row's fixed Nudge, Continue or push message (`inbox`). The manager chooses
   * both the words and the turn id, so the row is always recorded as daemon-written
   * (`daemonAuthorOf`): a caller asks for a kind and cannot send other words under that
   * authorship, or these words as the operator's.
   */
  submitInboxMessage(sessionId: string, kind: InboxMessageKind): PendingTurnSubmitResult {
    return this.queueMessage(sessionId, INBOX_MESSAGES[kind], INBOX_MESSAGE_TURN_PREFIX);
  }

  /**
   * Queue an intent notice (`src/server/intent/notice.ts`, its one caller). Queued like a composer
   * message, so a busy session gets it behind its current turn; authored `intent`.
   */
  submitIntentNotice(sessionId: string, text: string): PendingTurnSubmitResult {
    // `onQueued` runs only once the row has committed. A refresh observer that throws after that
    // has not unqueued the notice, which the drain still delivers, so it is accepted rather than
    // recorded as skipped. A composer send keeps throwing there: its draft survives to retry.
    let queued: string | null = null;
    try {
      return this.queueMessage(sessionId, text, INTENT_NOTICE_TURN_PREFIX, {
        onQueued: (id) => { queued = id; },
      });
    } catch (error) {
      if (queued === null) throw error;
      console.error(`[intent] notice ${queued} queued, but refreshing ${sessionId} failed:`,
        error instanceof Error ? error.message : String(error));
      return { ok: true, pasted: false, submitVerified: false, delivery: "pending" };
    }
  }

  /**
   * Queue the hidden workflow recovery note (`src/server/workflows/recovery-notifier.ts`, its one
   * caller). Queued like a composer message, so a busy session gets it behind its current turn;
   * authored `workflow`, so it is never captured as the operator's Goal.
   */
  submitWorkflowRecoveryNote(sessionId: string, text: string): PendingTurnSubmitResult {
    // As `submitIntentNotice`: once the row has committed, a refresh observer that throws has not
    // unqueued the note, so it is accepted. Failures before insertion still throw and stay retryable.
    let queued: string | null = null;
    try {
      return this.queueMessage(sessionId, text, WORKFLOW_RECOVERY_NOTE_TURN_PREFIX, {
        onQueued: (id) => { queued = id; },
      });
    } catch (error) {
      if (queued === null) throw error;
      console.error(`[workflow] recovery note ${queued} queued, but refreshing ${sessionId} failed:`,
        error instanceof Error ? error.message : String(error));
      return { ok: true, pasted: false, submitVerified: false, delivery: "pending" };
    }
  }

  /** The one queueing path both kinds of message share; `idPrefix` is the authorship mark. */
  private queueMessage(sessionId: string, text: string, idPrefix: string,
    options: QueueMessageOptions = {}): PendingTurnSubmitResult {
    const { utteranceId, onQueued, operatorRequest = false, answerAloud, answerCommand, handoff, scope, images } = options;
    if (!this.started) {
      return {
        ok: false,
        pasted: false,
        submitVerified: false,
        error: "pending turns are still starting",
      };
    }
    const session = this.registry.getSession(sessionId);
    if (!session) {
      return { ok: false, pasted: false, submitVerified: false, error: "no such session" };
    }
    if (!canMessage(session) || session.state === "exited") {
      return {
        ok: false,
        pasted: false,
        submitVerified: false,
        error: "this session cannot receive messages",
      };
    }
    const trimmed = text.trim();
    if (!trimmed && !images?.length) {
      return { ok: false, pasted: false, submitVerified: false, error: "message is empty" };
    }
    const conversationIdentity = scope === "conversation" ? this.registry.operatorReplyIdentity(sessionId) : null;
    if (scope && !conversationIdentity) {
      return { ok: false, pasted: false, submitVerified: false, error: "The conversation recipient changed." };
    }
    const answerPolicy = scope ?? (operatorRequest ? operatorAnswerPolicy(text, utteranceId === undefined ? "typed" : "voice", answerAloud ?? answerCommand) : null);
    const pendingTurn = createPendingTurn({
      ...(conversationIdentity && { conversationIdentity }),
      ...(images?.length && { images }),
      joinQueue: handoff?.joinQueue,
      ...(operatorRequest && { operatorTarget: { sessionId, residentTaskId: session.task?.id, answerChoice: answerAloud, answerCommand,
        answerPolicy, answerLevel: scope ? null : operatorAnswerLevel(text, answerPolicy) } }),
      id: handoff ? RESIDENT_REQUEST_PREFIX + handoff.runId : `${idPrefix}${utteranceId ?? this.deps.id()}`,
      ...(utteranceId !== undefined && { spokenWords: text, spokenSessionId: session.id }),
      noteKey: noteKeyFor(session),
      text,
      now: this.deps.now(),
    });
    // Replays can find a row already sending. Subscribe before registry observers or the drain can settle it.
    try {
      try {
        onQueued?.(pendingTurn.id);
      } finally {
        this.registry.refreshPendingTurns(pendingTurn.noteKey);
      }
    } catch (error) {
      // A subscriber can interrupt normal observation after the commit.
      // Recover only this row, using the same live delivery decision.
      if (scope === "conversation") {
        let live = this.registry.getSession(sessionId);
        if (!live?.pendingTurns.some(turn => turn.id === pendingTurn.id)) {
          this.registry.refreshPendingTurns(pendingTurn.noteKey);
          live = this.registry.getSession(sessionId);
        }
        const row = live?.pendingTurns.find(turn => turn.id === pendingTurn.id);
        if (live && row) this.publishSpokenWait(live, row);
      }
      throw error;
    } finally {
      // The row has committed. An observer of the refreshed session that throws can stop this
      // manager's own observer from seeing it, so arm the drain here either way.
      this.scheduleDrain(pendingTurn.noteKey);
    }
    return {
      ok: true,
      pasted: false,
      submitVerified: false,
      delivery: "pending",
      pendingTurn,
    };
  }

  /**
   * Queue the answer to a review whose blocking MCP result channel was canceled.
   *
   * Unlike an ordinary composer submit, the idempotency key is the review itself. The DB
   * inserts the pending turn and stamps the review in one transaction, so startup recovery
   * can call this again without duplicating the human's answer.
   *
   * `snooze-instruction` is the other review message this outbox carries: the "carry on"
   * instruction of a question snoozed after its wait had already ended. It has its own turn id
   * and its own stamp on the review, so it can never take the answer's place.
   */
  submitReviewContinuation(
    reviewId: string,
    sessionId: string,
    text: string,
    kind: ReviewContinuationKind = "answer",
  ): PendingTurnSubmitResult {
    if (!this.started) {
      return {
        ok: false,
        pasted: false,
        submitVerified: false,
        error: "pending turns are still starting",
      };
    }
    const session = this.registry.getSession(sessionId);
    if (!session) {
      return { ok: false, pasted: false, submitVerified: false, error: "no such session" };
    }
    if (!canMessage(session) || session.state === "exited") {
      return {
        ok: false,
        pasted: false,
        submitVerified: false,
        error: "this session cannot receive messages",
      };
    }
    const queue = kind === "snooze-instruction"
      ? createSnoozeInstructionPendingTurn
      : createReviewContinuationPendingTurn;
    const pendingTurn = queue({
      reviewId,
      noteKey: noteKeyFor(session),
      text,
      now: this.deps.now(),
    });
    if (!pendingTurn) {
      return { ok: true, pasted: false, submitVerified: false, delivery: "pending" };
    }
    this.registry.refreshPendingTurns(pendingTurn.noteKey);
    this.scheduleDrain(pendingTurn.noteKey);
    return {
      ok: true,
      pasted: false,
      submitVerified: false,
      delivery: "pending",
      pendingTurn,
    };
  }

  /**
   * Queue a turn the daemon wrote. `create` inserts it, together with whatever records that it
   * is owed, in one transaction, and answers null when it is no longer owed; nothing is queued
   * then. Delivered like any other row, through the one drain.
   */
  submitDaemonTurn(
    sessionId: string,
    create: (noteKey: string, now: number) => PendingTurn | null,
  ): PendingTurnSubmitResult {
    if (!this.started) {
      return { ok: false, retryable: true, pasted: false, submitVerified: false, error: "pending turns are still starting" };
    }
    const session = this.registry.getSession(sessionId);
    if (!session) return { ok: false, pasted: false, submitVerified: false, error: "no such session" };
    if (session.state === "exited") {
      return { ok: false, pasted: false, submitVerified: false, error: "this session cannot receive messages" };
    }
    if (!canMessage(session)) {
      return { ok: false, retryable: true, pasted: false, submitVerified: false, error: "this session cannot receive messages" };
    }
    const pendingTurn = create(noteKeyFor(session), this.deps.now());
    if (!pendingTurn) return { ok: true, pasted: false, submitVerified: false, delivery: "pending" };
    this.registry.refreshPendingTurns(pendingTurn.noteKey);
    this.scheduleDrain(pendingTurn.noteKey);
    return { ok: true, pasted: false, submitVerified: false, delivery: "pending", pendingTurn };
  }

  recall(sessionId: string, id: string, revision: number): PendingTurn | null {
    if (!this.started) return null;
    const session = this.registry.getSession(sessionId);
    if (!session) return null;
    const key = noteKeyFor(session);
    const heldVoiceTurn = this.registry.voiceRouter?.isHeldTurn(id) && featureEnabled("voice");
    const recalled = recallPendingTurn(key, id, revision, heldVoiceTurn);
    if (recalled) {
      if (recalled.spokenWords !== undefined) {
        this.rememberRecalledSpoken(recalled.id, key);
        this.registry.voiceRouter?.settleSpoken(recalled.id, "cancelled");
      }
      this.registry.refreshPendingTurns(key);
    }
    return recalled;
  }

  private rememberRecalledSpoken(id: string, noteKey: string): void {
    const now = this.deps.now();
    for (const [turnId, entry] of this.recalledSpoken) {
      if (now - entry.at > RECALLED_SPOKEN_TTL_MS) this.recalledSpoken.delete(turnId);
    }
    this.recalledSpoken.set(id, { noteKey, at: now });
    // Oldest first: a Map iterates in insertion order.
    for (const turnId of this.recalledSpoken.keys()) {
      if (this.recalledSpoken.size <= RECALLED_SPOKEN_LIMIT) break;
      this.recalledSpoken.delete(turnId);
    }
  }

  expedite(sessionId: string, id: string, revision: number, action: "steer" | "interrupt"): boolean {
    const session = this.registry.getSession(sessionId);
    if (!this.started || this.stopped || !session || !this.canDeliver(session)) return false;
    if (!supportsDeliveryAction(session, action)) return false;
    // An unresolved handoff must be reconciled before another instruction can pass it.
    if (session.pendingTurns.some((turn) => turn.state !== "queued")) return false;
    const updated = expeditePendingTurn(noteKeyFor(session), id, revision, action, this.deps.now());
    if (!updated) return false;
    this.registry.refreshPendingTurns(updated.noteKey);
    this.scheduleDrain(updated.noteKey);
    return true;
  }

  /** Keep normal Stop ahead of deadline delivery until its outcome is known. */
  pauseForInterrupt(sessionId: string): () => void {
    this.interruptHolds.set(sessionId, (this.interruptHolds.get(sessionId) ?? 0) + 1);
    const session = this.registry.getSession(sessionId);
    if (session) this.cancelIdleTimer(noteKeyFor(session));
    return () => {
      const remaining = (this.interruptHolds.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.interruptHolds.set(sessionId, remaining);
      else this.interruptHolds.delete(sessionId);
      const current = this.registry.getSession(sessionId);
      if (current) this.scheduleDrain(noteKeyFor(current));
    };
  }

  /**
   * Drop everything still waiting to be delivered to this session, and say how much went.
   *
   * `recall`'s bulk sibling, and the queue half of the interrupt gesture: stopping the turn
   * while leaving the outbox armed would restart, seconds later, exactly the work the
   * operator just stopped - so the two are one act. It is runtime-independent, which is why
   * it lives on the manager rather than in either arm of the interrupt's runtime fan-out.
   *
   * Only `queued` rows go; `sending` and `uncertain` are left alone for the reasons
   * `dropQueuedPendingTurns` states. This is not a recall: the text is discarded rather
   * than handed back to a composer, because the operator is about to type a replacement
   * and a queue that reappeared in the box would be in the way of it.
   */
  dropQueued(sessionId: string): number {
    if (!this.started) return 0;
    const session = this.registry.getSession(sessionId);
    if (!session) return 0;
    const key = noteKeyFor(session);
    // This claim has only requested interruption; its text has not entered the runtime.
    // An ordinary Stop still owns that unsent replacement and must prevent it restarting
    // work as soon as the interrupted turn reports idle.
    const interruption = this.interruptions.get(sessionId);
    let dropped = 0;
    if (interruption) {
      interruption.cancel();
      if (deleteClaimedPendingTurn(interruption.turn.id, interruption.turn.revision)) dropped++;
    }
    dropped += dropQueuedPendingTurns(key);
    if (dropped > 0) {
      const spoken = session.pendingTurns.filter(turn => turn.spokenWords !== undefined);
      this.registry.refreshPendingTurns(key);
      const remaining = this.registry.getSession(sessionId)?.pendingTurns;
      for (const turn of spoken) {
        if (!remaining?.some(row => row.id === turn.id)) this.registry.voiceRouter?.settleSpoken(turn.id, "cancelled");
      }
    }
    return dropped;
  }

  retry(sessionId: string, id: string, revision: number): PendingTurn | null {
    if (!this.started) return null;
    const session = this.registry.getSession(sessionId);
    if (!session) return null;
    const key = noteKeyFor(session);
    const row = session.pendingTurns.find((turn) => turn.id === id);
    if (!row || row.noteKey !== key) return null;
    const retried = retryPendingTurn(id, revision, this.deps.now());
    if (retried) {
      // Retry authorizes another idle delivery, not a claim that the earlier turn finished.
      for (const boundary of this.terminalDrainBoundaries.get(key) ?? []) {
        if (boundary.sessionId === sessionId && boundary.turnId === id) boundary.retryAuthorized = true;
      }
      this.registry.refreshPendingTurns(key);
      this.scheduleDrain(key);
    }
    return retried;
  }

  resolve(sessionId: string, id: string, revision: number): boolean {
    if (!this.started) return false;
    const session = this.registry.getSession(sessionId);
    if (!session) return false;
    const key = noteKeyFor(session);
    const row = session.pendingTurns.find((turn) => turn.id === id);
    if (!row || row.noteKey !== key) return false;
    const resolved = resolveUncertainPendingTurn(id, revision, this.deps.now());
    if (resolved) {
      // Mark sent prevents replay but is not evidence that the submitted turn completed.
      if (row.spokenWords !== undefined) this.registry.confirmSpokenDelivery(row.id, "marked-sent");
      this.registry.refreshPendingTurns(key);
      this.scheduleDrain(key);
    }
    return resolved;
  }

  private observe(event: ServerEvent): void {
    if (event.type === "resident_run_remove") {
      // Ending residency can retire queued turns without closing the session.
      for (const session of this.registry.sessionList()) {
        if (session.pendingTurns.some(turn => residentTurnBinding(turn.id)?.id === event.id)) {
          this.registry.refreshPendingTurns(noteKeyFor(session));
        }
      }
      return;
    }
    if (event.type === "voice_state" && event.state.mode === "off") this.conversation.clear();
    if (event.type === "session_remove") {
      this.conversation.clear(event.id);
      const key = this.knownKeys.get(event.id);
      this.knownKeys.delete(event.id);
      if (key) {
        this.removeTerminalDrainBoundaries(key, boundary => boundary.sessionId === event.id);
        const owner = this.registry.sessionForNoteKey(key);
        if (owner) this.observeSession(owner);
        else if (!transferForNote(key)) {
          this.reconcileQueuedReads(key);
          this.registry.forgetSteers(key);
        }
      }
      return;
    }
    if (event.type === "session_upsert") this.observeSession(event.session);
    if (event.type === "voice_roster") {
      for (const target of event.roster) {
        const session = target.sessionId && this.registry.getSession(target.sessionId);
        if (session) this.syncSpokenReceipts(session);
      }
    }
    if (event.type === "review_upsert" && event.review.status === "pending" && event.review.filedByVoiceAt != null) {
      // Filing a plan releases the call without changing the session’s pending review count.
      const session = this.registry.getSession(event.review.sessionId);
      if (session) {
        this.syncSpokenReceipts(session);
        this.scheduleDrain(noteKeyFor(session));
      }
    }
    if (event.type === "feature_flags") {
      if (!featureEnabled("voice") || !featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)) this.conversation.clear();
      for (const session of this.registry.liveSessions()) {
        if (!session.pendingTurns.some(row => row.spokenWords !== undefined)) continue;
        // Disabling Voice cleared the receipts. A held turn can outlive its call sign.
        if (featureEnabled("voice")) this.syncSpokenReceipts(session);
        this.scheduleDrain(noteKeyFor(session));
      }
    }
  }

  private syncSpokenReceipts(session: Session): void {
    if (session.pendingTurns.some(turn => turn.state === "queued" && turn.spokenWords !== undefined)) {
      this.registry.voiceRouter?.syncQueuedTurns(session, this.registry.hasPendingReviewCall(session.id));
    }
  }

  /** The same decision gates the initial notice, a retry and audio handoff. */
  private waitingStatus(session: Session, row: PendingTurn, next = this.nextSpokenDelivery(session)) {
    if (row.state !== "queued" || row.spokenWords === undefined) return null;
    if (next?.turn.id === row.id && (next.action === "idle" || next.action === "steer")) return null;
    return this.spokenBlocked(session, row) ? "blocked" : "queued";
  }

  private nextSpokenDelivery(session: Session) {
    const key = noteKeyFor(session);
    return this.pickup.has(key) || transferForNote(key) ? null : this.nextDelivery(session);
  }

  private publishSpokenWait(session: Session, turn: PendingTurn, next = this.nextSpokenDelivery(session)) {
    const status = this.waitingStatus(session, turn, next);
    if (!status) return;
    const { id } = turn;
    const sessionId = session.id;
    this.deps.conversationDelivery()?.queueNotice(sessionId, id, status, () => {
      const live = this.registry.getSession(sessionId);
      const row = live?.pendingTurns.find(turn => turn.id === id);
      return !this.stopped && !!live && !!row && this.waitingStatus(live, row) === status;
    });
  }

  private observeSession(session: Session): void {
    this.syncSpokenReceipts(session);
    const key = noteKeyFor(session);
    const call = session.pendingTurns.some(row => row.spokenWords !== undefined) ? this.deps.conversationDelivery() : undefined;
    if (call && session.pendingTurns.some(row => row.spokenWords !== undefined && call.hasGrant(session.id, row.id))) {
      // Report a wait only when the outbox cannot take this row now. Re-evaluate
      // after refusal, a competing enqueue, or a gate opening before the timer fires.
      const next = this.nextSpokenDelivery(session);
      for (const row of session.pendingTurns) {
        if (row.spokenWords === undefined || row.state === "sending") continue;
        if (row.state === "uncertain") {
          call.deliveryStatus(session.id, row.id, "uncertain");
          continue;
        }
        this.publishSpokenWait(session, row, next);
      }
    }
    const previousKey = this.knownKeys.get(session.id);
    this.knownKeys.set(session.id, key);
    if (previousKey !== key) followSpokenConversationKey(session.id, previousKey ?? session.id, key);
    // A recall made before the session's first native binding follows that binding, as the spoken
    // ledger does. A later key change is a new conversation, and its old recalls stay behind.
    if ((previousKey ?? session.id) === session.id && key !== session.id) {
      for (const recalled of this.recalledSpoken.values()) {
        if (recalled.noteKey === session.id) recalled.noteKey = key;
      }
    }
    if (previousKey && previousKey !== key) {
      if (previousKey !== session.id) this.conversation.clear(session.id);
      if (previousKey !== session.id) this.reconcileQueuedReads(previousKey);
      this.registry.moveSteeredTurns(previousKey, key);
      // Review deliveries follow a session id becoming its native key, never a `/clear`.
      followNativeConversationKey(session.id, previousKey, key);
      const scan = this.steerScans.get(previousKey);
      if (scan) {
        this.steerScans.delete(previousKey);
        this.steerScans.set(key, scan);
      }
      this.moveConversationKey(session.id, previousKey, key);
    }
    if (this.steerScans.get(key)?.queued.size) {
      this.scanSteerReceiptsFor(key);
      this.reconcileQueuedReads(key, session);
    }
    if (steerReadWindowClosed(session) && this.registry.hasSteeredTurns(key)) {
      // Read once more first: an agent that wrote the steer and finished its turn inside one
      // poll interval has a receipt waiting, and clearing without it would drop its label.
      this.scanSteerReceiptsFor(key);
      for (const unread of this.registry.steeredTurns(key)) {
        this.unconfirmedSteer(session.id, unread.id);
      }
      this.registry.clearSteeredTurns(key);
      if (!this.steerScans.get(key)?.queued.size) this.steerScans.delete(key);
    }
    const sdkHandoff = this.sdkHandoffs.get(key);
    if (sdkHandoff && sdkHandoff.sessionId !== session.id && session.state !== "exited") {
      sdkHandoff.ownershipUncertain = true;
    }
    this.settleTerminalDrainBoundaries(key, session);
    const candidate = this.pickup.get(key);
    if (candidate && candidate.sessionId !== session.id && session.state !== "exited") {
      candidate.ownershipUncertain = true;
      return;
    }
    const observedAt = candidate ? this.pickupActivityAt(session, candidate.boundaryAt) : null;
    if (candidate && candidate.sessionId === session.id && observedAt !== null) {
      candidate.pickupObserved = true;
      candidate.pickupObservedAt = Math.max(
        candidate.pickupObservedAt ?? candidate.boundaryAt,
        observedAt,
      );
      // A reset owns the session now. Evidence that arrives while injection is settling is
      // provisional until deliverTerminal records the reset-safe uncertain transition.
      if (
        candidate.injectionSucceeded &&
        !this.registry.sessionResetInProgress(session.id)
      ) {
        this.completePickup(session.id, candidate.turn);
      }
      return;
    }
    this.scheduleDrain(key);
  }

  private pickupActivityAt(session: Session, boundaryAt: number): number | null {
    if (!session.stateConfirmed) return null;
    const startedAt = this.registry.passiveTurnStartedAt(session);
    if (startedAt !== null && startedAt >= boundaryAt) return startedAt;
    return session.state === "working" && (session.lastActivity ?? 0) >= boundaryAt
      ? session.lastActivity
      : null;
  }

  private terminalBoundarySettled(session: Session, boundary: TerminalDrainBoundary): boolean {
    if (session.state === "exited") return false;
    const observedAt = this.pickupActivityAt(session, boundary.writeBoundaryAt);
    if (observedAt !== null) {
      boundary.activityObservedAt = Math.max(boundary.activityObservedAt ?? boundary.writeBoundaryAt, observedAt);
    }
    if (boundary.activityObservedAt === null || !session.stateConfirmed || session.state !== "idle" ||
        (session.lastActivity ?? 0) < boundary.activityObservedAt) return false;
    // A passive read can contain a whole fast turn. Its native start distinguishes a
    // fresh completion from another poll (or a late hook) of that same completed turn.
    // After spending a completion, require a native start after it: the transcript
    // may report the already-credited hook's turn for the first time only later.
    const passiveStart = this.registry.passiveTurnStartedAt(session);
    if (passiveStart !== null) return passiveStart >= boundary.writeBoundaryAt &&
      (!boundary.priorCompletionCredited || passiveStart > boundary.completionAtFloor) &&
      passiveStart !== boundary.passiveStartCredited && (session.lastActivity ?? 0) >= boundary.completionAtFloor;
    if (session.workCycle) return session.workCycle.generation > boundary.generationFloor;
    return boundary.activityObservedAt > boundary.completionAtFloor;
  }

  private settleTerminalDrainBoundaries(key: string, session: Session): void {
    const boundaries = this.terminalDrainBoundaries.get(key);
    if (!boundaries) return;
    const owned = Array.from(boundaries).filter(boundary => boundary.sessionId === session.id);
    const settled = owned.map(boundary => this.terminalBoundarySettled(session, boundary));
    if (!settled[0]) return;
    // Generic lifecycle evidence is not a receipt for several physical writes. Spend
    // this completion once, in submission order; every other hold still owes a turn.
    const generation = session.workCycle?.generation ?? 0;
    const normalizedCompletion = generation > owned[0]!.generationFloor;
    boundaries.delete(owned[0]!);
    for (const boundary of owned.slice(1)) {
      // Reserve one generation for passive-only credit as well. A late hook for that
      // same turn must not spend the passive completion again on the next write.
      boundary.generationFloor = Math.max(generation, boundary.generationFloor + (normalizedCompletion ? 0 : 1));
      boundary.completionAtFloor = session.lastActivity ?? boundary.completionAtFloor;
      boundary.priorCompletionCredited = true;
      boundary.passiveStartCredited = this.registry.passiveTurnStartedAt(session);
      boundary.activityObservedAt = null;
    }
    if (!boundaries.size) this.terminalDrainBoundaries.delete(key);
  }

  private moveTerminalDrainBoundaries(sessionId: string, fromKey: string, toKey: string): void {
    this.removeTerminalDrainBoundaries(fromKey, boundary => {
      if (boundary.sessionId !== sessionId) return false;
      const session = this.registry.getSession(sessionId);
      // Generations are local to the conversation key. Moving a hold grants no credit
      // for completions the destination had already recorded before this terminal joined.
      boundary.generationFloor = session?.workCycle?.generation ?? 0;
      boundary.completionAtFloor = session?.workCycle?.completedAt ?? session?.lastActivity ?? boundary.completionAtFloor;
      boundary.passiveStartCredited = session?.state === "idle" ? this.registry.passiveTurnStartedAt(session) : null;
      this.addTerminalDrainBoundary(toKey, boundary);
      return true;
    });
  }

  private moveConversationKey(sessionId: string, fromKey: string, toKey: string): void {
    this.cancelIdleTimer(fromKey);
    // Direct submissions follow their terminal even when the durable queues cannot be combined.
    this.moveTerminalDrainBoundaries(sessionId, fromKey, toKey);
    const candidate = this.pickup.get(fromKey);
    const sdkHandoff = this.sdkHandoffs.get(fromKey);
    if (
      (candidate && candidate.sessionId !== sessionId) ||
      (sdkHandoff && sdkHandoff.sessionId !== sessionId)
    ) {
      if (candidate) candidate.ownershipUncertain = true;
      if (sdkHandoff) sdkHandoff.ownershipUncertain = true;
      return;
    }
    // The first native key names the same conversation. On a later change, keep the
    // packet's original key in SQLite and in flight so the transport guards reject it.
    const keepPrefix = fromKey === sessionId ? null : WORKFLOW_PUBLISH_TURN_PREFIX;
    const follows = (turn: PendingTurn) => !keepPrefix || !turn.id.startsWith(keepPrefix);
    if (!rekeyPendingTurns(fromKey, toKey, this.deps.now(), keepPrefix)) {
      return;
    }
    try {
      rekeyGeminiRecoveryEvidence(fromKey, toKey);
    } catch (err) {
      console.error(`[pending-turns] could not rekey Gemini recovery evidence from ${fromKey} to ${toKey}:`, errorMessage(err));
    }
    if (candidate && follows(candidate.turn)) {
      this.pickup.delete(fromKey);
      candidate.turn.noteKey = toKey;
      this.pickup.set(toKey, candidate);
    }
    if (sdkHandoff && follows(sdkHandoff.turn)) {
      this.sdkHandoffs.delete(fromKey);
      sdkHandoff.turn.noteKey = toKey;
      this.sdkHandoffs.set(toKey, sdkHandoff);
    }
    this.registry.refreshPendingTurns(fromKey);
    this.registry.refreshPendingTurns(toKey);
  }

  /**
   * Every delivery precondition except the wait.
   *
   * Deliberately split from `readyToDrain`: the two ask different questions. This one asks
   * whether a drain is still COMING, and it stays true throughout the settle window that
   * `readyToDrain` is false during. That distinction is the whole reason the timer exists,
   * because an idle transition always arrives carrying `lastActivity === now` - so a session
   * is never settled at the instant it reports being idle. Arming on `readyToDrain` would
   * refuse the timer at exactly the moment it is needed, and an embedded session, whose
   * driver events are the only thing that ever pokes its card, would never ask again.
   */
  private terminalRetryAuthorized(session: Session, boundary: TerminalDrainBoundary, selectedTurnId?: string): boolean {
    return selectedTurnId === boundary.turnId && boundary.retryAuthorized === true && boundary.sessionId === session.id &&
      session.pendingTurns.some(turn => turn.id === boundary.turnId && (turn.state === "queued" || turn.state === "sending"));
  }

  private canDrain(session: Session, ownTurnId?: string, retryTurnId?: string): boolean {
    return (
      !this.stopped &&
      !Array.from(this.terminalDrainBoundaries.get(noteKeyFor(session)) ?? [])
        .some(boundary => !this.terminalRetryAuthorized(session, boundary, retryTurnId) && (!ownTurnId || boundary.turnId !== ownTurnId)) &&
      session.stateConfirmed &&
      session.state === "idle" &&
      // `activePaneDialog`, not the raw field, because that helper is where this codebase
      // keeps the one notion of "a menu is covering this session" - the reply box, the
      // attention buckets, Foreman's responder and the skills reload all ask it, and its
      // own contract says readers ask here rather than reading the field. This gate was
      // the last caller reading it directly, which left the DISPLAY of a held row and the
      // rule that holds it derived from two different expressions.
      //
      // The swap cannot loosen delivery. The two differ only for `exited` and `stopping`,
      // and the `state === "idle"` conjunct above already refuses both - so wherever this
      // clause can decide anything, the field and the helper return the same value.
      // `test/pending-turn-manager.test.ts` pins that over the whole `SessionState` union
      // rather than leaving it as an argument someone has to re-derive.
      activePaneDialog(session) === null &&
      !this.registry.sessionResetInProgress(session.id) &&
      !this.interruptHolds.has(session.id) &&
      // Paused: hold every row where it is. Lifting the pause emits a `session_upsert`, and
      // that is what re-arms the drain - so a message typed while paused is delivered on resume.
      !session.pause &&
      // Woken and not yet bound to its task: held the same way, and re-armed by the binding.
      !this.sdk.holdsDelivery?.(session.id) &&
      canMessage(session)
    );
  }

  /**
   * A row as its escalation clock should read it. Steer and interrupt deadlines count from
   * `createdAt`, so a message queued during a long pause would otherwise be overdue the moment
   * the pause lifts and interrupt the turn it resumed. Rows older than the last resume count
   * from the resume instead, which gives them the same quiet minute any new message gets.
   */
  private rebased(session: Session, row: PendingTurn): PendingTurn {
    // Read from the registry, where `PauseManager` keeps it - and restores it on start - so a
    // daemon restart just after a resume does not make every held message overdue at once.
    const resumedAt = this.registry.sessionResumedAt(session.id);
    return resumedAt !== null && row.createdAt < resumedAt ? { ...row, createdAt: resumedAt } : row;
  }

  /** Shared safety gates; only steering is allowed to relax the idle requirement. */
  private canDeliver(session: Session): boolean {
    // Idle delivery waits for the boundary to settle. Only a confirmed working owner
    // whose submissions all have pickup evidence can steer or interrupt beforehand.
    const key = noteKeyFor(session);
    for (const boundary of this.terminalDrainBoundaries.get(key) ?? []) {
      if (session.state === "idle" && this.terminalRetryAuthorized(session, boundary, boundary.turnId)) continue;
      if (session.state !== "working" || boundary.sessionId !== session.id || boundary.activityObservedAt === null) return false;
    }
    return !this.stopped && !this.interruptHolds.has(session.id) && session.stateConfirmed &&
      !session.pause && !this.sdk.holdsDelivery?.(session.id) &&
      (session.state === "idle" || session.state === "working") &&
      activePaneDialog(session) === null &&
      !this.registry.sessionResetInProgress(session.id) && canMessage(session) &&
      this.registry.sessionForNoteKey(key)?.id === session.id;
  }

  /**
   * The stage each queued row would act on now, in enqueue order.
   *
   * A refused steer has not crossed acceptance and may resume - including by escalating -
   * when its blocker clears. An attempted interruption is different: the attempt is recorded
   * before the request leaves, so a message stops one turn at most however that attempt ends,
   * and a repeat is an explicit operator action.
   */
  private stages(session: Session): { turn: PendingTurn; at: number; action: MessageDeliveryAction }[] {
    return session.pendingTurns.flatMap((row) => {
      if (residentTurnBinding(row.id) || this.spokenBlocked(session, row) || row.interruptAttemptedAt != null) return [];
      const stage = deliveryStage(session, this.rebased(session, row), this.deps.now());
      return stage ? [{ turn: row, ...stage }] : [];
    });
  }

  private spokenBlocked(session: Session, turn: PendingTurn): boolean {
    return turn.spokenWords !== undefined && (!featureEnabled("voice") || this.registry.hasPendingReviewCall(session.id));
  }

  // The outbox starts before SDK restore finishes. An opening may already
  // be committed while its recorded launch grant still awaits verification.
  private residentTurnStatus(session: Session, turn: Pick<PendingTurn, "id">): "ready" | "waiting" | "stale" | "verify-binding" {
    const binding = residentTurnBinding(turn.id);
    if (!binding) return "ready";
    const { id, request } = binding;
    const run = getResidentRun(id)?.run;
    const move = residentMove(id);
    // A send refused at SDK acceptance can return to the queue after endRun.
    if (run && run.endedAt !== null && move?.settled) return "stale";
    if (!run || run.taskId !== session.task?.id || !move?.settled
      || (request && !move.queued) || !move.targetSession || !move.identity || this.registry.getTask(run.taskId)?.sessionId !== session.id
      || !session.agentSessionId) return "waiting";
    const episode = this.registry.recordedWorkEpisodeForSession(session.id);
    if (move.identity.conversationId !== session.agentSessionId) {
      const sdk = getSdkSession(session.id);
      return episode && !episode.awaitingAgentRebind && episode.agentSessionId === session.agentSessionId
        && sdk?.taskId === run.taskId && sdk.agentSessionId === session.agentSessionId ? "stale" : "verify-binding";
    }
    if (!episode || episode.awaitingAgentRebind || episode.agentSessionId !== session.agentSessionId) return "waiting";
    if (move.targetSession !== session.id || move.identity.episodeId !== episode.episodeId) return "stale";
    // A live directory change and its SDK write can arrive in either order.
    // Neither observation alone authorizes delivery or retirement.
    const sdk = getSdkSession(session.id);
    if (!session.cwd || sdk?.taskId !== run.taskId || sdk.agentSessionId !== session.agentSessionId
      || sdk.cwd !== session.cwd) return "verify-binding";
    if (move.identity.cwd !== session.cwd) return "stale";
    if (run.control.authorizedAt === null || move.revoked) return "ready";
    const grant = this.registry.sessionControlGrant(session.id);
    return grant?.grantId === id && grant.scope === move.scope ? "ready" : "waiting";
  }

  private canSteerSpoken(session: Session, turn: PendingTurn): boolean {
    const head = session.pendingTurns[0];
    // Only the initial row and its first claim can steer. A released claim must drain at idle.
    return head?.id === turn.id && head.revision === turn.revision && head.state === turn.state &&
      turn.revision === (turn.state === "sending" ? 1 : 0) && session.workCycle?.logicalKey === turn.noteKey &&
      !!this.deps.conversationDelivery()?.canSteer(session, turn.id);
  }

  private nextDelivery(session: Session):
    | { turn: PendingTurn; at: number; action: "idle" | MessageDeliveryAction }
    | { turn: Pick<PendingTurn, "id" | "noteKey" | "revision">; at: number; action: "retain-resident-turn" }
    | { turn: Pick<PendingTurn, "id" | "noteKey" | "revision">; at: number; action: "verify-binding" }
    | null {
    if (!this.canDeliver(session)) return null;
    if (session.task?.kind === "resident" && session.agentSessionId) {
      const detached = detachedResidentTurn(session.task.id, session.agentSessionId);
      if (detached) {
        const status = this.residentTurnStatus(session, detached);
        if (status === "stale") return { turn: detached, at: this.deps.now(), action: "retain-resident-turn" };
        if (status === "verify-binding" && !session.pendingTurns.length) {
          return { turn: detached, at: this.deps.now(), action: status };
        }
      }
    }
    if (session.pendingTurns.some((turn) => turn.state !== "queued")) return null;
    const first = session.pendingTurns.find(turn => !this.spokenBlocked(session, turn));
    if (!first) return null;
    if (residentTurnBinding(first.id)) {
      const status = this.residentTurnStatus(session, first);
      if (status === "verify-binding") return { turn: first, at: this.deps.now(), action: status };
      if (status === "stale") return { turn: first, at: this.deps.now(), action: "retain-resident-turn" };
      if (status !== "ready" || !this.canDrain(session)) return null;
      return { turn: first, at: (session.lastActivity ?? session.firstSeen) + this.deps.idleSettleMs, action: "idle" };
    }
    // The live grant is for the head row in this running cycle only. It never
    // edits deliveryMode, and a released claim has a different revision.
    if (first.spokenWords !== undefined && canSteerMessage(session) && this.canSteerSpoken(session, first)) {
      return { turn: first, at: first.createdAt, action: "steer" };
    }
    const stages = this.stages(session);
    const due = stages.find(stage => stage.at <= this.deps.now());
    // An explicit retry is the only row allowed through its unresolved submission
    // boundary. An unrelated older queued row must not prevent that authorized retry,
    // and cannot borrow its exemption. Without that boundary, ordinary order is unchanged.
    const boundaries = this.terminalDrainBoundaries.get(noteKeyFor(session));
    const idleRetry = session.state === "idle" && boundaries && session.pendingTurns.find(turn =>
      !this.spokenBlocked(session, turn) && !residentTurnBinding(turn.id) &&
      Array.from(boundaries).some(boundary => this.terminalRetryAuthorized(session, boundary, turn.id)) &&
      this.canDrain(session, undefined, turn.id));
    const selected = idleRetry || due?.turn || first;
    if (this.canDrain(session, undefined, selected.id)) {
      const turn = selected;
      const idleAt = (session.lastActivity ?? session.firstSeen) + this.deps.idleSettleMs;
      const retryAt = turn.spokenWords !== undefined && turn.lastError === SPOKEN_PROOF_RETRY ? turn.updatedAt + SPOKEN_PROOF_RETRY_MS : 0;
      return { turn, at: Math.max(idleAt, retryAt), action: "idle" };
    }
    // A terminal can still show old idle evidence while a previous paste awaits pickup.
    // That is not proof of a running turn that may be interrupted.
    if (session.state !== "working") return null;
    // A row still inside its quiet first minute may not pass one whose minute is up. Among
    // due rows keep enqueue order, even after restart.
    return due ?? stages.reduce<{ turn: PendingTurn; at: number; action: MessageDeliveryAction } | null>(
      (best, stage) => !best || stage.at < best.at ? stage : best, null);
  }

  /**
   * The earliest escalation still ahead of us, which is what a refused or not-yet-due
   * message needs a timer for. A turn that has gone silent emits no event that would
   * re-arm one, and that is exactly the turn the three-minute interruption exists for.
   */
  private nextEscalationAt(session: Session): number | null {
    if (!this.canDeliver(session) || session.pendingTurns.some((turn) => turn.state !== "queued")) return null;
    const ahead = session.pendingTurns
      .filter((row) => row.interruptAttemptedAt == null)
      .flatMap((row) => deliverySchedule(session, this.rebased(session, row)).map((stage) => stage.at))
      .filter((at) => at > this.deps.now());
    return ahead.length ? Math.min(...ahead) : null;
  }

  private readyToDrain(session: Session, ownTurnId?: string, retryTurnId?: string): boolean {
    return (
      this.canDrain(session, ownTurnId, retryTurnId) &&
      settledIdle(session, this.deps.now(), this.deps.idleSettleMs)
    );
  }

  private scheduleDrain(key: string): void {
    if (this.stopped || this.draining.has(key) || this.pickup.has(key) || transferForNote(key)) return;
    const session = this.registry.sessionForNoteKey(key);
    const next = session ? this.nextDelivery(session) : null;
    if (!next) { this.cancelIdleTimer(key); return; }
    this.armDrain(key, next.at);
  }

  /**
   * Recompute after every relevant event. Output may move an idle boundary, but must never
   * extend a message's escalation instant or delay an explicit Steer now request.
   */
  private armDrain(key: string, drainAt: number): void {
    const armed = this.idleTimers.get(key);
    if (armed) {
      if (armed.drainAt === drainAt) return;
      clearTimeout(armed.timer);
    }
    const timer = unref(
      setTimeout(() => {
        this.idleTimers.delete(key);
        void this.drain(key);
      }, Math.max(0, drainAt - this.deps.now())),
    );
    this.idleTimers.set(key, { timer, drainAt });
  }

  private cancelIdleTimer(key: string): void {
    const armed = this.idleTimers.get(key);
    if (!armed) return;
    clearTimeout(armed.timer);
    this.idleTimers.delete(key);
  }

  private drain(key: string): Promise<void> {
    const session = this.registry.sessionForNoteKey(key);
    if (!session) return Promise.resolve();
    const existing = this.activeDeliveries.get(session.id);
    if (existing) return existing;
    const active = this.drainOne(key);
    this.activeDeliveries.set(session.id, active);
    void active.then(
      () => {
        if (this.activeDeliveries.get(session.id) === active) {
          this.activeDeliveries.delete(session.id);
        }
      },
      () => {
        if (this.activeDeliveries.get(session.id) === active) {
          this.activeDeliveries.delete(session.id);
        }
      },
    );
    return active;
  }

  private async drainOne(key: string): Promise<void> {
    if (!liveRun.allowsStart()) return;
    using _operation = liveRun.track();
    if (this.stopped || this.draining.has(key) || this.pickup.has(key) || transferForNote(key)) return;
    const session = this.registry.sessionForNoteKey(key);
    if (!session) return;
    const next = this.nextDelivery(session);
    if (!next || next.at > this.deps.now()) {
      // Woke inside a settle window that moved after this timer was armed. Re-arm instead
      // of returning: nothing re-polls an embedded session on the outbox's behalf, so a
      // dropped claim here is a queued row that never leaves.
      this.scheduleDrain(key);
      return;
    }
    if (next.action === "verify-binding") {
      // The SDK write need not emit a session event.
      this.armDrain(key, this.deps.now() + RESIDENT_BINDING_RECHECK_MS);
      return;
    }
    if (next.action === "retain-resident-turn") {
      if (retainStaleResidentTurn(next.turn.id, next.turn.revision, next.turn.noteKey, session)) {
        this.registry.refreshPendingTurns(next.turn.noteKey);
        this.scheduleDrain(key);
      }
      return;
    }
    // An after-work prompt is task shaping's, and follows its flag at delivery as well as when it
    // was written: queued while the flag was on, it is dropped, never sent, once it is off. One a
    // later launch's shaping commit superseded is dropped the same way. Either may have happened
    // while a delivery held it, which the delivery guards refused and released. One whose launch
    // could not be checked is neither claimed nor dropped: it is checked again shortly.
    const afterWorkRefusal = this.afterWorkRefusal(next.turn);
    if (afterWorkRefusal === AFTER_WORK_UNVERIFIED) {
      this.armDrain(key, this.deps.now() + this.deps.afterWorkRecheckMs);
      return;
    }
    if (afterWorkRefusal) {
      if (dropQueuedAfterWorkTurn(next.turn.id, afterWorkRefusal)) {
        this.registry.refreshPendingTurns(key);
        this.scheduleDrain(key);
      }
      return;
    }
    this.draining.add(key);
    let turn: ClaimedPendingTurn | null = null;
    try {
      turn = claimNextPendingTurn(key, this.deps.now(), next.turn, words => spokenMessageText(words, {
        openQuestions: openQuestionsNote(this.registry.outstandingReviews(session.id).filter(isAgentAsk)),
        unseenReports: this.deps.unseenReports(session),
      }));
      if (!turn) return;
      if (this.changedRecipient(session.id, turn)) {
        this.rejectStaleConversation(turn);
        return;
      }
      const operatorRequest = turn.operatorSessionId === session.id && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG);
      const call = turn.answerPolicy === "conversation";
      const guidance = operatorRequest && call && this.deps.conversationDelivery()?.guidance(session.id, turn.id);
      // The request line asks the agent for a spoken version, so it rides only while one could be heard.
      if (operatorRequest && (guidance || operatorRequestsMarked())) {
        const policy = call && !guidance ? null : turn.answerPolicy;
        turn = { ...turn, operatorWords: turn.spokenWords ?? turn.text, text: markOperatorRequest(turn.text, turn.id, policy, turn.answerLevel) };
      }
      // A daemon turn or a review answer is never prefaced: a review envelope must stay the turn's
      // first line. An owed restatement rides on the operator's next message instead.
      const preface = daemonAuthorOf(turn) || isReviewMessageTurn(turn) ? null : this.deps.prefaceTurn(session, turn.id);
      if (preface !== null) turn = { ...turn, operatorWords: turn.operatorWords ?? turn.spokenWords ?? turn.text, text: `${preface}\n\n${turn.text}` };
      let transition: ConversationTransition | undefined;
      this.registry.refreshPendingTurns(key);
      try {
        if (next.action === "interrupt") await this.interruptAndWait(session, turn);
        if (operatorRequest) {
          // Resolve guidance at delivery time, then
          // fingerprint the final text used by both SDK and terminal delivery.
          if (guidance) {
            turn = { ...turn, text: appendBeforeRequestLine(turn.text, guidance) };
            this.guided.add(turn);
          } else if (!call && turn.spokenWords !== undefined) {
            const conversation = this.conversation.prepare(session.id, turn.spokenWords, turn.text);
            turn = { ...turn, text: conversation.text };
            transition = conversation.transition;
          }
          const transcript = this.deps.messagesFor(session);
          const snapshot = transcript?.read.snapshot?.(transcript.path);
          anchorOperatorRequest(turn.id, turn.revision, snapshot?.fileId ?? null, snapshot?.size ?? 0, injectionFingerprint(turn.text));
        }
      } catch (err) {
        releasePendingTurn(turn.id, turn.revision, errorMessage(err), this.deps.now());
        this.registry.refreshPendingTurns(key);
        return;
      }
      let prepared: PreparedSpokenTranscript | undefined;
      if (turn.spokenWords !== undefined) {
        const transcript = sessionMessages(session);
        if (transcript) {
          try {
            prepared = await prepareSpokenTranscript(key, transcript, turn.text,
              session.runtime === "sdk" && next.action !== "steer" && sdkFor(session.agent)?.clientMessageIds === true, this.deps.now());
          } catch (error) {
            if (error instanceof SpokenTranscriptUnavailable || error instanceof SpokenTranscriptChanged) this.spokenPreparationFailed(turn);
            else this.releaseRefused(turn, null, errorMessage(error));
            this.registry.refreshPendingTurns(key);
            return;
          }
        }
      }
      if (session.runtime === "sdk") await this.deliverSdk(session, turn, next.action === "steer", transition, prepared);
      else await this.deliverTerminal(session, turn, transition, prepared);
    } finally {
      this.draining.delete(key);
      // Steering may leave state unchanged, and a fast terminal turn may finish before
      // injection returns. Wake eligible input after retirement without another event;
      // a refused or uncertain delivery must never become a retry loop.
      const current = this.registry.sessionForNoteKey(key);
      const following = current ? this.nextDelivery(current) : null;
      const retiredId = turn?.id;
      const retired = !!retiredId && !!current && !current.pendingTurns.some((row) => row.id === retiredId);
      // A guard's held-back mark is consumed by every delivery that ends, so none outlives its turn.
      const recheckAfterWork = !!retiredId && this.unverifiedAfterWork.delete(retiredId);
      // The episode can change inside the serialized SDK acceptance guard.
      // A positively refused handoff turn is queued again and can now be retained.
      if (following?.action === "retain-resident-turn" || following?.action === "verify-binding") {
        this.scheduleDrain(key);
      } else if (next.action === "steer" && turn?.spokenWords !== undefined && following?.action === "idle") {
        // Idle may have arrived inside the serialized guard, while draining suppressed its wake.
        this.scheduleDrain(key);
      } else if (retired && following && (session.runtime === "terminal" || next.action === "steer" || following.action !== "idle")) {
        this.scheduleDrain(key);
      } else if (!retired && current) {
        // The row is still queued: a refusal, or a stage that did not finish the message.
        // Arm the escalation that is still ahead of it rather than waiting for an event a
        // silent turn will never produce. Nothing here re-tries a due stage, so a refusal
        // that keeps refusing cannot become a loop. A changed transcript revision or an
        // unverified after-work launch needs another check even if the session stays quiet.
        if (following?.turn.id === retiredId && following?.turn.lastError === SPOKEN_PROOF_RETRY) {
          this.armDrain(key, following.at);
        } else if (recheckAfterWork) {
          this.armDrain(key, this.deps.now() + this.deps.afterWorkRecheckMs);
        } else {
          const escalation = this.nextEscalationAt(current);
          if (escalation != null) this.armDrain(key, escalation);
        }
      }
    }
  }

  // The persisted recipient outlives a hangup. Never infer it from the current owner of a note key.
  private changedRecipient(sessionId: string, turn: ClaimedPendingTurn): boolean {
    return turn.answerPolicy === "conversation" && (turn.operatorSessionId !== sessionId ||
      !turn.conversationIdentity || turn.conversationIdentity !== this.registry.operatorReplyIdentity(sessionId));
  }

  private rejectStaleConversation(turn: ClaimedPendingTurn, failures = 0): void {
    try {
      if (!dropStaleConversationClaim(turn)) return;
    } catch (error) {
      console.warn(`[pending-turns] could not retire obsolete conversation turn ${turn.id}:`, errorMessage(error));
      if (!this.stopped) this.retrySettlement(`conversation:${turn.spokenClaimId}`, failures,
        () => this.rejectStaleConversation(turn, failures + 1));
      return;
    }
    this.registry.voiceRouter?.settleSpoken(turn.id, {
      outcome: "failed", detail: "This session started new work. Your spoken message was not sent.",
    });
    this.registry.refreshPendingTurns(turn.noteKey);
    if (!this.stopped) this.armDrain(turn.noteKey, this.deps.now());
  }

  private spokenPreparationFailed(turn: ClaimedPendingTurn, settlementFailures = 0): void {
    const now = this.deps.now();
    let result: ReturnType<typeof failSpokenPreparation>;
    try {
      result = failSpokenPreparation(turn, now, SPOKEN_PROOF_RETRY);
    } catch (error) {
      console.warn(`[pending-turns] could not settle failed spoken preparation for ${turn.id}:`, errorMessage(error));
      if (!this.stopped) this.retrySettlement(`preparation:${turn.spokenClaimId}`, settlementFailures,
        () => this.spokenPreparationFailed(turn, settlementFailures + 1));
      return;
    }
    if (!result) return;
    if (result.exhausted && turn.operatorSessionId) this.deps.conversationDelivery()?.deliveryStatus(turn.operatorSessionId, turn.id, "failed");
    if (result.exhausted) this.registry.voiceRouter?.settleSpoken(turn.id, {
      outcome: "failed", detail: "Transcript verification failed after three attempts. Nothing was sent. Repeat the spoken message to try again.",
    });
    this.registry.refreshPendingTurns(result.noteKey);
    if (!this.stopped) this.armDrain(result.noteKey, result.exhausted ? now : now + SPOKEN_PROOF_RETRY_MS);
  }

  private confirmNativeRead(id: string) {
    if (this.retiringSpeech.has(id)) this.retiringSpeech.set(id, "read");
    else this.registry.confirmSpokenDelivery(id, "native-read");
  }

  private unconfirmedSteer(sessionId: string, id: string) {
    if (!id.startsWith(VOICE_TURN_PREFIX)) return;
    this.registry.voiceRouter?.settleSpoken(id, { outcome: "failed", detail: "The agent accepted the message, but reading it could not be confirmed." });
    this.deps.conversationDelivery()?.deliveryStatus(sessionId, id, "uncertain");
  }

  /** The transcript can lead the driver. Keep a match across the accepting
   * turn and the gap before the SDK publishes the consuming generation. */
  private reconcileQueuedReads(key: string, session?: Session) {
    const scan = this.steerScans.get(key);
    if (!scan) return;
    for (const [id, row] of scan.queued) {
      const result = session?.id === row.sessionId
        ? this.registry.queuedSpokenRead(session, row.acceptedGeneration, row.matched)
        : "unconfirmed";
      if (result === "pending") continue;
      // The requesting scan can be synchronous. Settle its result before
      // publishing any notifications that might re-enter the outbox.
      row.result = result;
      scan.queued.delete(id);
      if (result === "unconfirmed") this.unconfirmedSteer(row.sessionId, id);
      else {
        this.deps.conversationDelivery()?.delivered(row.sessionId, id, result);
        this.confirmNativeRead(id);
      }
    }
    if (!scan.queued.size && !this.registry.hasSteeredTurns(key)) this.steerScans.delete(key);
  }

  private transcriptEnd(session: Session) {
    try {
      const located = this.deps.messagesFor(session);
      const size = located ? located.read.size(located.path) : null;
      return located && size !== null ? { path: located.path, pos: size } : null;
    } catch {
      return null;
    }
  }

  /** Start, or keep, reading this conversation's transcript for the steers it holds. */
  private watchSteerReceipt(key: string, from: Pick<SteerReceiptScan, "path" | "pos"> | null): SteerReceiptScan {
    let scan = this.steerScans.get(key);
    if (!scan || (from && scan.path !== from.path)) {
      scan = { path: from?.path ?? null, pos: from?.pos ?? 0, claimed: new Set(), queued: scan?.queued ?? new Map() };
      this.steerScans.set(key, scan);
    } else if (from && from.pos < scan.pos) {
      // The scan kept reading for an earlier steer while this one's `send` was in flight,
      // and the agent may already have written this steer's line behind the cursor. Rewind
      // to where the transcript ended before this send; `claimed` keeps the turns it passes
      // again from answering a steer twice.
      scan.pos = from.pos;
    }
    if (!this.steerTimer && !this.stopped) {
      this.steerTimer = unref(setTimeout(() => this.scanSteerReceipts(), this.deps.steerReceiptPollMs));
    }
    return scan;
  }

  /**
   * Retire every steer the agent has now read.
   *
   * The transcript is the receipt: the agent writes a user message there when it takes it,
   * so a steer leaves the moment that line exists, during the turn that read it. Reads only
   * what was appended since the last pass, and runs only while something is waiting; a
   * steer whose line never appears still leaves when its turn ends (`observeSession`).
   */
  private scanSteerReceipts(): void {
    this.steerTimer = null;
    if (this.stopped) return;
    for (const key of Array.from(this.steerScans.keys())) this.scanSteerReceiptsFor(key);
    if (this.steerScans.size > 0) {
      this.steerTimer = unref(setTimeout(() => this.scanSteerReceipts(), this.deps.steerReceiptPollMs));
    }
  }

  /** One pass over one conversation's transcript: retire every steer it now shows. */
  private scanSteerReceiptsFor(key: string): void {
    const scan = this.steerScans.get(key);
    if (!scan) return;
    const waiting = [...this.registry.steeredTurns(key), ...Array.from(scan.queued.values()).filter(row => !row.matched)];
    if (waiting.length === 0) {
      if (!scan.queued.size) this.steerScans.delete(key);
      return;
    }
    const session = this.registry.sessionForNoteKey(key);
    let messages;
    try {
      const located = session ? this.deps.messagesFor(session) : null;
      if (!located) return;
      if (scan.path !== located.path) {
        scan.path = located.path;
        scan.pos = 0;
      }
      const size = located.read.size(located.path);
      if (size === null || size === scan.pos) return;
      // Rewritten under us: the offset names a byte that no longer exists.
      if (size < scan.pos) scan.pos = 0;
      const read = located.read.appended(located.path, scan.pos);
      scan.pos = read.pos;
      messages = read.messages;
    } catch {
      return; // unreadable this pass; the next one, or the turn's end, settles it
    }
    const paired = assignSteerReceipts(waiting, messages, scan.claimed);
    for (const messageId of paired.values()) scan.claimed.add(messageId);
    for (const id of paired.keys()) {
      const queued = scan.queued.get(id);
      if (queued) queued.matched = true;
      else if (id.startsWith(VOICE_TURN_PREFIX)) this.confirmNativeRead(id);
    }
    if (paired.size > 0) this.registry.retireSteeredTurns(key, paired, this.deps.now());
    this.reconcileQueuedReads(key, session);
  }

  /**
   * Say whose words a row carries before anything else of its send: a daemon-written row is
   * reserved as such (`reserveInjection`), and the operator's own words are announced as a
   * person's (`notePersonDelivery`), which is always the session's wake. Either one refused
   * because its attribution could not be stored (`AutomatedAttributionError`,
   * `PersonAttributionError`) wrote nothing: the row goes back to the queue as undelivered, as a
   * busy agent's does, and the send stops here (null).
   */
  private announceTurn(
    session: Session,
    turn: ClaimedPendingTurn,
    author: DeliveredTurnOrigin | null,
  ): { personSend: PersonDelivery | null } | null {
    try {
      if (author) {
        reserveInjection(session.id, turn.text, author);
        return { personSend: null };
      }
      return { personSend: notePersonDelivery(session.id, turn.text) };
    } catch (error) {
      if (!(error instanceof AutomatedAttributionError) && !(error instanceof PersonAttributionError)) throw error;
      this.releaseRefused(turn, null, error.message);
      this.registry.refreshPendingTurns(turn.noteKey);
      return null;
    }
  }

  private operatorCallerIdentity(session: Session, turn: ClaimedPendingTurn): string | null {
    if (turn.operatorSessionId !== session.id || turn.operatorWords === undefined) return null;
    if (session.runtime === "sdk" && !session.agentSessionId) return AWAITING_INITIAL_SDK_IDENTITY;
    return this.registry.operatorReplyIdentity(session.id);
  }

  // Preparation can await a transcript worker or the serialized SDK write. A retired prompt
  // must be rebuilt and fingerprinted again before either transport can accept the row.
  private readonly guided = new WeakSet<ClaimedPendingTurn>();
  private staleConversation(sessionId: string, turn: ClaimedPendingTurn) {
    return this.changedRecipient(sessionId, turn) ||
      (this.guided.has(turn) && !this.deps.conversationDelivery()?.hasGrant(sessionId, turn.id));
  }

  private async deliverSdk(session: Session, turn: ClaimedPendingTurn, steer: boolean,
    transition: ConversationTransition | undefined, prepared?: PreparedSpokenTranscript): Promise<void> {
    // Whose words these are, said BEFORE the send, because the prompt hook can report them back
    // while the send is still in flight (see `reserveInjection`). First of all, so one refused
    // for its attribution leaves nothing else to undo. The operator's own words are always the
    // session's wake, even when they repeat an automated delivery still on its way (see
    // `notePersonDelivery`); that announcement is withdrawn wherever this row is released as
    // positively undelivered, beside `withdrawOutboxSend`.
    const author = daemonAuthorOf(turn);
    const announced = this.announceTurn(session, turn, author);
    if (!announced) return;
    const personSend = announced.personSend;
    // The operator's queued words may race a delegated send of the same ones. Every path below
    // that releases the row is positive evidence nothing landed, so it withdraws this record.
    const outboxSend = recordOutboxSend(session, turn);
    // A recorded review message is the daemon's text whoever's answer it carries: no door
    // captures it as a Goal revision, and its echo is owed on the delivery row instead.
    const reviewMessage = outboxSend.kind === "review";
    // Where the transcript ends BEFORE the driver can take the steer, so the line the agent
    // writes when it reads it is always after this point, however soon that is.
    const receiptFrom = steer ? this.transcriptEnd(session) : null;
    const handoff: SdkHandoff = {
      sessionId: session.id,
      turn,
      acceptanceBoundaryCrossed: false,
      ownershipUncertain: false,
    };
    this.sdkHandoffs.set(turn.noteKey, handoff);
    // This row's entry in the expected-echo ledger: the agent's prompt hook reports the same
    // text back and must not open a second Goal revision for it (see `ExpectedHumanEcho`).
    let humanEcho: HumanEchoTicket | null = null;
    let generation = session.workCycle?.generation ?? 0;
    let spokenRefusal: string | null = null;
    try {
      const send = steer ? this.sdk.send.bind(this.sdk) : this.sdk.sendWhenIdle.bind(this.sdk);
      let callerIdentity: string | null = null;
      const input: SdkTurn = { text: turn.text };
      if (turn.images?.length) {
        // The ids were validated when the message was queued; they resolve again here because the
        // file may have expired while the row waited. A refusal is positive non-delivery.
        const resolved = resolveUploadImages(turn.images.map((image) => image.uploadId));
        if (!resolved.ok) throw new Error(resolved.error);
        input.images = resolved.images.map(({ path, mediaType }) => ({ path, mediaType }));
      }
      const sdkCaps = sdkFor(session.agent);
      const trackGeminiRecoveryProvenance = author === "workflow"
        && isRecoveryNoteText(turn.text)
        && sdkCaps?.confirmStartedTranscriptTurn === true;
      let recoveryDispatchEvidence: InjectionTurnEvidence | undefined;
      let recoveryAcceptanceEvidence: InjectionTurnEvidence | undefined;
      let recoveryMissingFileStart: { at: number; priorSameFingerprint: number } | undefined;
      let recoveryDelivered = false;
      let recoveryEvidenceRecorded = false;
      let recoveryDeferredAttached = false;
      let recoveryRejected = false;
      let recoveryLifecycleArmed = false;
      const snapshotRecoveryBoundary = (target: Session): InjectionTurnEvidence | undefined => {
        try {
          const located = this.deps.messagesFor(target);
          const snap = located?.read.snapshot?.(located.path);
          if (!located || !snap?.fileId) return undefined;
          return {
            id: turn.id,
            transcriptPath: located.path,
            fileId: snap.fileId,
            offset: snap.size,
            minTs: Math.floor(this.deps.now() / 1000) * 1000,
          };
        } catch {
          return undefined;
        }
      };
      const materializeRecoveryMissingFileBoundary = (): InjectionTurnEvidence | undefined => {
        if (recoveryDispatchEvidence?.fileId) return recoveryDispatchEvidence;
        if (!recoveryMissingFileStart) return recoveryDispatchEvidence;
        const live = this.registry.getSession(session.id);
        if (!live || noteKeyFor(live) !== turn.noteKey) return recoveryDispatchEvidence;
        try {
          const located = this.deps.messagesFor(live);
          const snap = located?.read.snapshot?.(located.path);
          if (!located || !snap?.fileId) return recoveryDispatchEvidence;
          recoveryDispatchEvidence = {
            id: turn.id,
            transcriptPath: located.path,
            fileId: snap.fileId,
            offset: 0,
            matchIndex: recoveryMissingFileStart.priorSameFingerprint,
            minTs: Math.floor(recoveryMissingFileStart.at / 1000) * 1000,
          };
          recoveryMissingFileStart = undefined;
          return recoveryDispatchEvidence;
        } catch {
          return recoveryDispatchEvidence;
        }
      };
      const persistRecoveryEvidence = (evidence: InjectionTurnEvidence | undefined): void => {
        if (!evidence || evidence.deferred || !evidence.id) return;
        const live = this.registry.getSession(session.id);
        const persistKey = live ? noteKeyFor(live) : turn.noteKey;
        try {
          recordPersistedGeminiRecoveryEvidence(
            persistKey,
            injectionFingerprint(turn.text),
            {
              id: evidence.id,
              transcriptPath: evidence.transcriptPath,
              fileId: evidence.fileId,
              offset: evidence.offset,
              matchIndex: evidence.matchIndex,
              minTs: evidence.minTs,
              turnId: evidence.turnId,
            },
            this.deps.now(),
          );
        } catch (err) {
          console.error(`[pending-turns] could not persist Gemini recovery evidence for ${session.id}:`, errorMessage(err));
        }
      };
      const deleteRecoveryEvidence = (): void => {
        try {
          deletePersistedGeminiRecoveryEvidence(turn.id);
        } catch (err) {
          console.error(`[pending-turns] could not delete Gemini recovery evidence for ${session.id}:`, errorMessage(err));
        }
      };
      const publishRecoveryEvidence = (evidence: InjectionTurnEvidence | undefined): void => {
        if (!evidence || evidence.deferred || recoveryRejected) return;
        const consumeDeferred = recoveryDeferredAttached;
        recordRecoveryNoteEvidence(session.id, turn.text, evidence, consumeDeferred);
        if (consumeDeferred) recoveryDeferredAttached = false;
        persistRecoveryEvidence(evidence);
        recoveryEvidenceRecorded = true;
      };
      // Spoken handoffs reserve their own native message identity at the guarded write.
      if (turn.operatorSessionId === session.id && turn.spokenWords === undefined && sdkCaps?.clientMessageIds) {
        input.clientMessageId = turn.id;
      } else if (trackGeminiRecoveryProvenance) {
        recoveryLifecycleArmed = true;
        input.turnLifecycle = {
          beforeStart: (meta) => {
            if (recoveryRejected) return;
            const live = this.registry.getSession(session.id);
            if (!live) return;
            const priorSameFingerprint = typeof meta?.priorSameFingerprint === "number" && meta.priorSameFingerprint > 0
              ? meta.priorSameFingerprint
              : 0;
            const boundary = snapshotRecoveryBoundary(live);
            if (!boundary || !boundary.fileId || boundary.offset === undefined) {
              if (meta?.priorStartOffset === 0 && (meta.priorStartFileId ?? null) === null) {
                const at = this.deps.now();
                recoveryMissingFileStart = { at, priorSameFingerprint };
                recoveryDispatchEvidence = {
                  id: turn.id,
                  offset: 0,
                  matchIndex: priorSameFingerprint,
                  minTs: Math.floor(at / 1000) * 1000,
                };
                publishRecoveryEvidence(recoveryDispatchEvidence);
              } else {
                recoveryDispatchEvidence = undefined;
                recoveryMissingFileStart = undefined;
              }
              return;
            }
            recoveryMissingFileStart = undefined;
            if (priorSameFingerprint === 0) {
              recoveryDispatchEvidence = { ...boundary, matchIndex: 0 };
              publishRecoveryEvidence(recoveryDispatchEvidence);
              return;
            }
            const located = this.deps.messagesFor(live);
            const fp = injectionFingerprint(turn.text);
            const priorBaselineMatches = meta?.priorStartFileId === boundary.fileId
              || (meta?.priorStartOffset === 0 && (meta.priorStartFileId ?? null) === null);
            if (
              located
              && priorBaselineMatches
              && typeof meta?.priorStartOffset === "number"
              && meta.priorStartOffset >= 0
              && meta.priorStartOffset <= boundary.offset
            ) {
              const counted = countMatchingUserTurnsBetween(
                located,
                meta.priorStartOffset,
                boundary.offset,
                fp,
                boundary.fileId,
                { targetCount: priorSameFingerprint, maxPages: 2, maxBytes: 1024 * 1024 },
              );
              if (counted?.status === "complete") {
                recoveryDispatchEvidence = {
                  ...boundary,
                  matchIndex: Math.max(0, priorSameFingerprint - counted.count),
                };
                publishRecoveryEvidence(recoveryDispatchEvidence);
                return;
              }
              if (counted?.status === "budget_exceeded") {
                recoveryDispatchEvidence = {
                  ...boundary,
                  offset: counted.endOffset,
                  matchIndex: Math.max(0, priorSameFingerprint - counted.count),
                };
                publishRecoveryEvidence(recoveryDispatchEvidence);
                return;
              }
              recoveryDispatchEvidence = {
                ...boundary,
                offset: meta.priorStartOffset,
                matchIndex: priorSameFingerprint,
              };
              publishRecoveryEvidence(recoveryDispatchEvidence);
              return;
            }
            recoveryDispatchEvidence = { ...boundary, matchIndex: priorSameFingerprint };
            publishRecoveryEvidence(recoveryDispatchEvidence);
          },
          onSettled: (phase, delivered) => {
            if (phase === "finished" && delivered === false) {
              recoveryRejected = true;
              recoveryDispatchEvidence = undefined;
              recoveryMissingFileStart = undefined;
              if (recoveryEvidenceRecorded) {
                revokeRecoveryNoteEvidence(session.id, turn.text, turn.id, recoveryDelivered);
                deleteRecoveryEvidence();
              } else if (recoveryDeferredAttached) {
                cancelDeferredRecoveryNoteEvidence(session.id, turn.text, recoveryDelivered);
                recoveryDeferredAttached = false;
                recoveryEvidenceRecorded = true;
              }
              return;
            }
            if (recoveryRejected) return;
            const hadFileId = Boolean(recoveryDispatchEvidence?.fileId);
            const evidence = materializeRecoveryMissingFileBoundary();
            if (!evidence) {
              if (phase === "finished" && recoveryDeferredAttached) {
                recoveryMissingFileStart = undefined;
                cancelDeferredRecoveryNoteEvidence(session.id, turn.text, false);
                recoveryDeferredAttached = false;
                recoveryEvidenceRecorded = true;
              }
              return;
            }
            if (!recoveryEvidenceRecorded || (!hadFileId && Boolean(evidence.fileId))) {
              publishRecoveryEvidence(evidence);
            }
          },
        };
      }
      const accepted = await send(session.id, input, () => {
        if (this.staleConversation(session.id, turn)) return spokenRefusal = CONVERSATION_ENDED;
        const blocker = this.acceptanceBlocker(handoff, steer);
        if (!blocker) {
          const current = this.registry.getSession(session.id)!;
          generation = current.workCycle?.generation ?? 0;
          // A taken steer may be a native queued-command attachment with its
          // own id. Match it against the prepared boundary and exact payload.
          spokenRefusal = handoffSpokenTurn(outboxSend, current, turn, generation, this.deps.now(), prepared, steer ? undefined : input);
          if (spokenRefusal) return spokenRefusal;
          callerIdentity = this.operatorCallerIdentity(current, turn);
          handoff.acceptanceBoundaryCrossed = true;
          if (trackGeminiRecoveryProvenance) {
            recoveryAcceptanceEvidence = snapshotRecoveryBoundary(current);
          }
          // Registered at the acceptance guard, which runs inside the supervisor's serialized
          // boundary immediately before the driver is handed the turn. Earlier, the row could
          // wait behind another operation long enough for its turn stamp to be stale, and a
          // guard that refuses leaves nothing to release.
          // A review message's echo turn is decided here too, from the cycle as it is now: the
          // row may have waited long enough for the one read at reservation to be stale.
          if (outboxSend.kind === "review") {
            stampReviewDeliveryHandoff(outboxSend.noteKey, outboxSend.id, this.registry.getSession(session.id)?.workCycle);
          }
          if (!author && !reviewMessage) humanEcho ??= expectHumanEcho(session.id, turn.text, {
            noteKey: turn.noteKey,
            cycle: this.registry.getSession(session.id)?.workCycle,
            spokenWords: turn.operatorWords ?? turn.spokenWords,
            now: this.deps.now(),
          });
        }
        return blocker;
      });
      if (
        handoff.ownershipUncertain ||
        this.registry.sessionForNoteKey(turn.noteKey)?.id !== session.id
      ) {
        this.markBoundaryUncertain(
          session.id,
          turn,
          "SDK conversation ownership changed during delivery.",
          handoff.acceptanceBoundaryCrossed,
        );
        // The row stays uncertain either way, but a guard that refused before the acceptance
        // boundary handed the driver nothing: the person's words did not land, so they no longer
        // contest a delivery of the same words. Past the boundary they may have, and stand.
        if (!handoff.acceptanceBoundaryCrossed) withdrawPersonDelivery(personSend);
      } else if (accepted === null) {
        if (humanEcho) releaseHumanEcho(humanEcho, this.deps.now());
        if (author) releaseInjection(session.id, turn.text);
        withdrawOutboxSend(outboxSend);
        withdrawPersonDelivery(personSend);
        if (spokenRefusal === SPOKEN_TRANSCRIPT_CHANGED) this.spokenPreparationFailed(turn);
        else this.releaseRefused(turn, outboxSend, spokenRefusal ?? "The agent became busy before delivery.", steer);
        this.dropIfRefused(turn);
      } else if (this.registry.sessionResetInProgress(session.id)) {
        this.markResetUncertain(
          session.id,
          turn,
          "Session reset began while the SDK was accepting this message.",
        );
      } else {
        // The driver accepted a human-authored row and the same native conversation still
        // owns it. Goal capture belongs after both facts, never when the row is merely queued
        // in Mission Control or when delivery became uncertain.
        //
        // The prompt hook may have been the first door. Capture only when it was not, and
        // mark the entry only once this capture returned a goal: a refused prompt or a failed
        // write leaves it confirmed, so the echo still records the turn.
        const echo = humanEcho
          ? confirmHumanEcho(humanEcho, { queued: accepted === "steered", now: this.deps.now() })
          : { captured: false };
        try {
          // A daemon-written row is nobody's ask, so it never becomes a Goal revision.
          if (!author && !reviewMessage && !echo.captured
            && this.registry.captureAcceptedPrompt(session.id, turn.operatorWords ?? turn.spokenWords ?? turn.text, turn.noteKey)
            && humanEcho) {
            markHumanEchoCaptured(humanEcho, { now: this.deps.now() });
          }
        } catch (err) {
          // The turn already crossed the driver's acknowledgement boundary. A Goal write
          // failure must not make it retryable and deliver the same human message twice.
          console.error(
            `[pending-turns] could not capture accepted Goal prompt for ${session.id}:`,
            errorMessage(err),
          );
        }
        if (outboxSend.kind === "review") {
          confirmReviewSend(outboxSend.noteKey, outboxSend.id, {
            queued: accepted === "steered",
            completedGeneration: this.registry.getSession(session.id)?.workCycle?.generation,
          });
        }
        const reservationId = outboxSend.kind === "spoken" ? outboxSend.reservationId : null;
        let resolvedRecoveryEvidence: InjectionTurnEvidence | undefined;
        let suppressRecoveryInjectionConfirm = false;
        if (trackGeminiRecoveryProvenance) {
          if (recoveryRejected) {
            releaseInjection(session.id, turn.text);
            suppressRecoveryInjectionConfirm = true;
          } else {
            const materialized = materializeRecoveryMissingFileBoundary();
            if (materialized) {
              resolvedRecoveryEvidence = materialized;
              persistRecoveryEvidence(materialized);
              recoveryEvidenceRecorded = true;
            } else if (recoveryLifecycleArmed && (accepted === "steered" || accepted === "queued" || recoveryMissingFileStart)) {
              resolvedRecoveryEvidence = { deferred: true };
              recoveryDeferredAttached = true;
            } else if (recoveryAcceptanceEvidence) {
              resolvedRecoveryEvidence = recoveryAcceptanceEvidence;
              persistRecoveryEvidence(recoveryAcceptanceEvidence);
              recoveryEvidenceRecorded = true;
            }
          }
        }
        recoveryDelivered = !suppressRecoveryInjectionConfirm;
        const queuedSpeech = accepted === "queued" && turn.spokenWords !== undefined;
        const publish = this.deliveryConfirmation(
          session.id,
          turn,
          generation,
          transition,
          queuedSpeech ? "queued" : accepted === "steered" ? "steered" : undefined,
          resolvedRecoveryEvidence,
          suppressRecoveryInjectionConfirm,
        );
        const retirement = this.retireDelivered(session.id, turn, reservationId, callerIdentity, turn.spokenWords !== undefined ? publish : undefined);
        if (retirement === "stale" && reservationId !== null) return;
        if (retirement === "retrying" && turn.spokenWords !== undefined && (queuedSpeech || accepted === "steered")) {
          this.retiringSpeech.set(turn.id, "unread");
        }
        // Accepted into the running turn is not read: the agent takes it at its next step
        // and only then writes it to the transcript the log is drawn from. Keep it on
        // screen until then, unless the turn has already ended and cannot hold it.
        const current = this.registry.getSession(session.id);
        if (queuedSpeech && current) {
          const scan = this.watchSteerReceipt(turn.noteKey, receiptFrom);
          const queued: QueuedSpeechRead = { id: turn.id, sessionId: session.id, text: turn.text, acceptedAt: this.deps.now(),
            acceptedGeneration: generation, matched: false, result: "pending" };
          scan.queued.set(turn.id, queued);
          const call = this.deps.conversationDelivery();
          call?.awaitRead(session.id, turn.id, () => {
            if (queued.result !== "pending") return queued.result;
            if (this.stopped || this.steerScans.get(turn.noteKey)?.queued.get(turn.id) !== queued) return "unconfirmed";
            this.scanSteerReceiptsFor(turn.noteKey);
            this.reconcileQueuedReads(turn.noteKey, this.registry.getSession(session.id));
            return queued.result;
          });
          call?.queueNotice(session.id, turn.id, "queued",
            () => !this.stopped && scan.queued.get(queued.id) === queued && !queued.matched);
          this.scanSteerReceiptsFor(turn.noteKey);
          this.reconcileQueuedReads(turn.noteKey, current);
        } else if (accepted === "steered" && current && (!steerReadWindowClosed(current) || turn.spokenWords !== undefined)) {
          this.watchSteerReceipt(turn.noteKey, receiptFrom);
          this.registry.recordSteeredTurn(turn.noteKey, {
            id: turn.id,
            text: turn.text,
            operatorWords: turn.operatorWords,
            acceptedAt: this.deps.now(),
          });
        }
        if (turn.spokenWords === undefined) publish();
      }
    } catch (err) {
      if (
        handoff.ownershipUncertain ||
        this.registry.sessionForNoteKey(turn.noteKey)?.id !== session.id
      ) {
        this.markBoundaryUncertain(
          session.id,
          turn,
          `SDK conversation ownership changed during delivery: ${errorMessage(err)}`,
          handoff.acceptanceBoundaryCrossed,
        );
        // Withdrawn only when the refusal came before the acceptance boundary (see above).
        if (!handoff.acceptanceBoundaryCrossed) withdrawPersonDelivery(personSend);
      } else if (handoff.acceptanceBoundaryCrossed && !(err instanceof LiveRunDraining) && !(err instanceof PromptRefusedBeforeSubmit)) {
        // Once the supervisor crossed its serialized acceptance guard, a thrown
        // transport response is not proof of refusal: Codex may already have written
        // `turn/start`. A typed drain or prompt refusal proves the driver never submitted the turn.
        // Keep fail-closed uncertainty for every other error instead of automatically replaying
        // the same text on the next idle transition. markBoundaryUncertain also carries
        // the row through a concurrent reset.
        this.markBoundaryUncertain(
          session.id,
          turn,
          `SDK delivery may have crossed its acceptance boundary before failing: ${errorMessage(err)}`,
          true,
        );
      } else {
        if (humanEcho) releaseHumanEcho(humanEcho, this.deps.now());
        if (author) releaseInjection(session.id, turn.text);
        withdrawOutboxSend(outboxSend);
        withdrawPersonDelivery(personSend);
        if (spokenRefusal === SPOKEN_TRANSCRIPT_CHANGED) this.spokenPreparationFailed(turn);
        else this.releaseRefused(turn, outboxSend, spokenRefusal ?? errorMessage(err), steer);
      }
    } finally {
      if (this.sdkHandoffs.get(turn.noteKey) === handoff) {
        this.sdkHandoffs.delete(turn.noteKey);
      }
    }
    this.registry.refreshPendingTurns(turn.noteKey);
    const current = this.registry.getSession(session.id);
    if (current && noteKeyFor(current) !== turn.noteKey) {
      this.registry.refreshPendingTurns(noteKeyFor(current));
    }
  }

  private async deliverTerminal(session: Session, turn: ClaimedPendingTurn,
    transition: ConversationTransition | undefined, prepared?: PreparedSpokenTranscript): Promise<void> {
    // Whose words these are, said first and withdrawn as `deliverSdk` does.
    const author = daemonAuthorOf(turn);
    const announced = this.announceTurn(session, turn, author);
    if (!announced) return;
    const personSend = announced.personSend;
    const outboxSend = recordOutboxSend(session, turn);
    let boundaryCrossed = false;
    let releaseSubmission: (() => void) | undefined;
    let spokenRefusal: string | null = null;
    let spokenEcho: HumanEchoTicket | null = null;
    const beforeWrite = (): string | null => {
      if (!boundaryCrossed && !liveRun.allowsStart()) return new LiveRunDraining().message;
      // A terminal pastes text only. A message that moved here from an embedded session with its
      // screenshots stays queued, with the reason, rather than reaching the agent without them.
      if (turn.images?.length) return "This conversation is now in a terminal, which cannot take screenshots as image content. Edit the message to remove them.";
      if (this.staleConversation(session.id, turn)) return spokenRefusal = CONVERSATION_ENDED;
      const current = this.registry.getSession(session.id);
      if (
        !current ||
        current.runtime !== "terminal" ||
        noteKeyFor(current) !== turn.noteKey ||
        this.registry.sessionForNoteKey(turn.noteKey)?.id !== session.id ||
        this.spokenBlocked(current, turn) || !this.readyToDrain(current, boundaryCrossed ? turn.id : undefined, turn.id)
      ) {
        return "The agent became busy or opened a dialog before delivery.";
      }
      // Immediately before the paste: an after-work turn task shaping was turned off for, or a
      // later launch superseded, while this delivery held it never reaches the agent.
      const afterWorkRefusal = this.guardAfterWork(turn);
      if (afterWorkRefusal) return afterWorkRefusal;
      const resourceBlocker = this.registry.promptResourceBlockerForSession(session.id);
      if (resourceBlocker) return resourceBlocker;
      if (!boundaryCrossed) {
        const generation = current.workCycle?.generation ?? 0;
        spokenRefusal = handoffSpokenTurn(outboxSend, current, turn, generation, this.deps.now(), prepared);
        if (spokenRefusal) return spokenRefusal;
        boundaryCrossed = true;
        // The write is next: a review message's echo belongs to the cycle as it stands now.
        if (outboxSend.kind === "review") stampReviewDeliveryHandoff(outboxSend.noteKey, outboxSend.id, current.workCycle);
        if (turn.operatorWords !== undefined || turn.spokenWords !== undefined) {
          spokenEcho = expectHumanEcho(session.id, turn.text, {
            noteKey: turn.noteKey, cycle: current.workCycle, spokenWords: turn.operatorWords ?? turn.spokenWords, now: this.deps.now(),
          });
        }
        releaseSubmission = this.retainTerminalSubmission(session.id, this.deps.now(), turn.id, turn.revision);
        const drainBoundary = Array.from(this.terminalDrainBoundaries.get(turn.noteKey) ?? [])
          .find(boundary => boundary.sessionId === session.id && boundary.turnId === turn.id && boundary.attemptRevision === turn.revision);
        this.pickup.set(turn.noteKey, {
          sessionId: session.id,
          drainBoundary,
          turn,
          transition,
          boundaryAt: this.deps.now(),
          generation,
          callerIdentity: this.operatorCallerIdentity(current, turn),
          spokenReservationId: outboxSend.kind === "spoken" ? outboxSend.reservationId : null,
          injectionSucceeded: false,
          pickupObserved: false,
          pickupObservedAt: null,
          ownershipUncertain: false,
          timer: null,
        });
      }
      return null;
    };

    let result: InjectResult;
    try {
      result = await this.deps.inject(session, turn.text, undefined, beforeWrite, () => liveRun.assertCanStart());
    } catch (err) {
      result = {
        ok: false,
        error: errorMessage(err),
        pasted: !(err instanceof LiveRunDraining),
        submitVerified: false,
      };
    }

    if (result.pasted === false || result.submitRefused) releaseSubmission?.();
    if (spokenEcho) {
      if (result.ok || result.pasted) confirmHumanEcho(spokenEcho, { now: this.deps.now() });
      else releaseHumanEcho(spokenEcho, this.deps.now());
    }

    const candidate = this.pickup.get(turn.noteKey);
    if (
      !candidate ||
      candidate.turn.id !== turn.id ||
      candidate.sessionId !== session.id
    ) {
      if (boundaryCrossed || result.pasted || result.ok) {
        this.markBoundaryUncertain(
          session.id,
          turn,
          result.error ?? "The terminal delivery owner or outcome is unknown.",
          boundaryCrossed || result.pasted || result.ok,
        );
      } else {
        if (author) releaseInjection(session.id, turn.text);
        withdrawOutboxSend(outboxSend);
        withdrawPersonDelivery(personSend);
        if (spokenRefusal === SPOKEN_TRANSCRIPT_CHANGED) this.spokenPreparationFailed(turn);
        else this.releaseRefused(turn, outboxSend, spokenRefusal ?? result.error ?? "The terminal refused the message.");
        this.dropIfRefused(turn);
      }
      this.registry.refreshPendingTurns(turn.noteKey);
      return;
    }
    if (
      candidate.ownershipUncertain ||
      this.registry.sessionForNoteKey(turn.noteKey)?.id !== session.id
    ) {
      this.markBoundaryUncertain(
        session.id,
        turn,
        "Terminal conversation ownership changed during delivery.",
        true,
      );
      return;
    }
    if (result.ok) {
      if (this.registry.sessionResetInProgress(session.id)) {
        this.markResetUncertain(
          session.id,
          turn,
          "Session reset began after terminal delivery may have crossed its write boundary.",
        );
        return;
      }
      candidate.injectionSucceeded = true;
      if (outboxSend.kind === "review") {
        confirmReviewSend(outboxSend.noteKey, outboxSend.id, {
          completedGeneration: this.registry.getSession(session.id)?.workCycle?.generation,
        });
      }
      // A collapsed-paste placeholder observed before Enter and gone afterwards is direct
      // prompt-pickup evidence. Do not wait for a second hook/passive state signal that may
      // never exist on an otherwise readable terminal session.
      if (result.submitVerified || candidate.pickupObserved) {
        this.completePickup(session.id, turn);
        return;
      }
      const latest = this.registry.getSession(session.id);
      if (latest) this.observeSession(latest);
      this.armPickupTimeout(session.id, turn);
      return;
    }

    if (candidate.timer) clearTimeout(candidate.timer);
    this.pickup.delete(turn.noteKey);
    if (result.pasted) {
      if (this.registry.sessionResetInProgress(session.id)) {
        this.markResetUncertain(
          session.id,
          turn,
          result.error ??
            "Session reset began after terminal delivery may have crossed its write boundary.",
        );
      } else {
        markPendingTurnUncertain(
          turn.id,
          turn.revision,
          result.error ?? "The terminal delivery outcome is unknown.",
          this.deps.now(),
        );
      }
    } else {
      if (author) releaseInjection(session.id, turn.text);
      withdrawOutboxSend(outboxSend);
      withdrawPersonDelivery(personSend);
      this.releaseRefused(turn, outboxSend, result.error ?? "The terminal refused the message.");
    }
    this.registry.refreshPendingTurns(turn.noteKey);
  }

  private acceptanceBlocker(handoff: SdkHandoff, steer = false): string | null {
    if (!liveRun.allowsStart()) return new LiveRunDraining().message;
    const current = this.registry.getSession(handoff.sessionId);
    if (current && transferHold(current)) return transferHold(current);
    if (
      handoff.ownershipUncertain ||
      !current ||
      noteKeyFor(current) !== handoff.turn.noteKey ||
      this.registry.sessionForNoteKey(handoff.turn.noteKey)?.id !== handoff.sessionId
    ) {
      handoff.ownershipUncertain = true;
      return "The SDK conversation owner changed before delivery.";
    }
    if (this.residentTurnStatus(current, handoff.turn) !== "ready") return "Resident handoff is waiting for its verified session and grant.";
    if (this.spokenBlocked(current, handoff.turn)) return "Voice is off or the agent is waiting on a review.";
    if (steer && handoff.turn.spokenWords !== undefined &&
      (!this.guided.has(handoff.turn) || !this.canSteerSpoken(current, handoff.turn))) {
      return "The conversation or running turn changed before steering.";
    }
    if (steer ? (!this.canDeliver(current) || !canSteerMessage(current)) : !this.readyToDrain(current)) {
      return "The session reset, became busy, or opened a dialog before delivery.";
    }
    // At the instant the driver would take it: an after-work turn task shaping was turned off
    // for, or a later launch superseded, while this delivery held it never reaches the agent.
    return this.guardAfterWork(handoff.turn) ?? this.registry.promptResourceBlockerForSession(current.id);
  }

  /**
   * Why an after-work turn must not be delivered now, or null: task shaping is off, a later
   * launch of its task replaced the launch it was for, or whether one did could not be read
   * (`AFTER_WORK_UNVERIFIED`, which holds the turn back rather than refusing it). Null for every
   * other turn.
   */
  private afterWorkRefusal(turn: PendingTurn): string | null {
    if (!idleOnlyTurn(turn)) return null;
    if (!this.deps.afterWorkEnabled()) return AFTER_WORK_FLAG_OFF;
    const owed = this.afterWorkTurnOwed(turn);
    if (owed === null) return AFTER_WORK_UNVERIFIED;
    return owed ? null : AFTER_WORK_SUPERSEDED;
  }

  /**
   * `afterWorkRefusal` at a delivery guard. A turn the guard holds back because its launch could
   * not be checked is marked here, from the guard's own answer, so the drain rechecks it however
   * any later read turns out: nothing else would wake a quiet session's queued turn.
   */
  private guardAfterWork(turn: PendingTurn): string | null {
    const refusal = this.afterWorkRefusal(turn);
    if (refusal === AFTER_WORK_UNVERIFIED) this.unverifiedAfterWork.add(turn.id);
    return refusal;
  }

  /**
   * A released after-work turn that must not be delivered leaves the outbox at once, settled with
   * why. One whose launch still cannot be checked stays queued, marked for the drain to check
   * again; one that is owed after all stays queued with the guard's mark, and the recheck
   * delivers it.
   */
  private dropIfRefused(turn: PendingTurn): void {
    const refusal = this.afterWorkRefusal(turn);
    if (refusal === AFTER_WORK_UNVERIFIED) this.unverifiedAfterWork.add(turn.id);
    else if (refusal && dropQueuedAfterWorkTurn(turn.id, refusal)) this.unverifiedAfterWork.delete(turn.id);
  }

  /**
   * Whether an after-work turn's launch still owns it, or null when that cannot be read. Fails
   * closed: an unread answer is never taken as owed, because a later launch's turn would be the
   * one to receive the earlier launch's prompt.
   */
  private afterWorkTurnOwed(turn: PendingTurn): boolean | null {
    try {
      return this.deps.afterWorkTurnOwed(turn.id);
    } catch (error) {
      console.warn("[pending-turns] could not check an after-work turn's launch:", error);
      return null;
    }
  }

  private async interruptAndWait(session: Session, turn: PendingTurn): Promise<void> {
    let active = true;
    const guard = (): string | null => {
      if (!active) return "This interruption attempt has expired.";
      const current = this.registry.getSession(session.id);
      if (!current || noteKeyFor(current) !== turn.noteKey || !this.canDeliver(current)) {
        return "The session changed, reset, or opened a dialog before interruption.";
      }
      return this.registry.promptResourceBlockerForSession(current.id);
    };
    const blocked = guard();
    if (blocked) throw new Error(blocked);
    const boundary = this.deps.now();
    await new Promise<void>((resolve, reject) => {
      let acknowledged = false;
      let finished = false;
      let settle: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error): void => {
        if (finished) return;
        finished = true;
        active = false;
        clearTimeout(timer);
        clearTimeout(settle);
        unsubscribe();
        this.interruptions.delete(session.id);
        if (error) reject(error); else resolve();
      };
      const check = (): void => {
        if (finished) return;
        const blockedNow = guard();
        if (blockedNow) { finish(new Error(blockedNow)); return; }
        const current = this.registry.getSession(session.id)!;
        if (acknowledged && current.state === "idle" &&
            (current.runtime === "sdk" || (current.lastActivity ?? 0) >= boundary)) {
          // Use the normal settled-idle acceptance guard after confirmed interruption.
          if (this.readyToDrain(current)) finish();
          else {
            clearTimeout(settle);
            settle = setTimeout(check, Math.max(1,
              (current.lastActivity ?? current.firstSeen) + this.deps.idleSettleMs - this.deps.now()));
          }
        }
      };
      const unsubscribe = this.registry.subscribe(() => check());
      const timer = setTimeout(() => finish(new Error(
        "Interruption was not confirmed in time. The message was not sent; automatic interruption will not repeat.",
      )), this.deps.interruptTimeoutMs);
      this.interruptions.set(session.id, {
        turn,
        cancel: () => finish(new Error("The operator stopped this queued replacement.")),
      });
      const interrupt = async (): Promise<void> => {
        try {
          const beforeInterrupt = (): string | null => {
            if (!liveRun.allowsStart()) return new LiveRunDraining().message;
            const blocker = guard();
            if (blocker) return blocker;
            const current = this.registry.getSession(session.id)!;
            if (current.workCycle?.generation !== session.workCycle?.generation) {
              return "The active turn changed before interruption. This message remains queued.";
            }
            // Stamp only at the serialized handoff, after every positive non-delivery guard.
            if (!recordPendingTurnInterrupt(turn.id, turn.revision, this.deps.now())) {
              return "This message already attempted interruption.";
            }
            return null;
          };
          if (session.runtime === "sdk") {
            await this.sdk.interruptForDelivery(session.id, beforeInterrupt);
          } else {
            const blocker = beforeInterrupt();
            if (blocker) throw new Error(blocker);
            const result = await this.deps.interruptPane(session);
            if (!result.ok) throw new Error(result.error ?? "The terminal refused interruption.");
          }
          acknowledged = true;
          check();
        } catch (err) { finish(new Error(errorMessage(err))); }
      };
      void interrupt();
    });
  }

  private markResetUncertain(sessionId: string, turn: PendingTurn, error: string): void {
    const uncertain = this.markDeliveryUncertain(sessionId, turn, error);
    if (uncertain) this.resetPreserve.get(sessionId)?.add(turn.id);
  }

  private markBoundaryUncertain(
    sessionId: string,
    turn: PendingTurn,
    error: string,
    boundaryCrossed: boolean,
  ): void {
    if (boundaryCrossed && this.registry.sessionResetInProgress(sessionId)) {
      this.markResetUncertain(sessionId, turn, error);
    } else {
      this.markDeliveryUncertain(sessionId, turn, error);
    }
  }

  private markDeliveryUncertain(sessionId: string, turn: PendingTurn, error: string): PendingTurn | null {
    const candidate = this.pickup.get(turn.noteKey);
    if (candidate?.turn.id === turn.id && candidate.sessionId === sessionId) {
      if (candidate.timer) clearTimeout(candidate.timer);
      this.pickup.delete(turn.noteKey);
    }
    const uncertain = markPendingTurnUncertain(
      turn.id,
      turn.revision,
      error,
      this.deps.now(),
    );
    this.registry.refreshPendingTurns(turn.noteKey);
    return uncertain;
  }

  private completePickup(sessionId: string, turn: PendingTurn): void {
    const candidate = this.pickup.get(turn.noteKey);
    if (
      !candidate ||
      candidate.turn.id !== turn.id ||
      candidate.sessionId !== sessionId ||
      candidate.ownershipUncertain
    ) return;
    if (candidate.timer) clearTimeout(candidate.timer);
    // A verified paste proves this row crossed the terminal boundary, but the registry may
    // still contain the idle observation from BEFORE Enter. Keep the FIFO closed until work
    // is observed and a later idle transition proves that work finished. When a hook or
    // passive read already supplied pickup evidence, carry that evidence into the boundary
    // so only the corresponding idle transition remains.
    if (candidate.drainBoundary) {
      // Transfer the existing physical attempt's hold. A fast turn may already have
      // settled it while the paste was returning; never recreate that finished debt.
      if (this.terminalDrainBoundaries.get(turn.noteKey)?.has(candidate.drainBoundary)) {
        candidate.drainBoundary.activityObservedAt ??= candidate.pickupObservedAt;
      }
    } else {
      // Untimed delivery still uses this boundary to keep FIFO closed until completion.
      this.addTerminalDrainBoundary(turn.noteKey, {
        sessionId, turnId: turn.id, attemptRevision: turn.revision,
        writeBoundaryAt: candidate.boundaryAt, activityObservedAt: candidate.pickupObservedAt,
        generationFloor: candidate.generation, completionAtFloor: candidate.boundaryAt - 1,
        priorCompletionCredited: false, passiveStartCredited: null,
      });
    }
    this.pickup.delete(turn.noteKey);
    const publish = this.deliveryConfirmation(
      sessionId,
      turn,
      candidate.generation,
      candidate.transition,
    );
    this.retireDelivered(sessionId, turn, candidate.spokenReservationId, candidate.callerIdentity, turn.spokenWords !== undefined ? publish : undefined);
    if (turn.spokenWords === undefined) publish();
    this.registry.refreshPendingTurns(turn.noteKey);
  }

  private retrySettlement(key: string, failures: number, retry: () => void): void {
    const delay = Math.min(RETIRE_RETRY_MAX_MS, RETIRE_RETRY_BASE_MS * 2 ** failures);
    this.settlementRetries.set(key, unref(setTimeout(() => {
      this.settlementRetries.delete(key);
      retry();
    }, delay)));
  }

  /** Retry only the bookkeeping for a known refusal. The handoff UUID or original unreserved claim fences a replay. */
  private releaseRefused(turn: ClaimedPendingTurn, send: OutboxSend | null, detail: string, steer = false, failures = 0): void {
    const reservationId = send?.kind === "spoken" ? send.reservationId : null;
    let released: PendingTurn | null;
    try {
      released = turn.spokenWords !== undefined && reservationId === null
        ? releaseUnreservedSpokenClaim(turn, detail, this.deps.now())
        : releasePendingTurn(turn.id, turn.revision, detail, this.deps.now(), reservationId ?? undefined);
    } catch (error) {
      if (turn.spokenWords === undefined) throw error;
      console.warn(`[pending-turns] could not record spoken refusal for ${turn.id}:`, errorMessage(error));
      const key = reservationId ?? `refusal:${turn.spokenClaimId}`;
      if (!this.stopped) this.retrySettlement(key, failures, () => this.releaseRefused(turn, send, detail, steer, failures + 1));
      return;
    }
    // The retired grant cannot return. Reclaim the original words without spending a proof attempt.
    if (released && detail === CONVERSATION_ENDED && !this.stopped) this.armDrain(released.noteKey, this.deps.now());
    if (released && failures) {
      // The original refusal publishes inside the drain. Give its delayed settlement
      // the same guard so its own session_upsert cannot schedule another transport call.
      const key = released.noteKey;
      const alreadyDraining = this.draining.has(key);
      this.draining.add(key);
      try { this.registry.refreshPendingTurns(key); }
      finally { if (!alreadyDraining) this.draining.delete(key); }
      // Idle inside the steer guard also needs a wake after a delayed release.
      const live = steer && this.registry.sessionForNoteKey(key);
      if (live && this.nextDelivery(live)?.action === "idle") this.scheduleDrain(key);
    }
  }

  /**
   * Retire a turn the agent took, with its after-work prompt row if it has one, in one
   * transaction. The delivery has already happened, so a retire that throws is not the
   * delivery's failure: it is tried again, backing off from 1 second to 5 minutes, until it
   * commits or the row is gone. Meanwhile the row stays `sending`, which holds the
   * conversation's next delivery behind it, and a restart turns it `uncertain` for the
   * operator, never resending it. Marking that sent settles the prompt row too
   * (`resolveUncertainPendingTurn`).
   */
  private retireDelivered(sessionId: string, turn: PendingTurn, reservationId: string | null, callerIdentity: string | null,
    onCommit?: () => void, failures = 0): "committed" | "retrying" | "stale" {
    const retryKey = reservationId ?? turn.id;
    let retiredKey: string | null;
    try {
      retiredKey = this.deps.retireDelivered(turn.id, turn.revision, this.deps.now(), reservationId, sessionId, callerIdentity);
    } catch (error) {
      console.warn(`[pending-turns] could not retire delivered turn ${turn.id}; trying again:`, error);
      if (this.stopped) return "stale";
      this.retrySettlement(retryKey, failures, () => this.retireDelivered(sessionId, turn, reservationId, callerIdentity, onCommit, failures + 1));
      return "retrying";
    }
    const read = this.retiringSpeech.get(turn.id) === "read";
    this.retiringSpeech.delete(turn.id);
    if (retiredKey === null) return "stale";
    if (failures > 0 || retiredKey !== turn.noteKey) this.registry.refreshPendingTurns(retiredKey);
    onCommit?.();
    if (read) this.registry.confirmSpokenDelivery(turn.id, "native-read");
    return "committed";
  }

  private deliveryConfirmation(
    sessionId: string,
    turn: PendingTurn & { operatorWords?: string },
    generation: number,
    transition: ConversationTransition | undefined,
    awaitingRead?: "steered" | "queued",
    recoveryEvidence?: InjectionTurnEvidence,
    suppressInjectionConfirm = false,
  ): () => void {
    return () => {
      if (transition && this.registry.getSession(sessionId)) this.conversation.delivered(transition);
      if (turn.spokenWords !== undefined && awaitingRead !== "queued") this.deps.conversationDelivery()?.delivered(sessionId, turn.id, generation);
      this.journalDelivered(sessionId, turn, generation, !!awaitingRead, recoveryEvidence, suppressInjectionConfirm);
    };
  }

  /**
   * Announce that this row positively reached the agent.
   *
   * Called from the two places that RETIRE a claimed row - an accepted SDK turn and a
   * proven terminal pickup - and from nowhere else, which is the whole contract. A queued
   * row is still editable, a recalled one was never delivered, a released one went back to
   * the outbox, and an uncertain one is a question for the operator; telling any of them to
   * a subscriber would put words in the agent's ears it never heard.
   *
   * `PendingTurn.id` is the delivery id, so a row that went out, could not be confirmed and
   * was retried is one delivery rather than two.
   *
   * **Two subscribers now, and the second was added rather than the fact re-derived.** The
   * scout prompt journal was the first; the line-comment walkthrough is the second, and it
   * needs exactly this fact - "the bytes were taken" - to stamp a comment delivered. It
   * hears it through `Registry.onTurnDelivered` rather than through a hook on this class,
   * because that is the shape every other durable subscriber in this daemon already has and
   * because the walkthrough is constructed long after this manager is.
   *
   * Both calls are synchronous and neither may throw: `journalScoutPrompt` cannot, for the
   * reason stated once on `prompt-journal.ts`, and the emit runs listeners that the
   * Registry's own contract already forbids from throwing.
   */
  private journalDelivered(
    sessionId: string,
    turn: PendingTurn & { operatorWords?: string },
    generation: number,
    awaitingRead: boolean,
    recoveryEvidence?: InjectionTurnEvidence,
    suppressInjectionConfirm = false,
  ): void {
    const now = this.deps.now();
    // No try/catch: `journalScoutPrompt` cannot throw, and the reason is stated once on
    // `prompt-journal.ts` rather than re-argued at each of its callers. A local guard here
    // would read as though this site were special, and the two sites that turned out to
    // need one had not copied it.
    // A daemon-written row settles its reservation instead, which journals it under its own
    // origin through the injection observer; only the operator's words are journaled as human.
    // `announceTurn` reserved it before the send, so this confirms that one entry: recording it
    // again would owe a second echo for one delivery and swallow the operator's next identical turn.
    const author = daemonAuthorOf(turn);
    if (author) {
      if (!suppressInjectionConfirm) confirmReservedInjection(sessionId, turn.text, author, recoveryEvidence);
    }
    else journalScoutPrompt(this.registry, sessionId, turn.operatorWords ?? turn.spokenWords ?? turn.text, "human", turn.id, now);
    this.registry.turnDelivered({
      sessionId, turnId: turn.id, deliveredAt: now,
      ...(!author && { humanText: turn.operatorWords ?? turn.spokenWords ?? turn.text }),
      ...(turn.spokenWords !== undefined && { spoken: { generation, ...(awaitingRead && { awaitingRead: true }) } }),
    });
  }

  private armPickupTimeout(sessionId: string, turn: PendingTurn): void {
    const candidate = this.pickup.get(turn.noteKey);
    if (
      !candidate ||
      candidate.turn.id !== turn.id ||
      candidate.sessionId !== sessionId ||
      candidate.timer
    ) return;
    candidate.timer = unref(
      setTimeout(() => {
        const current = this.pickup.get(turn.noteKey);
        if (
          !current ||
          current.turn.id !== turn.id ||
          current.sessionId !== sessionId
        ) return;
        this.pickup.delete(turn.noteKey);
        markPendingTurnUncertain(
          turn.id,
          turn.revision,
          "Mission Control could not confirm that the terminal accepted this message.",
          this.deps.now(),
        );
        this.registry.refreshPendingTurns(turn.noteKey);
      }, this.deps.pickupTimeoutMs),
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a steer accepted into this session's turn can still be waiting to be read.
 *
 * Once the turn is over the agent has either read the message or begun a new turn with it,
 * and either way the transcript is about to show it. `awaiting_review` is not an end: a
 * permission question pauses the turn that will read the steer when it resumes.
 */
function steerReadWindowClosed(session: Session): boolean {
  return session.state === "idle" || session.state === "awaiting_input" ||
    session.state === "starting" || session.state === "stopping" || session.state === "exited";
}
