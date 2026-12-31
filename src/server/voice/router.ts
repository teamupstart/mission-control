import { namedInboxCommand, spokenInboxAction } from "@shared/voice-inbox.ts";
import { cardFillText, choiceLike, VoicePlanForms, formChoices, isFormChoice, withoutRepeatedCallSign } from "./plan-forms.ts";
import { addressedCards, focusedVoiceCard, planVoiceTarget, spokenOrdinal, VOICE_DASHBOARD_CONFIRM_MS, VOICE_INBOX_ACTION_TIMEOUT_MS, voiceFocusClockSkewMs, type VoiceAnswer } from "@shared/voice-answers.ts";
import type { ReviewItem } from "@shared/types.ts";
import { explicitAnswerText, matchAnswer, requestedChoice, singleOptionVerbChoice, spokenIndex, VoiceOpenCards, type VoiceQuestions } from "./questions.ts";
import {
  VOICE_SESSION_UNAVAILABLE_DETAIL,
  fillerOnlyCapture,
  isUnaddressedInboxCommand,
  messageAfterOpeningWord,
  routeUtterance,
  spokenWords,
  voiceCardCanExpire,
  type HeardEntry,
  type VoiceAddressedCommand,
  type VoiceCard,
  type VoiceDeliveryOutcome,
  type VoiceRouteDecision,
  type VoiceSplitPoint,
  type VoiceUtterance,
} from "@shared/voice-routing.ts";
import { randomUUID } from "node:crypto";
import { heardForm, isPrefixFillerOrOpener } from "@shared/voice-heard-words.ts";
import { spokenNameLabel, type SpokenName } from "@shared/voice-names.ts";
import { agentDisplayName, sessionDisplayNameInput } from "@shared/display-name.ts";
import { VOICE_TURN_PREFIX } from "@shared/voice-delivery.ts";
import type { Session } from "@shared/types.ts";
import { ONSET_TRANSIT_MS, voiceHostTimeUs } from "./host-clock.ts";
import type { TypedPhrase } from "./wake-phrases.ts";
import { matchWakeWord, nothingAfterWakeWord, withoutOpeningWakeWord, withWakeWord } from "@shared/voice-wake-word.ts";
import { normalizeSeparatorWord, splitAtSeparator, type SeparatedPart } from "@shared/voice-separator.ts";
import { awaitingVoiceHold, heardCaptureMode, voiceCaptures, VOICE_LEGACY_HOLD_MS, type VoiceBackend, type VoiceConfig, type VoiceState } from "@shared/voice.ts";
import { VOICE_RESOLVING_AFTER_MS, voiceAnswersUnsure, type VoiceChoice, type VoiceDecisionResult, type VoiceQuestion } from "@shared/voice-decide.ts";
import type { VoiceDecider } from "./decide.ts";
import type { FormWake } from "./form-capture.ts";
import type { HeardLogSink } from "./heard-log.ts";
import type { HeardCaptureMode } from "@shared/voice-heard-log.ts";
import { focusUnknownNameNotice, parseVoiceVerbCommand, voiceFocusedDetail, voiceVerbCommandCouldStart, VOICE_FOCUS_REQUEST_TIMEOUT_MS, type VoiceFocusParse, type VoiceFocusResult } from "@shared/voice-commands.ts";
import { resendNoRecipientText, resendRefusalText, resendSource, VOICE_RESEND_WINDOW_OFF_MS, type HeardMessagePart, type HeardMessageOutcome,
  type ResendSource, type VoiceCardResend, type VoiceHistoryStart } from "@shared/voice-resend.ts";

type DeliveryResult = Exclude<VoiceDeliveryOutcome, "failed">
  | { outcome: "failed"; detail: string }
  | { outcome: "queued" | "held"; turnId: string };

export interface VoiceDeliverer {
  available?(sessionId: string): boolean;
  openQuestions?(sessionId: string): number;
  deliver(target: SpokenName, text: string, utteranceId: string, command?: VoiceAddressedCommand, active?: () => boolean,
    onQueued?: (turnId: string) => void): Promise<DeliveryResult>;
}

interface SeparatedCapture {
  parts: SeparatedPart<VoiceUtterance["words"][number]>[];
  time: ActionTime;
  startHostUs?: number;
  captureKey?: string;
  /** The roster the capture was authorized against. Every part binds to these sessions. */
  roster: SpokenName[];
  /**
   * How many parts have already routed. A routed part keeps only its offset, so a cached
   * capture holds the speech still to be routed and nothing already shown in Recently heard.
   */
  routed: number;
  /** Host time (µs) after which the record is dropped. A retry that late is refused before splitting. */
  expiresAtHostUs: number;
  /** Finished or cleared: a retry routes nothing. The parts and roster are released. */
  retired: boolean;
  /** A typed voice practice line rather than speech: its parts are marked typed in Recently heard. */
  typed?: boolean;
  /** A typed line's practice agents (`practiceOwned`), and its capacity report: each part routes as the whole line does. */
  practice?: ReadonlySet<string>;
  onCapacity?: () => void;
  /** The capture opened with the wake word, which covers every part (`WakeOutcome`). */
  woken?: boolean;
  /** The routing attempt still running. A retry that overlaps it shares its result. */
  inFlight?: Promise<boolean>;
}

/** What a finished Always-on phrase did with the wake word. Absent when none was needed. */
export interface WakeOutcome {
  word: string;
  /** `heard`: the utterance holds only what follows the word. Otherwise it is the phrase as heard. */
  match: "heard" | "near" | "none";
  /** With a near miss, the words after it. */
  after?: string;
  /** The word was heard while the phrase was still being spoken. */
  opened: boolean;
}

interface ActionTime {
  openedAt: number;
  openedAtHostUs?: number;
}

/** A capture's parts without a wake word that opens a later one, and without parts that said nothing else. */
function partsWithoutWakeWord(parts: SeparatedCapture["parts"], word: string): SeparatedCapture["parts"] {
  return parts.flatMap((part, index) => {
    const rest = index > 0 ? withoutOpeningWakeWord(part.text, part.words, word) : null;
    const kept = rest ? { ...rest, offsetMs: rest.words[0]?.startMs ?? part.offsetMs } : part;
    return nothingAfterWakeWord(kept.text, word) ? [] : [kept];
  });
}

// Captures on the shared host timeline retain their physical order across clock
// adjustments. Use Unix time when either participant only supplies wall time.
function offsetUs(time: ActionTime, reference: ActionTime): number {
  return time.openedAtHostUs !== undefined && reference.openedAtHostUs !== undefined
    ? time.openedAtHostUs - reference.openedAtHostUs : (time.openedAt - reference.openedAt) * 1000;
}

function laterTime(a: ActionTime, b: ActionTime): ActionTime {
  return offsetUs(a, b) > 0 ? a : b;
}

export interface PendingVoiceAction extends ActionTime {
  id: string;
  kind: string;
  cancel(): void;
}

// A missing Cancel result must eventually release its countdown reservation.
const SPEECH_RESULT_TIMEOUT_MS = 35_000;
const FLUID_DECODE_MARGIN_MS = 30_000; // Closing silence and CPU decoding after capture.

const HISTORY_LIMIT = 50;
/**
 * How long a separated capture keeps its record of routed parts, from its capture time. Retries
 * end well inside this (the listener's held-retry budget is 55 seconds). A separated capture older
 * than this is refused rather than split again, since nothing remains to say which parts routed.
 */
const SEPARATED_RETRY_MS = 7 * 60_000;
// At most HISTORY_LIMIT reservations can time out per 35 s. Two batches cover
// the listener's 55 s held-POST retry budget even under sustained load.
const EXPIRED_SPEECH_LIMIT = 2 * HISTORY_LIMIT;
const MAX_ACTIVE_CARDS = 50;
const MAX_SPLIT_QUESTIONS = 8;
const MAX_UNSURE_CARDS = 5;
const MAX_CAPTURE_CLOCK_SKEW_MS = 1000;

function messagePart(words: string, target: SpokenName | null | undefined, outcome: HeardMessageOutcome): HeardMessagePart {
  return { words, recipient: target ? spokenNameLabel(target) : null, ...(target && { recipientKey: target.key }), outcome };
}

function recordMatchedName(entry: HeardEntry, target: SpokenName | null | undefined): void {
  entry.matchedName = target?.name ?? null;
  if (target) entry.matchedKey = target.key;
  else delete entry.matchedKey;
  if (target?.isReferenceName) entry.matchedReferenceName = true;
  else delete entry.matchedReferenceName;
}

export class RecentlyHeard {
  private entries: HeardEntry[] = [];
  /**
   * The heard log on disk, when the daemon keeps one. Each capture is inserted when recorded and
   * its row rewritten by id: once its routing step has run, on every card change, and as it
   * leaves this list.
   */
  log?: HeardLogSink;
  private readonly epoch = randomUUID();
  private revision = 0;
  private receipts = new Map<string, { revision: number; card: VoiceCard }>();
  get receiptCursor(): string { return this.epoch + ":" + this.revision; }
  recordCard(card: VoiceCard): void {
    if (this.log) {
      // Once this list lets the entry go the router may hold none either: the card carries its outcome.
      const entry = this.entries.find(heard => heard.id === card.id);
      if (entry) this.log.update(entry);
      else this.log.updateOutcome(card.id, card.state, card.detail);
    }
    this.receipts.delete(card.id);
    if (!voiceCardCanExpire(card)) return;
    this.receipts.set(card.id, { revision: ++this.revision, card });
    if (this.receipts.size > HISTORY_LIMIT) this.receipts.delete(this.receipts.keys().next().value!);
  }
  receiptsAfter(cursor?: string): VoiceCard[] {
    if (!cursor?.startsWith(this.epoch + ":")) return [];
    const revision = Number(cursor.slice(this.epoch.length + 1));
    if (!Number.isSafeInteger(revision) || revision < 0 || cursor !== this.epoch + ":" + revision) return [];
    return [...this.receipts.values()].filter(entry => entry.revision > revision).map(entry => entry.card);
  }
  list(): readonly HeardEntry[] { return this.entries; }
  has(id: string): boolean { return this.entries.some(entry => entry.id === id); }
  /** When the list last started empty, and why: the start of what a resend can reach. */
  historyStart: VoiceHistoryStart = { at: Date.now(), reason: "daemon-start", messageSeen: false };
  /** The router made `entry` a message entry. Once one has been in the list, an empty list of them means eviction. */
  noteMessage(entry: HeardEntry): void {
    if (this.entries.includes(entry)) this.historyStart.messageSeen = true;
  }
  /**
   * Save an entry the router settled without a card under its own id: a footer answer sends none,
   * and a corrected answer's card carries the correction's id.
   */
  save(entry: HeardEntry): void {
    this.log?.update(entry);
  }
  record(entry: HeardEntry, mode?: HeardCaptureMode): void {
    const log = this.log;
    if (log) {
      log.insert(entry, mode);
      // The routing step that recorded the entry goes on to set its rule and matched name. Save
      // them once this turn of the event loop is done, outside the timer queue card timers share.
      setImmediate(() => log.update(entry)).unref();
    }
    const index = this.entries.findIndex((existing) => existing.time <= entry.time);
    this.entries.splice(index < 0 ? this.entries.length : index, 0, entry);
    // Leaving the list: save it as it last read, such as an answer settled without a card change.
    const left = this.entries.length > HISTORY_LIMIT ? this.entries.pop() : undefined;
    if (left) log?.update(left);
  }
  clear(reason: VoiceHistoryStart["reason"] = "cleared"): void {
    this.entries = [];
    this.receipts.clear();
    this.historyStart = { at: Date.now(), reason, messageSeen: false };
  }
}

interface AnswerCapture extends ActionTime {
  sequence: number;
  monotonicMs: number;
}

interface AnswerAttempt extends AnswerCapture {
  reviewId: string;
}

function compareAnswerCaptures(a: AnswerCapture, b: AnswerCapture): number {
  const delta = a.openedAtHostUs !== undefined && b.openedAtHostUs !== undefined
    ? a.openedAtHostUs - b.openedAtHostUs : a.monotonicMs - b.monotonicMs;
  return delta || a.sequence - b.sequence;
}

const inboxActionDetails = {
  invoked: "Inbox action invoked.",
  unavailable: "The inbox action is no longer available.",
  unconfirmed: "The dashboard did not confirm the inbox action.",
};
type InboxActionResult = keyof typeof inboxActionDetails;

interface OpenCard {
  /** Set while a separated capture is routing; the card is sent when the capture's parts are done. */
  heldSends?: Set<string>;
  inboxAction?: () => Promise<InboxActionResult>;
  answer?: VoiceAnswer;
  /** Daemon monotonic deadline. The wire deadline is in wall time for dashboard calibration. */
  answerExpiresAt?: number;
  /** The original answer's speech order survives a picker click and later corrections. */
  answerCapture?: AnswerCapture;
  answerAttempt?: AnswerAttempt;
  recipientAnswer?: { words: string; choiceCommand: boolean };
  questionPick?: { target: SpokenName; words: string; choiceCommand: boolean };
  speechDeadlineUs?: number;
  awaitingSpeech?: boolean;
  time: ActionTime;
  card: VoiceCard;
  entry: HeardEntry;
  message: string;
  pickTargets?: readonly SpokenName[];
  choicesOfferedAt?: ActionTime;
  splitPicks?: Map<string, VoiceSplitPoint>;
  modelStep?: AbortController;
  resolvingVisible?: boolean;
  remainingSplits?: VoiceSplitPoint[];
  commands?: VoiceSplitPoint["commands"];
  splitStops?: { delivery: CardDelivery; done: Promise<void> };
  timer?: ReturnType<typeof setTimeout>;
  /** A "Focus which?" card: a pick focuses the agent and sends nothing. */
  focusPick?: true;
}

/** A phrase a voice focus holds back from the field that heard it, until the window settles it. */
interface FocusDictation { capture: string; target: string; text: string }

/**
 * One focus request on its way to a dashboard window. Until the window's claim succeeds the router
 * owns `dictation`: a request that settles unclaimed types it into its field itself.
 */
interface FocusRequest {
  id: string;
  windowId: string;
  entry: HeardEntry;
  target: SpokenName;
  bySound: boolean;
  picked: boolean;
  dictation?: FocusDictation;
  claimed: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * What became of a typed voice practice line: routed, refused because voice is off, refused
 * because it would act on a real agent's card, refused because the voice cards are full, or, while
 * Always-on requires the wake word, dropped without it or with nothing after it.
 */
export type TypedPracticeResult = "accepted" | "off" | "not-practice" | "capacity" | "no-wake-word" | "only-wake-word";

type FocusSettlement = VoiceFocusResult | "unconfirmed" | "replaced";

type SpokenSettlement = "sent" | "cancelled" | Extract<DeliveryResult, { outcome: "failed" }>;

type PartOutcome = VoiceDeliveryOutcome | "cancelled";
interface PartDelivery {
  outcome: PartOutcome;
  detail?: string;
}

interface CardDelivery {
  card: VoiceCard;
  entry?: WeakRef<HeardEntry>;
  routingDetail: string;
  results: PartDelivery[];
  ready: boolean;
  published?: VoiceCard;
}

interface OutboxReceipt {
  delivery: CardDelivery;
  index: number;
  /** A session update can observe the row before deliver() returns it. */
  queueState?: "held" | "queued";
}

type NeedsModel = Extract<VoiceRouteDecision, { kind: "needs-model" }>;

/** A decider with no rung: every answer "not sure". Routing then shows the roster rows. */
/** How often a held separated action checks whether the card spoken before it has settled. */
const SETTLE_POLL_MS = 50;

const NO_DECIDER: VoiceDecider = {
  ask: async (questions) => ({ rung: "none", answers: voiceAnswersUnsure(questions), detail: "no model step" }),
};

function choiceOf(name: SpokenName): VoiceChoice {
  return { id: name.key, label: name.name, detail: name.role };
}

/** The first target's roster id keeps the message whole. Repeated targets need a boundary id. */
function splitPickOptions(firstKey: string, splits: VoiceSplitPoint[], prefix: string): Map<string, VoiceSplitPoint> {
  const counts = new Map([[firstKey, 1]]);
  for (const { target } of splits) counts.set(target.key, (counts.get(target.key) ?? 0) + 1);
  return new Map(splits.map((split) => {
    const key = split.target.key;
    const id = counts.get(key) === 1 ? key : `split:${split.at}:${key}`;
    return [prefix + id, split];
  }));
}

/**
 * Whether every agent a card involves is a voice practice agent (`practice` holds their roster
 * keys). A typed practice line acts only on such cards, so it can never cancel, pick, correct,
 * reply to, focus over or resend a real agent's message or question.
 */
function practiceOwned(card: VoiceCard, practice: ReadonlySet<string>): boolean {
  const agents = [...card.parts.map(part => part.target), ...card.candidates.map(row => row.target)]
    .filter((target): target is SpokenName => !!target);
  return agents.length > 0 && agents.every(target => practice.has(target.key));
}

/** Whether a heard message is the practice agents' own: typed, or every part for a practice agent. */
function practiceMessage(heard: HeardEntry, practice: ReadonlySet<string>): boolean {
  if (heard.typed) return true;
  const parts = heard.message?.parts ?? [];
  return parts.length > 0 && parts.every(part => part.recipientKey !== undefined && practice.has(part.recipientKey));
}

function agentRow(target: SpokenName): VoiceCard["candidates"][number] {
  return { kind: "agent", id: target.key, title: target.name, detail: target.role, target };
}

function setSplitPicks(item: OpenCard, card: VoiceCard, first: SpokenName, splits: VoiceSplitPoint[], prefix = ""): void {
  item.splitPicks = splitPickOptions(first.key, splits, prefix);
  card.candidates = [{ ...agentRow(first), id: prefix + first.key, detail: `${first.role} · Keep the whole message` }];
  for (const [id, { target, tail }] of item.splitPicks) {
    const label = item.splitPicks.size === 1 ? "Split here" : `Split option ${card.candidates.length}`;
    card.candidates.push({ ...agentRow(target), id, detail: `${target.role} · ${label}: ${tail.slice(0, 120)}` });
  }
}

/** How bad each outcome is, for a split whose two parts ended differently: the card shows the worse. */
const OUTCOME_SEVERITY: readonly PartOutcome[] = ["failed", "not-running", "cancelled", "held", "queued", "sent"];

/**
 * The questions a `needs-model` decision asks: who, when the heard name is in doubt; otherwise
 * one split question per later name, the first target fixed and never asked about.
 */
export function voiceQuestionsFor(decision: NeedsModel, utterance: VoiceUtterance): VoiceQuestion[] {
  // Two roster entries for the same spoken name share one boundary.
  if (new Set(decision.splits.map(split => split.at)).size > MAX_SPLIT_QUESTIONS) return [];
  if (decision.reason === "ambiguous-name") {
    if (decision.match === "exact") return [];
    return [{ kind: "who", text: utterance.text, candidates: decision.candidates.map(choiceOf) }];
  }
  // An earlier split can settle the sentence before a name shared by several agents.
  const ambiguous = decision.splits.findIndex(split => split.ambiguousTarget);
  const decidable = ambiguous < 0 ? decision.splits : decision.splits.slice(0, ambiguous);
  return decidable.map((split) => ({
    kind: "split", text: utterance.text, first: choiceOf(decision.target), second: choiceOf(split.target),
    nameOffset: split.at,
  }));
}

/**
 * Turn the model step's answers into the card. Who: one target. Split questions, in the order
 * the names were said: a mention lets the next be asked, the first split ends it, and a "not
 * sure" before any split leaves the card unsure, since cutting at a later name would decide the
 * earlier one too. Every later name a mention: the whole text goes to the first target.
 */
export function resolveVoiceDecision(
  decision: NeedsModel,
  result: VoiceDecisionResult,
): { state: "pending"; reason: "model" | "split" | "mention"; commands?: VoiceSplitPoint["commands"]; parts: VoiceCard["parts"] } | { state: "unsure" } {
  if (decision.reason === "ambiguous-name") {
    const target = decision.candidates.find((candidate) => candidate.key === result.answers[0]?.choice);
    return target ? { state: "pending", reason: "model", parts: [{ target, text: decision.text }] } : { state: "unsure" };
  }
  if (decision.splits.length === 0) return { state: "unsure" };
  for (const [index, split] of decision.splits.entries()) {
    if (split.ambiguousTarget) return { state: "unsure" };
    const choice = result.answers[index]?.choice ?? null;
    if (choice === "mention") continue;
    if (choice !== "split") return { state: "unsure" };
    return { state: "pending", reason: "split", commands: split.commands, parts: [{ target: decision.target, text: split.head }, { target: split.target, text: split.tail }] };
  }
  return { state: "pending", reason: "mention", parts: [{ target: decision.target, text: decision.text }] };
}

export class VoiceRouter {
  formOwner?: import("./form-owner.ts").VoiceFormOwner;
  stopFormCapture?: () => void;

  formEditorClaimed() {
    // An activity onset may differ from the ordinary speech detector's onset.
    // Never promote a phrase that has already written an editor preview.
    return Array.from(this.dictationCaptures.values()).some(capture => capture.field !== undefined);
  }

  inboxReview(id: string) {
    const inbox = this.questions?.inbox;
    return this.questions?.pending().find(r => r.id === id) ??
      (inbox?.formsEnabled() ? inbox.forms().find(r => r.id === id) : undefined);
  }

  reserveReview(id: string) {
    if (this.forms.isMatching(id) || this.forms.submitting(id)) return false;
    for (const item of this.open.values()) {
      if (item.answerAttempt?.reviewId === id && !this.cancel(item.card.id)) return false;
    }
    return true;
  }

  /** `wake` is absent when no wake word is needed. Words that open a form follow the same rules either way. */
  formSpeechProtected(text: string, openingForm?: string, wake?: FormWake) {
    const current = this.state();
    if (wake === "none" && openingForm === undefined) {
      // Everything said to an open form is form text, apart from the two commands that need no wake word.
      return isUnaddressedInboxCommand(text, { ...current, prefixRecovery: true }) || !!this.wakelessFocus(text, current.roster);
    }
    const state = wake === "heard" ? { ...current, prefixRecovery: true } : current;
    if (openingForm !== "inbox" && isUnaddressedInboxCommand(text, state)) return true;
    if (parseVoiceVerbCommand(text, state.roster)) return true;
    if (!state.backend || !state.roster.length) return false;
    const decision = routeUtterance({ text, id: "probe", words: [], capturedAt: Date.now(), backend: state.backend }, state);
    return decision.kind === "addressed" || decision.kind === "needs-model" || decision.kind === "suggest";
  }

  readonly forms = new VoicePlanForms();
  private readonly inboxRequests = new Map<string, { claimed: boolean; timer: NodeJS.Timeout; finish(result: InboxActionResult): void }>();
  /**
   * Live focus requests by id: at most one per dashboard window, and one more for a practice agent
   * (`requestFocus`), so bounded by the connected windows.
   */
  private readonly focusRequests = new Map<string, FocusRequest>();
  readonly openCards = new VoiceOpenCards(() => {
    this.formOwner?.reconcile();
    for (const item of this.open.values()) {
      if (!item.answer) continue;
      const owner = this.openCards.footerOwner(item.answer.reviewId);
      if (owner === item.answer.footerWindowId) continue;
      if (!this.questions!.pending().some(q => q.id === item.answer!.reviewId)) continue;
      const hadCompanion = !item.answer.footerWindowId;
      item.answer = { ...item.answer, footerWindowId: owner };
      this.questions!.publish(item.answer.reviewId, item.answer);
      if (!owner) this.publish(item.card);
      else if (hadCompanion) this.questions!.removeCompanion(item.card.id);
    }
  }, report => {
    for (const card of report.cards) if (card.kind === "plan") this.forms.observed(card.id);
  });
  readonly heard = new RecentlyHeard();
  // An active onset starts unclaimed. Once an editor claims it, a later blur
  // must not turn the draft into a session command.
  private readonly dictationCaptures = new Map<string, {
    field?: { windowId: string; target: string };
    boundSequence: number;
    formKey?: string;
    activityKey?: string;
    /** The words before a short breath that this phrase continues, still in their field. */
    before?: TypedPhrase;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private probeSequence = 0;
  private expiredDictationThroughUs = -1;

  async resolveDictation() {
    return this.questions?.probeDictation ? this.openCards.dictationField(this.questions.probeDictation, this.lifetime.signal) : this.focusedField();
  }

  private focusedField() {
    const report = this.openCards.current;
    return report?.dictationTarget ? { windowId: report.windowId, target: report.dictationTarget } : undefined;
  }

  private readonly speechCaptures = new Map<string, { cardId: string; timeout: ReturnType<typeof setTimeout> }>();
  private readonly expiredSpeechKeys = new Set<string>();
  readonly pendingVoiceActions: PendingVoiceAction[] = [];
  private readonly open = new Map<string, OpenCard>();
  // Keep the last accepted capture until its question settles, even after a Cancel.
  private readonly lastAnswer = new Map<string, AnswerAttempt>();
  // Keep the monotonic boundaries for as long as the registry holds the review.
  private questionTimes = new WeakMap<ReviewItem, { created?: number; reminded?: number; closed?: number }>();
  private questionClockOffsetMs = voiceFocusClockSkewMs();
  private clockSampleAt = performance.now();
  private epochStart = this.clockSampleAt;
  private readonly priorEpochs: { start: number; end: number; offset: number }[] = [];
  private lostEpochThrough = -Infinity;
  private answerSequence = 0;
  // Which answer a correction could address at capture. Retiring an answer leaves
  // its interval in history, so a delayed correction cannot fall back to a neighbor.
  private readonly correctionTargets: { at: ActionTime; slot?: number; retired: boolean }[] = [];
  // The outbox can outlive its Recently heard entry. Only the card is needed to publish the receipt.
  private lifetime = new AbortController();
  private readonly outbox = new Map<string, OutboxReceipt>();
  // Earlier choice rows can block a delayed spoken pick, but can never be picked again.
  private readonly priorChoices: {
    cardId: string; from: ActionTime; until: ActionTime; state: "resolving" | "unsure"; reason: string; choices: { id: string; title: string }[];
  }[] = [];
  private picksLostThrough?: ActionTime;
  private readonly delivering = new Map<string, VoiceCard>();
  // Retry protection for recent utterances, including controls. Clearing history releases
  // its words immediately and doesn't make a retried cancel act on another card.
  private readonly recentIds = new Set<string>();
  // Every separated capture keeps its original split, roster, timing and routed parts for
  // SEPARATED_RETRY_MS, however many captures follow, so a retry resumes it exactly or does nothing.
  private readonly separatedCaptures = new Map<string, SeparatedCapture>();
  /** Hold sets of separated captures that are still routing. A card copied later carries a stale one. */
  private readonly activeHolds = new Set<Set<string>>();

  // The model step of each utterance still resolving, so a caller can wait for it.
  private readonly resolutions = new Map<string, Promise<void>>();
  private resolvingOpen = false;

  constructor(
    private readonly state: () => Pick<VoiceState, "mode" | "roster" | "holdLimitMs"> & {
      backend: VoiceBackend | null; reportsSpeechOnset?: boolean; captureSeconds?: number;
      /** The Always-on separator word. Absent or null routes every capture whole. */
      separatorWord?: string | null;
      /** The wake word Always-on speech needs with the saved settings, whatever voice is doing now. */
      wakeWord?: string;
      /** The `voice-prefix-recovery` preview: recover a call sign after a stray leading word or two. */
      prefixRecovery?: boolean;
      /** The `voice-card-fill` preview: unnamed speech fills the focused question or plan card. */
      cardFill?: boolean;
      /** "Bring Mission Control forward": a voice focus may take focus from another app. */
      focusBringsForward?: boolean;
    },
    private readonly window: () => VoiceConfig["cancelWindow"],
    private readonly deliverer: VoiceDeliverer,
    private readonly emitCard: (card: VoiceCard) => void,
    private readonly decider: VoiceDecider = NO_DECIDER,
    private readonly hostNowUs: () => number = voiceHostTimeUs,
    private readonly questions?: VoiceQuestions,
    private readonly speech?: { resolving?(): void; unsure(card: VoiceCard): void; stop(cardId: string): void;
      /** A voice focus moved the view: say who, when that is on. */
      focused?(target: SpokenName, background: boolean): void },
    /** `ms` is how long a countdown that just started has left, with its transit allowance. */
    private readonly onCancelWindowChange?: (open: boolean, ms?: number) => void,
    private readonly beginOnsetWindow?: (deadlineUs: number) => () => Promise<boolean> | undefined,
    private readonly onResolvingChange?: (open: boolean) => void,
  ) {
    // A window that has gone cannot claim. Its request settles now, not at its timer.
    this.openCards.closed.add(windowId => {
      for (const request of this.focusRequests.values()) {
        if (request.windowId === windowId && !request.claimed) this.settleFocus(request, "unconfirmed");
      }
    });
  }

  /** `silent`: a phrase the wake word never opened. Its card still settles, and nothing else is said. */
  captureLimit(key: string, silent = false): void {
    const id = randomUUID();
    const detail = `Voice capture exceeded ${this.state().captureSeconds ?? 60} seconds. Repeat the message in shorter parts.`;
    // The discarded phrase may have been Cancel. Settle only the card it reserved at onset.
    const capture = this.speechCaptures.get(key);
    if (capture) this.cancel(capture.cardId, detail, undefined, key);
    if (silent) return;
    this.heard.record({ id, time: Date.now(), text: "", outcome: "ignored", matchedName: null,
      rule: "capture-limit", pauseMs: null, detail });
    this.publish({ id, state: "cancelled", reason: "capture-limit", detail, deadline: null, candidates: [], parts: [], openQuestions: 0 });
  }

  /**
   * A push-to-talk message that will not be delivered: Recently heard keeps it, with its words when
   * the listener had them, and a notice says why. `detail` is the reason, never the words.
   */
  notSent(detail: string, entry: { id?: string; time?: number; text?: string } = {}): void {
    const id = entry.id ?? randomUUID();
    const text = entry.text ?? "";
    const heard: HeardEntry = { id, time: entry.time ?? Date.now(), text, outcome: "failed", matchedName: null,
      rule: "not-sent", pauseMs: null, detail };
    this.heard.record(heard);
    // Words kept from a hold that was not sent are a message nobody received: "send that to Luna" sends them.
    if (text) this.setMessage(heard, [messagePart(text, null, "failed")]);
    this.publishNotSent(id, detail, text);
  }

  /** Attach the notice to an already recorded capture without adding a second history row. */
  publishNotSent(id: string, detail: string, text = ""): void {
    this.publish({ id, state: "cancelled", reason: "not-sent", detail, deadline: null, candidates: [],
      parts: text ? [{ target: null, text }] : [], openQuestions: 0 });
  }

  private publish(card: VoiceCard): void {
    this.heard.recordCard(card);
    this.emitCard(card);
  }

  /** The model step for an utterance, while it runs: settles once its card is resolved. */
  resolution(id: string): Promise<void> | undefined {
    return this.resolutions.get(id);
  }

  private questionTime(capture?: ActionTime): number {
    if (capture?.openedAtHostUs !== undefined) {
      return performance.now() + (capture.openedAtHostUs - this.hostNowUs()) / 1000;
    }
    const now = performance.now();
    const offset = voiceFocusClockSkewMs(this.questionClockOffsetMs);
    if (now < this.clockSampleAt) this.epochStart = now;
    else if (offset !== this.questionClockOffsetMs) {
      this.priorEpochs.push({ start: this.epochStart, end: now, offset: this.questionClockOffsetMs });
      if (this.priorEpochs.length > HISTORY_LIMIT) {
        const oldest = this.priorEpochs.shift()!;
        this.lostEpochThrough = Math.max(this.lostEpochThrough, oldest.end - oldest.offset);
      }
      // The step occurred between two observations. Both epochs can be plausible in that interval.
      this.epochStart = this.clockSampleAt;
    }
    this.questionClockOffsetMs = offset;
    this.clockSampleAt = now;
    const wall = (capture?.openedAt ?? Date.now()) - performance.timeOrigin;
    const current = wall + offset;
    if (!capture || !this.priorEpochs.length) return current;
    if (wall <= this.lostEpochThrough) return NaN;
    const possible = new Set<number>();
    if (current >= this.epochStart - 1 && current <= now + MAX_CAPTURE_CLOCK_SKEW_MS) possible.add(current);
    for (const epoch of this.priorEpochs) {
      const at = wall + epoch.offset;
      if (at >= epoch.start - 1 && at <= epoch.end + 1) possible.add(at);
    }
    return possible.size === 1 ? [...possible][0]! : NaN;
  }

  observeQuestion(review: ReviewItem, previous?: ReviewItem): void {
    let times = previous && this.questionTimes.get(previous);
    if (review.status === "pending" && previous?.status !== "pending") {
      const at = this.questionTime();
      times = previous ? { created: times?.created, reminded: at } : { created: at };
    } else if (review.status !== "pending" && previous?.status === "pending") {
      times = { ...times, closed: this.questionTime() };
    }
    if (times) this.questionTimes.set(review, times);
  }

  reviewSettled(reviewId: string): void {
    if (this.formOwner?.ownsReview(reviewId)) this.formOwner.dispose();
    this.forms.settled(reviewId);
    this.lastAnswer.delete(reviewId);
    for (const item of this.open.values()) {
      if (item.answerAttempt?.reviewId !== reviewId) continue;
      item.modelStep?.abort();
      this.take(item);
      this.questionNotice(item, "That question is already settled.");
    }
  }

  activeAnswers(): VoiceAnswer[] {
    return [...this.open.values()].flatMap(item => item.answer ? [item.answer] : []);
  }

  activeCards(): VoiceCard[] {
    const visible = [...this.open.values()].filter(item => !item.answer?.footerWindowId && (item.card.state !== "resolving" || item.resolvingVisible));
    const held = new Set<VoiceCard>();
    for (const { delivery } of this.outbox.values()) {
      if (delivery.published?.parts.some(part => part.outcome === "held")) held.add(delivery.published);
    }
    return [...held, ...visible.map(item => item.card), ...this.delivering.values()];
  }

  private now(): ActionTime {
    return { openedAt: Date.now(), openedAtHostUs: this.hostNowUs() };
  }

  private recordCorrectionTarget(retired: boolean): void {
    let newest: OpenCard | undefined;
    for (const candidate of this.open.values()) {
      if (!candidate.answer) continue;
      if (!newest || (offsetUs(candidate.time, newest.time) || candidate.answerCapture!.sequence - newest.answerCapture!.sequence) > 0) {
        newest = candidate;
      }
    }
    const slot = newest?.answerCapture?.sequence;
    if (slot === this.correctionTargets.at(-1)?.slot) return;
    this.correctionTargets.push({ at: this.now(), slot, retired });
    if (this.correctionTargets.length > HISTORY_LIMIT) this.correctionTargets.shift();
  }

  private correctionTarget(time: ActionTime): OpenCard | undefined {
    const target = this.correctionTargets.findLast(change => offsetUs(change.at, time) <= 0);
    // A capture on the same clock tick as retirement cannot safely fall back to an older answer.
    if (!target?.slot || (target.retired && offsetUs(target.at, time) === 0)) return;
    return [...this.open.values()].find(item => item.answer && item.answerCapture?.sequence === target.slot);
  }

  private actionsAt(time: ActionTime) {
    // Captures can arrive out of order. For equal timestamps, the last action opened wins.
    return this.pendingVoiceActions.filter((action) => offsetUs(action, time) <= 0)
      .reverse().sort((a, b) => offsetUs(b, time) - offsetUs(a, time));
  }

  enterConversation() {
    // A countdown cannot remain armed once a released "cancel" becomes ordinary message text.
    // Accepted outbox rows and the questions behind these cards keep their existing owners.
    for (const item of this.open.values()) this.settleUnsent(item, "cancelled", "Conversation started.");
    this.retractPreviews();
  }

  /** Attach the regular outbox receipt without a countdown, picker, or resendable capture. */
  trackConversation(session: Session, utterance: VoiceUtterance, turnId: string) {
    const target = this.state().roster.find(entry => entry.sessionId === session.id) ?? null;
    const restoredSession = target ? undefined : { id: session.id, name: session.name };
    const card: VoiceCard = { id: utterance.id, state: "queued", deadline: null,
      parts: [{ target, restoredSession, text: utterance.text, turnId }], candidates: [], reason: "outbox",
      openQuestions: this.deliverer.openQuestions?.(session.id) ?? session.pendingReviews };
    const entry: HeardEntry = { id: utterance.id, time: utterance.capturedAt, text: utterance.text, outcome: "queued",
      matchedName: target?.name ?? null, rule: "conversation", pauseMs: null, detail: "Conversation" };
    this.rememberUtterance(utterance.id);
    this.heard.record(entry, this.state().mode === "listening" ? "always-on" : "push-to-talk");
    const delivery: CardDelivery = { card, entry: new WeakRef(entry), results: [{ outcome: "queued" }], ready: true, routingDetail: "" };
    this.outbox.set(turnId, { delivery, index: 0 });
  }

  retractPreviews(only?: string) {
    for (const [key, capture] of this.dictationCaptures) {
      if (only && key !== only) continue;
      const { field, before } = capture;
      if (before) this.retractTyped(before);
      if (field) this.questions?.dictate?.(field.windowId, field.target, "", key, false);
      this.speechFinished(key);
    }
  }

  /** This phrase continues words already in a text field, so its own are typed in their place. */
  continueTyped(key: string, before: TypedPhrase | undefined): void {
    const capture = this.dictationCaptures.get(key);
    if (capture) capture.before = before;
    else if (before) this.retractTyped(before);
  }

  /**
   * Leave a phrase that waits for the rest of its message in the field that heard it, with all its words. A
   * field that loses the caret takes no more text, so words taken out now could not be typed later.
   */
  keepTyped(key: string, text: string, focused: { windowId: string; target: string } | undefined): TypedPhrase | undefined {
    const capture = this.dictationCaptures.get(key);
    const field = focused ?? capture?.field ?? capture?.before;
    if (!field) return;
    const typed = { windowId: field.windowId, target: field.target, capture: this.typedAs(key, field) };
    this.questions?.dictate?.(typed.windowId, typed.target, text, typed.capture, true);
    return typed;
  }

  /**
   * The capture this phrase's words are typed under in `field`: that of the words they continue, so they take
   * their place. When the caret has moved to another field, those words are taken back and typed again there.
   */
  private typedAs(key: string, field: { windowId: string; target: string }): string {
    const capture = this.dictationCaptures.get(key);
    const before = capture?.before;
    if (!before) return key;
    if (before.windowId === field.windowId && before.target === field.target) return before.capture;
    this.retractTyped(before);
    capture.before = undefined;
    return key;
  }

  /** Take back words `keepTyped` left in a field. */
  retractTyped({ windowId, target, capture }: TypedPhrase): void {
    this.questions?.dictate?.(windowId, target, "", capture, false);
  }

  async probeDictationCapture(key: string, authorized: () => boolean, preview?: string, activityKey?: string): Promise<boolean> {
    const capture = this.dictationCaptures.get(key);
    if (!capture) return false;
    // Remember the activity onset even if the listener loses its form stream
    // before a later preview. Either identity can already belong to a form.
    capture.activityKey ??= activityKey;
    const blocked = () => this.formOwner?.blocksPreview(capture.formKey ?? key) ||
      (capture.activityKey !== undefined && this.formOwner?.claimed(capture.activityKey));
    if (blocked()) return false;
    const sequence = ++this.probeSequence;
    capture.timeout.refresh();
    const field = await this.resolveDictation();
    if (!field || !authorized() || blocked() || this.dictationCaptures.get(key) !== capture || sequence < capture.boundSequence) return false;
    if (!capture.field) this.releaseSpeechReservation(key);
    capture.field = field;
    capture.boundSequence = sequence;
    // A preview that could still become a focus command is not typed: the command may move the
    // caret away, and its words would then be left in this field. Later words show at the final.
    if (preview !== undefined && !voiceVerbCommandCouldStart(preview) && !isUnaddressedInboxCommand(preview, this.state())) {
      this.questions?.dictate?.(field.windowId, field.target, preview, this.typedAs(key, field), true);
    }
    return true;
  }

  /**
   * Whether `words`, all that was heard so far, could still become the “cancel” this phrase holds a
   * countdown open for. Claiming a text field lets the countdown go.
   */
  awaitingCancel(key: string, words: string): boolean {
    if (!this.speechCaptures.has(key)) return false;
    const said = spokenWords(words).map(({ word }) => heardForm(word)).filter(word => !isPrefixFillerOrOpener(word));
    return !said.length || (said.length === 1 && "cancel".startsWith(said[0]!));
  }

  /**
   * Whether what followed the wake word is no message yet: nothing but hesitation, or only an agent's
   * name. The name that answers an open “Who is this for?” is an answer.
   */
  awaitsMessage(utterance: VoiceUtterance, wakeWord: string, onsetUs: number): boolean {
    if (nothingAfterWakeWord(utterance.text, wakeWord)) return true;
    const { roster } = this.state();
    if (parseVoiceVerbCommand(utterance.text, roster)) return false;
    const decision = routeUtterance(utterance, { roster: [...roster], prefixRecovery: true, localHold: true,
      ...this.recipientPicks({ openedAt: utterance.capturedAt, openedAtHostUs: onsetUs }) });
    return decision.kind === "ignored" && decision.reason === "no-message";
  }

  /** Reserve only the action that a cancel at this physical onset could address. */
  /**
   * `held` marks an onset inside a push-to-talk hold. Its transcript is posted only after key-up,
   * which can come a full hold after the onset, so a countdown it reserves waits that long too.
   */
  speechStarted(key: string, onsetUs: number, options: { held?: boolean; direct?: boolean; formKey?: string } = {}): void {
    const ageMs = (this.hostNowUs() - onsetUs) / 1000;
    if (this.dictationCaptures.has(key) || onsetUs <= this.expiredDictationThroughUs || ageMs < -MAX_CAPTURE_CLOCK_SKEW_MS) return;
    const { captureSeconds, holdLimitMs: holdLimit = VOICE_LEGACY_HOLD_MS } = this.state();
    const resultTimeout = captureSeconds ? captureSeconds * 1000 + FLUID_DECODE_MARGIN_MS : SPEECH_RESULT_TIMEOUT_MS;
    // Keep each active phrase independently. A missing finish expires after a
    // full hold plus the decoder budget since its last probe.
    const timeout = setTimeout(() => {
      if (this.dictationCaptures.get(key)?.field) {
        this.expiredDictationThroughUs = Math.max(this.expiredDictationThroughUs, onsetUs);
      }
      this.dictationCaptures.delete(key);
    }, holdLimit + resultTimeout);
    timeout.unref();
    this.dictationCaptures.set(key, { boundSequence: 0, formKey: options.formKey, timeout });
    if (ageMs < 0 || ageMs > (options.direct ? holdLimit : ONSET_TRANSIT_MS) || this.speechCaptures.has(key) || this.speechCaptures.size >= HISTORY_LIMIT) return;
    const time = { openedAt: Date.now() - ageMs, openedAtHostUs: onsetUs };
    for (const action of this.actionsAt(time)) {
      const item = this.open.get(action.id);
      if (!item?.speechDeadlineUs) return;
      if (onsetUs >= item.speechDeadlineUs) continue;
      const timeout = setTimeout(() => {
        this.expiredSpeechKeys.add(key);
        if (this.expiredSpeechKeys.size > EXPIRED_SPEECH_LIMIT) {
          this.expiredSpeechKeys.delete(this.expiredSpeechKeys.values().next().value!);
        }
        this.releaseSpeechReservation(key);
      }, resultTimeout + (options.held ? holdLimit : 0));
      timeout.unref();
      this.speechCaptures.set(key, { cardId: action.id, timeout });
      return;
    }
  }

  hasSpeechOnset(key: string): boolean {
    return this.dictationCaptures.has(key);
  }

  speechFinished(key: string): void {
    clearTimeout(this.dictationCaptures.get(key)?.timeout);
    this.dictationCaptures.delete(key);
    this.releaseSpeechReservation(key);
  }

  private releaseSpeechReservation(key: string): void {
    const capture = this.speechCaptures.get(key);
    if (!capture) return;
    this.speechCaptures.delete(key);
    clearTimeout(capture.timeout);
    const item = this.open.get(capture.cardId);
    if (item?.awaitingSpeech) this.sendAfterSpeech(capture.cardId);
  }

  private sendAfterSpeech(id: string): void {
    const item = this.open.get(id);
    if (!item) return;
    for (const capture of this.speechCaptures.values()) {
      if (capture.cardId === id) {
        item.awaitingSpeech = true;
        return;
      }
    }
    void this.sendNow(id);
  }

  private armCountdown(item: OpenCard, duration: number): void {
    const deadlineUs = this.hostNowUs() + duration * 1000;
    item.speechDeadlineUs = deadlineUs;
    item.awaitingSpeech = false;
    const transit = this.state().reportsSpeechOnset ? ONSET_TRANSIT_MS : 0;
    const id = item.card.id;
    const confirmOnsets = this.beginOnsetWindow?.(deadlineUs);
    item.timer = setTimeout(async () => {
      const check = confirmOnsets?.();
      if (check) {
        const reported = await check;
        if (this.open.get(id) !== item) return;
        if (!reported) {
          this.settleUnsent(item, "failed", "The listener could not verify whether you said Cancel. Find your words in Recently heard and send them again if needed.");
          return;
        }
      }
      this.sendAfterSpeech(id);
    }, duration + transit);
    item.timer.unref();
    this.onCancelWindowChange?.(true, duration + transit);
  }

  private cancelLatestAt(time: ActionTime, captureKey?: string, practice?: ReadonlySet<string>): string | undefined {
    if (captureKey && this.expiredSpeechKeys.has(captureKey)) return;
    const reserved = captureKey && this.speechCaptures.get(captureKey);
    if (reserved) {
      // Never fall through to another card if an explicit action already settled this one.
      return this.cancel(reserved.cardId, undefined, time, captureKey) ? reserved.cardId : undefined;
    }
    for (const action of this.actionsAt(time)) {
      if (practice) {
        // A typed practice Cancel passes over everything that is not a practice agent's card.
        const item = action.kind === "card" ? this.open.get(action.id) : undefined;
        if (!item || !practiceOwned(item.card, practice)) continue;
      }
      if (action.kind === "card" && this.open.has(action.id)) {
        if (!this.cancel(action.id, undefined, time)) continue;
      } else {
        action.cancel();
      }
      return action.id;
    }
  }

  holdsSession(sessionId: string, taskId?: string): boolean {
    return [...this.open.values()].map(item => item.card).concat([...this.delivering.values()]).some(card => card.state === "pending" && card.parts.some(({ target }) =>
      target?.sessionId === sessionId || (taskId && target?.taskId === taskId)));
  }

  private closeChoices(item: OpenCard, at?: ActionTime): void {
    if (item.card.state !== "resolving" && item.card.state !== "unsure") return;
    const from = item.choicesOfferedAt ?? item.time;
    const until = laterTime(laterTime(from, at ?? from), this.now());
    item.choicesOfferedAt = until;
    const { id: cardId, state, reason, candidates } = item.card;
    this.priorChoices.push({ cardId, from, until, state, reason, choices: candidates.map(({ id, title }) => ({ id, title })) });
    if (this.priorChoices.length > HISTORY_LIMIT) {
      const lost = this.priorChoices.shift()!.until;
      this.picksLostThrough = this.picksLostThrough ? laterTime(this.picksLostThrough, lost) : lost;
    }
  }

  /**
   * Clears Recently heard and the speech a refused separated capture kept for its retry. Each
   * capture's record stays, retired, so a retry of a cleared capture routes none of its parts.
   */
  clearHistory(reason: VoiceHistoryStart["reason"] = "cleared"): void {
    this.heard.clear(reason);
    for (const [id, split] of this.separatedCaptures) this.retireSeparated(id, split);
  }

  /** Finish a separated capture. Its record stays until it expires, holding no speech. */
  private retireSeparated(id: string, split: SeparatedCapture): true {
    split.retired = true;
    split.parts = [];
    split.roster = [];
    this.rememberUtterance(id);
    return true;
  }

  private rememberUtterance(id: string) {
    this.recentIds.add(id);
    if (this.recentIds.size > HISTORY_LIMIT) this.recentIds.delete(this.recentIds.values().next().value!);
  }

  async accept(utterance: VoiceUtterance, timing: { heldBeforeRelease?: boolean; localHold?: boolean; startHostUs?: number; speechStartHostUs?: number; captureKey?: string; dictation?: { windowId: string; target: string } | null; onCapacity?: () => void;
    wake?: WakeOutcome } = {},
    state = this.state()): Promise<boolean> {
    const { heldBeforeRelease, startHostUs, speechStartHostUs } = timing;
    const onsetUs = speechStartHostUs ?? startHostUs;
    const { mode, roster, backend, separatorWord } = state;
    if (!(voiceCaptures(mode) || (awaitingVoiceHold(mode) && heldBeforeRelease)) || backend !== utterance.backend) return false;
    const { id, capturedAt } = utterance;
    // Released holds already passed the route's monotonic key-down/key-up bounds.
    if (!heldBeforeRelease) {
      const aheadUs = onsetUs !== undefined
        ? onsetUs - this.hostNowUs() : (capturedAt - Date.now()) * 1000;
      if (aheadUs > MAX_CAPTURE_CLOCK_SKEW_MS * 1000) return false;
    }
    if (this.open.has(id) || this.delivering.has(id) || this.recentIds.has(id)) return true;
    const hostNowUs = this.hostNowUs();
    // A record lives through its expiry instant: a capture dated a little ahead of this clock is
    // exactly SEPARATED_RETRY_MS old then, and not yet refused as stale.
    for (const [key, record] of this.separatedCaptures) if (record.expiresAtHostUs < hostNowUs) this.separatedCaptures.delete(key);
    const pendingSplit = this.separatedCaptures.get(id);
    if (pendingSplit) return this.routeSeparated(utterance, pendingSplit);
    const capture = timing.captureKey ? this.dictationCaptures.get(timing.captureKey) : undefined;
    const field = (timing.dictation === undefined ? this.focusedField() : timing.dictation)
      ?? capture?.field;
    const leadMs = speechStartHostUs !== undefined && startHostUs !== undefined ? (speechStartHostUs - startHostUs) / 1000 : 0;
    const time = { openedAt: capturedAt + leadMs, openedAtHostUs: onsetUs };
    // A very late final with no surviving record might belong to an expired editor claim.
    if (!field && timing.captureKey && !capture && speechStartHostUs !== undefined && speechStartHostUs <= this.expiredDictationThroughUs) return false;
    // Only automatic capture ends at the separator. A hold ends on key release, so the word is text.
    const automatic = mode === "listening" && !heldBeforeRelease;
    // Refuse stale automatic captures before reading the current separator or running a command.
    const stale = automatic && (onsetUs !== undefined ? (hostNowUs - onsetUs) / 1000 : Date.now() - capturedAt) > SEPARATED_RETRY_MS;
    if (!field && stale && onsetUs !== undefined) return false;
    const { wake, captureKey } = timing;
    if (wake && wake.match !== "heard") return this.acceptWithoutWakeWord(utterance, { ...wake, match: wake.match }, { time, field, captureKey, state, stale });
    if (wake && nothingAfterWakeWord(utterance.text, wake.word)) {
      this.rememberUtterance(id);
      if (captureKey) this.retractPreviews(captureKey);
      return true;
    }
    const captureMode = heardCaptureMode(mode, heldBeforeRelease) ?? undefined;
    // An unaddressed Inbox command can open from a focused editor. It bypasses dictation,
    // separator splitting, the question picker and the model.
    if (isUnaddressedInboxCommand(utterance.text, wake ? { ...state, prefixRecovery: true } : state)) {
      return this.openInboxBySpeech(utterance, field, captureKey, captureMode);
    }
    if (field) {
      // With a wake word every other word is typed, so “cancel” acts only while something counts down.
      if (wake && this.cancelBySpeech(utterance, time, captureKey, roster)) {
        if (captureKey) this.retractPreviews(captureKey);
        return true;
      }
      this.rememberUtterance(id);
      // The dictation exception: a focus command heard in any field still focuses. Its phrase is
      // held back from the field only when a focus request goes to that field's window; every
      // other outcome (an unknown name, an agent not running, "Focus which?") types it as today.
      const focus = parseVoiceVerbCommand(utterance.text, roster);
      const phrase = captureKey ? this.typedAs(captureKey, field) : id;
      const held = focus ? this.heldFromField(focus, field, phrase, utterance.text) : undefined;
      if (!held) this.questions?.dictate?.(field.windowId, field.target, utterance.text, phrase, false);
      if (!focus || (wake && !this.focusRequestTarget(focus))) return true;
      return this.routeFocus(utterance, focus, time, { localHold: timing.localHold, mode: captureMode, owner: field.windowId, dictation: held });
    }
    // A call sign spelled like the separator still addresses its agent as the capture's first word.
    const separated = automatic && separatorWord
      ? splitAtSeparator(utterance.text, utterance.words, separatorWord, {
        leadingAddress: roster.some(name => normalizeSeparatorWord(name.name) === normalizeSeparatorWord(separatorWord)),
      }) : null;
    if (separated) {
      if (stale) return false;
      const parts = wake ? partsWithoutWakeWord(separated, wake.word) : separated;
      if (wake && !parts.length) {
        this.rememberUtterance(id);
        return true;
      }
      const split: SeparatedCapture = { parts, woken: !!wake, time, startHostUs, captureKey: timing.captureKey,
        roster: roster.map(target => ({ ...target })), routed: 0, retired: false,
        // Outlive the refusal window above, including a capture dated slightly ahead of this clock.
        expiresAtHostUs: hostNowUs + (SEPARATED_RETRY_MS + MAX_CAPTURE_CLOCK_SKEW_MS) * 1000 };
      this.separatedCaptures.set(id, split);
      return this.routeSeparated(utterance, split);
    }
    return this.route(utterance, time, captureKey, { localHold: timing.localHold, onCapacity: timing.onCapacity, mode: captureMode, woken: !!wake });
  }

  private openInboxBySpeech(utterance: VoiceUtterance, field: { windowId: string; target: string } | null | undefined,
    captureKey: string | undefined, mode: HeardCaptureMode | undefined): true {
    const { id, capturedAt, text } = utterance;
    this.rememberUtterance(id);
    const windowId = this.openCards.focusWindow(field?.windowId);
    const open = this.questions?.openInbox;
    this.heard.record({ id, time: capturedAt, text, outcome: windowId && open ? "control" : "failed",
      rule: "open-inbox", matchedName: null, pauseMs: null,
      detail: windowId && open ? "Open Inbox" : "Open the Mission Control dashboard, then say Inbox again." }, mode);
    if (windowId && open) {
      const dictation = field?.windowId === windowId ? { target: field.target, capture: captureKey ?? id } : undefined;
      open({ type: "voice_open_inbox", windowId, ...(dictation && { dictation }) });
    }
    return true;
  }

  /** The phrase a focus request takes back from the field that heard it, or undefined when the field keeps it. */
  private heldFromField(focus: VoiceFocusParse, field: { windowId: string; target: string }, capture: string, text: string): FocusDictation | undefined {
    return this.focusRequestTarget(focus) && this.openCards.live(field.windowId) ? { capture, target: field.target, text } : undefined;
  }

  /** A focus command that needs no wake word: an agent it can open, with only fillers before the verb. */
  private wakelessFocus(text: string, roster: readonly SpokenName[]): VoiceFocusParse | undefined {
    const focus = parseVoiceVerbCommand(text, roster);
    return focus?.leadOnlyFillers && this.focusRequestTarget(focus) ? focus : undefined;
  }

  /** “Cancel” for something that is counting down. False, with nothing recorded, when it cancelled nothing. */
  private cancelBySpeech(utterance: VoiceUtterance, time: ActionTime, captureKey: string | undefined, roster: readonly SpokenName[]): boolean {
    const decision = routeUtterance(utterance, { roster: [...roster], prefixRecovery: true });
    if (decision.kind !== "control" || decision.command !== "cancel") return false;
    const cancelled = this.cancelLatestAt(time, captureKey);
    if (!cancelled) return false;
    const { id, capturedAt, text } = utterance;
    this.rememberUtterance(id);
    this.heard.record({ id, time: capturedAt, text, outcome: "control", rule: "cancel", matchedName: null, pauseMs: null, detail: cancelled }, "always-on");
    return true;
  }

  /**
   * An Always-on phrase that did not open with the wake word. It can only cancel a countdown, open the
   * Inbox, focus a running agent, answer an open “Who is this for?” card, or answer the focused card.
   * It never starts a message. A near miss of the word, and a phrase that opened while it was spoken but
   * finished without the word, are listed so the operator can see what was heard and resend it. Anything
   * else leaves no trace, and is accepted so the listener does not post it again.
   */
  private async acceptWithoutWakeWord(utterance: VoiceUtterance, wake: WakeOutcome,
    { time, field, captureKey, state, stale }: { time: ActionTime; field: { windowId: string; target: string } | null | undefined;
      captureKey: string | undefined; state: ReturnType<VoiceRouter["state"]>; stale: boolean }): Promise<boolean> {
    const { id, capturedAt, text } = utterance;
    const { roster } = state;
    const mode = "always-on";
    if (stale) {
      if (captureKey) this.retractPreviews(captureKey);
      this.rememberUtterance(id);
      return true;
    }
    if (this.cancelBySpeech(utterance, time, captureKey, roster)) {
      if (field && captureKey) this.retractPreviews(captureKey);
      return true;
    }
    if (isUnaddressedInboxCommand(text, { ...state, prefixRecovery: true })) return this.openInboxBySpeech(utterance, field, captureKey, mode);
    const focus = this.wakelessFocus(text, roster);
    if (focus) {
      // Without the word a field types nothing, so unlike `accept` this offers no words to type back if the focus fails.
      if (captureKey) this.retractPreviews(captureKey);
      return this.routeFocus(utterance, focus, time, { mode, owner: field?.windowId });
    }
    this.rememberUtterance(id);
    const entry: HeardEntry = { id, time: capturedAt, text, outcome: "ignored", rule: "", matchedName: null, pauseMs: null, detail: "" };
    const list = () => {
      if (wake.match !== "near" && !wake.opened) return true;
      entry.rule = wake.match === "near" ? "near-wake-word" : "wake-word-unconfirmed";
      this.heard.record(entry, mode);
      const message = wake.match === "near" ? wake.after ?? "" : text;
      if (!nothingAfterWakeWord(message, wake.word)) this.setMessage(entry, [messagePart(message, null, "ignored")]);
      return true;
    };
    if (field) {
      if (captureKey) this.retractPreviews(captureKey);
      return list();
    }
    const { unsureCards, priorPickNames } = this.recipientPicks(time);
    const decision: VoiceRouteDecision = fillerOnlyCapture(text, roster) ? { kind: "ignored", reason: "no-name" }
      : routeUtterance(utterance, { roster: roster.map(target => ({ ...target })), unsureCards, priorPickNames, prefixRecovery: true });
    entry.rule = decision.kind;
    if (decision.kind === "control" && decision.command === "pick") {
      entry.outcome = "control";
      entry.rule = decision.command;
      this.heard.record(entry, mode);
      await this.pickBySpeech(entry, decision, time);
      return true;
    }
    if (wake.match === "near" || wake.opened) return list();
    const answered = this.answersFocusedCard(text, decision, roster) &&
      this.answerCard(utterance, decision, entry, time, { roster, unsureCards, cardFill: state.cardFill === true, wakeWord: state.wakeWord });
    if (answered === false) return true;
    this.heard.record(entry, mode);
    return answered;
  }

  /**
   * A typed line from voice practice, routed exactly as speech would be but only among
   * `roster`, the practice agents: the typed fallback can never reach a real agent.
   *
   * It needs no listener and no capture grant, because nothing was heard: the operator typed
   * it on the practice page because voice is off or cannot listen. The separator word splits it
   * as it would split Always-on speech, so the separator step can be practised by typing.
   *
   * Every rule that could act on an existing card or question is scoped to the practice agents'
   * own (`practiceOwned`, `practiceMessage`): Cancel, a recipient or question pick, a "no, ..."
   * correction, an unaddressed "reply", the "Focus which?" card and focus request a focus replaces,
   * and the message a resend sends on. A bare "cancel" with no practice card to cancel, while a real agent's
   * message is pending, is refused rather than recorded, so the operator learns why it did nothing.
   *
   * While Always-on requires the wake word a typed line needs it as speech does, even when voice cannot
   * listen, with the same exceptions. A line dropped for the want of it is reported, not recorded.
   */
  async acceptTyped(typed: VoiceUtterance, roster: SpokenName[]): Promise<TypedPracticeResult> {
    const { mode, separatorWord, wakeWord } = this.state();
    if (mode === "off") return "off";
    const { id, capturedAt } = typed;
    if (this.open.has(id) || this.delivering.has(id) || this.recentIds.has(id)) return "accepted";
    const time = { openedAt: capturedAt };
    const practice = new Set(roster.map(target => target.key));
    const match = wakeWord === undefined ? null : matchWakeWord(typed.text, typed.words, wakeWord);
    const woken = match?.kind === "heard";
    if (match && !woken && !this.typedWithoutWakeWord(typed, roster, practice, time)) {
      return await this.answerTyped(typed, roster, practice, time) ? "accepted" : "no-wake-word";
    }
    if (woken && nothingAfterWakeWord(match.text, wakeWord!)) return "only-wake-word";
    const utterance = woken ? { ...typed, text: match.text, words: match.words } : typed;
    if (routeUtterance(utterance, { roster, unsureCards: [], priorPickNames: [] }).kind === "control") {
      const pending = [...this.open.values()].filter(item => item.card.state === "pending");
      if (pending.length && !pending.some(item => practiceOwned(item.card, practice))) return "not-practice";
    }
    // Without the wake word a line is one command: the separator belongs to what the word starts.
    const separated = separatorWord && (!match || woken)
      ? splitAtSeparator(utterance.text, utterance.words, separatorWord, {
        leadingAddress: roster.some(name => normalizeSeparatorWord(name.name) === normalizeSeparatorWord(separatorWord)),
      }) : null;
    let full = false;
    const onCapacity = () => { full = true; };
    let routed: boolean;
    if (separated) {
      const hostNowUs = this.hostNowUs();
      // Speech prunes expired captures as it arrives; typed lines need no listener, so prune here.
      for (const [key, record] of this.separatedCaptures) if (record.expiresAtHostUs < hostNowUs) this.separatedCaptures.delete(key);
      const parts = woken ? partsWithoutWakeWord(separated, wakeWord!) : separated;
      if (woken && !parts.length) return "only-wake-word";
      const split: SeparatedCapture = { parts, woken, time, roster: roster.map(target => ({ ...target })), routed: 0,
        retired: false, typed: true, practice, onCapacity,
        expiresAtHostUs: hostNowUs + (SEPARATED_RETRY_MS + MAX_CAPTURE_CLOCK_SKEW_MS) * 1000 };
      this.separatedCaptures.set(id, split);
      routed = await this.routeSeparated(utterance, split);
    } else {
      routed = await this.route(utterance, time, undefined, { roster, typed: true, practice, onCapacity, woken });
    }
    return routed ? "accepted" : full ? "capacity" : "not-practice";
  }

  /** Whether a typed line is one of the commands `acceptWithoutWakeWord` takes: Cancel, a recipient pick, Inbox or a focus. */
  private typedWithoutWakeWord(utterance: VoiceUtterance, roster: readonly SpokenName[], practice: ReadonlySet<string>, time: ActionTime): boolean {
    const { text } = utterance;
    if (isUnaddressedInboxCommand(text, { roster: [...roster], prefixRecovery: true }) || this.wakelessFocus(text, roster)) return true;
    const { unsureCards, priorPickNames } = this.recipientPicks(time, practice);
    return !fillerOnlyCapture(text, roster) &&
      routeUtterance(utterance, { roster: [...roster], unsureCards, priorPickNames, prefixRecovery: true }).kind === "control";
  }

  /** Offer a typed line without the wake word to the focused card, as `acceptWithoutWakeWord` offers speech. */
  private async answerTyped(utterance: VoiceUtterance, roster: SpokenName[], practice: ReadonlySet<string>, time: ActionTime): Promise<boolean> {
    const { id, capturedAt, text } = utterance;
    const { unsureCards, priorPickNames } = this.recipientPicks(time, practice);
    const decision: VoiceRouteDecision = fillerOnlyCapture(text, roster) ? { kind: "ignored", reason: "no-name" }
      : routeUtterance(utterance, { roster: roster.map(target => ({ ...target })), unsureCards, priorPickNames, prefixRecovery: true });
    if (!this.answersFocusedCard(text, decision, roster)) return false;
    const entry: HeardEntry = { id, time: capturedAt, text, typed: true, outcome: "ignored", rule: decision.kind, matchedName: null, pauseMs: null, detail: "" };
    this.rememberUtterance(id);
    const answered = this.answerCard(utterance, decision, entry, time, { roster, unsureCards, cardFill: this.state().cardFill === true, practice });
    this.heard.record(entry);
    if (answered !== false) return answered;
    // A typed answer needs the agent's name (`practice` in `routeQuestion`), so the page lists the miss and says how to start.
    entry.rule = "no-name";
    this.setMessage(entry, [messagePart(text, null, "ignored")]);
    return true;
  }

  /** Whether speech without the wake word may answer: only the focused card, and only words that name no agent, even in doubt. */
  private answersFocusedCard(text: string, decision: VoiceRouteDecision, roster: readonly SpokenName[]): boolean {
    const report = this.openCards.current;
    return !!report && !!focusedVoiceCard(report.cards) && !parseVoiceVerbCommand(text, roster) &&
      ((decision.kind === "ignored" && decision.reason === "no-name") || /^reply(?:,\s*|\s+)/iu.test(text.trim()));
  }

  /**
   * Route each part of a separated capture as its own utterance, in spoken order. A part keeps
   * its own Recently heard entry, card, confirmation and Cancel. Part IDs are `<capture>:<n>`;
   * `:` cannot appear in a listener's capture ID, so they never collide with another capture.
   *
   * Routing stops at the first refused part. The capture keeps its split, roster and timing,
   * and a retry routes from that part on, so a later part (a spoken Cancel included) never
   * runs ahead of the message it follows. Clearing actions or history retires the capture.
   */
  private routeSeparated(utterance: VoiceUtterance, split: SeparatedCapture): Promise<boolean> {
    // A retry that arrives while an earlier request is still routing this capture (for example
    // behind an inbox action) waits for that attempt instead of routing the same parts again.
    if (split.inFlight) return split.inFlight;
    const attempt = this.runSeparated(utterance, split).finally(() => {
      if (split.inFlight === attempt) split.inFlight = undefined;
    });
    split.inFlight = attempt;
    return attempt;
  }

  private async runSeparated(utterance: VoiceUtterance, split: SeparatedCapture): Promise<boolean> {
    const { id, capturedAt, text } = utterance;
    if (split.retired) return true;
    if (!split.parts.length) {
      this.heard.record({ id, time: capturedAt, text, outcome: "ignored", rule: "separator-only", matchedName: null, pauseMs: null, detail: "",
        ...(split.typed ? { typed: true as const } : {}) }, split.typed ? undefined : "always-on");
      return this.retireSeparated(id, split);
    }
    // Retiring releases the parts, so name them before routing for the release that follows.
    const partIds = split.parts.map((_, index) => `${id}:${index + 1}`);
    // With the Cancel window Off a card would be sent as it opens. Hold each one until every part
    // of this capture has routed, so an in-capture Cancel settles before anything is dispatched.
    const heldSends = new Set<string>();
    this.activeHolds.add(heldSends);
    try {
      return await this.routeSeparatedParts(utterance, split, heldSends);
    } finally {
      void this.sendHeldInOrder(partIds, heldSends);
    }
  }

  /**
   * Releases a separated capture's held cards in capture order, one after another, so a later
   * Stop never overtakes. A part still with the decision model keeps its place: later parts wait
   * for it, and the hold stays active so the card it opens joins the hold too.
   */
  private async sendHeldInOrder(partIds: string[], heldSends: Set<string>): Promise<void> {
    // Earlier parts that were not held: a message on its countdown, an unsure card, a delivery
    // still in flight. A held action after them waits until each is sent or cancelled.
    const earlier: string[] = [];
    try {
      for (const partId of partIds) {
        const resolving = this.resolutions.get(partId);
        if (resolving) await resolving;
        if (!heldSends.has(partId)) {
          earlier.push(partId);
          continue;
        }
        for (const id of earlier.splice(0)) await this.untilSettled(id);
        const item = this.open.get(partId);
        if (!item) continue;
        const sent = this.releasePending(item);
        if (sent) await sent;
        else {
          this.publish(item.card);
          earlier.push(partId);
        }
      }
    } finally {
      this.activeHolds.delete(heldSends);
    }
  }

  /** Resolves once a card has left both the open and the delivering maps: sent, cancelled or cleared. */
  private async untilSettled(id: string): Promise<void> {
    while (this.open.has(id) || this.delivering.has(id)) {
      await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
    }
  }

  private async routeSeparatedParts(utterance: VoiceUtterance, split: SeparatedCapture, heldSends: Set<string>): Promise<boolean> {
    const { id, capturedAt } = utterance;
    // Turning Voice off (or a reset) ends this lifetime while a part may still be waiting. The
    // unrouted tail is dropped with the history and actions that lifetime held.
    const lifetime = this.lifetime.signal;
    let previous = split.time;
    // The card the preceding part opened. A Cancel spoken after the separator addresses it alone.
    let preceding: string | undefined;
    for (const [index, part] of split.parts.entries()) {
      if (lifetime.aborted || split.retired) return this.retireSeparated(id, split);
      const partId = `${id}:${index + 1}`;
      // The first part starts at the capture's onset. Later parts start at their first word.
      let at = previous;
      if (index > 0 && part.offsetMs !== null) {
        const candidate = { openedAt: capturedAt + part.offsetMs,
          openedAtHostUs: split.startHostUs !== undefined ? split.startHostUs + Math.round(part.offsetMs * 1000) : split.time.openedAtHostUs };
        at = offsetUs(candidate, previous) >= 0 ? candidate : previous;
      }
      previous = at;
      if (index >= split.routed) {
        const routed = await this.route({ ...utterance, id: partId, text: part.text, words: part.words,
          capturedAt: index === 0 ? capturedAt : Math.round(at.openedAt) }, at,
        index === 0 ? split.captureKey : undefined, { roster: split.roster, cancelTarget: index > 0 ? preceding ?? null : undefined, heldSends,
          ...(split.typed ? { typed: true, practice: split.practice, onCapacity: split.onCapacity, woken: split.woken } : { mode: "always-on" as const, woken: split.woken }) });
        // A clear while this part routed ends the capture, even when the part was refused:
        // keeping it for a retry would let the cleared capture open cards in the new lifetime.
        if (lifetime.aborted || split.retired) return this.retireSeparated(id, split);
        if (!routed) return false;
      }
      // Its speech now lives in Recently heard; the retry cache keeps only where it started.
      if (index >= split.routed) {
        split.parts[index] = { text: "", words: [], offsetMs: part.offsetMs };
        split.routed = index + 1;
      }
      preceding = this.open.has(partId) || this.delivering.has(partId) ? partId : undefined;
    }
    return this.retireSeparated(id, split);
  }

  /**
   * `roster` pins a separated part to the sessions its capture was authorized against; delivery
   * then refuses a destination another session has since taken over. `cancelTarget` binds a
   * bare Cancel to the card the preceding part opened. It is null when that part opened no card:
   * the Cancel then has nothing to cancel and leaves earlier cards pending. Only a capture that
   * is not separated (`undefined`) lets Cancel take the newest pending action.
   */
  private async route(utterance: VoiceUtterance, time: ActionTime, captureKey?: string,
    options: { localHold?: boolean; roster?: SpokenName[]; cancelTarget?: string | null; heldSends?: Set<string>; onCapacity?: () => void;
      mode?: HeardCaptureMode; typed?: boolean; practice?: ReadonlySet<string>; woken?: boolean } = {}): Promise<boolean> {
    const state = this.state();
    const roster = options.roster ?? state.roster;
    // What a notice tells the operator to say next. A held key never needs the wake word.
    const wakeWord = options.typed || options.mode === "always-on" ? state.wakeWord : undefined;
    // The wake word says the rest was meant for someone, as a held key does.
    const localHold = options.localHold === true || options.woken === true;
    const prefixRecovery = state.prefixRecovery === true || options.woken === true;
    const { id, capturedAt } = utterance;
    // Verb-first commands come before every other rule: a focus never reaches the address window,
    // the model step, the inbox commands or the push-to-talk recipient picker.
    const verb = parseVoiceVerbCommand(utterance.text, roster);
    if (verb) return this.routeFocus(utterance, verb, time, { localHold, mode: options.mode, onCapacity: options.onCapacity,
      heldSends: options.heldSends, typed: options.typed, practice: options.practice });
    const { unsureCards, priorPickNames } = this.recipientPicks(time, options.practice);
    // One or two fillers or openers ("Um.", "Well, okay.") have nothing to route, ask about or resend, held or not.
    const fillerOnly = fillerOnlyCapture(utterance.text, roster);
    // Bind every potential part to the roster session present when the utterance arrived.
    const decision: VoiceRouteDecision = fillerOnly ? { kind: "ignored", reason: "no-name" } : routeUtterance(utterance, {
      roster: roster.map(target => ({ ...target })), unsureCards, priorPickNames,
      prefixRecovery, localHold });
    // A resend's source is chosen once, before the command is recorded: recording it can push the
    // oldest entry out of the 50-entry list, and that entry may be the source. A typed practice
    // resend takes its source only from the practice agents' messages: a typed line, or one whose
    // every part was for a practice agent. Resending a real message would also close its card.
    const resendPick = decision.kind === "resend" && decision.recipient.kind !== "none"
      ? resendSource(options.practice ? this.heard.list().filter(heard => practiceMessage(heard, options.practice!)) : this.heard.list(),
        { id, time: capturedAt }, this.heard.historyStart, this.unreachablePending()) : undefined;
    // An unsure card reserves its delivery slot so it can still be picked at capacity. A resend
    // card takes one too, unless it only refuses or replaces its source's own open card.
    const opensCard = decision.kind === "addressed" || decision.kind === "needs-model" || decision.kind === "suggest" ||
      (resendPick !== undefined && this.resendNeedsSlot(resendPick));
    if (opensCard && this.open.size + this.delivering.size >= MAX_ACTIVE_CARDS) {
      options.onCapacity?.();
      return false;
    }
    this.rememberUtterance(id);
    const entry: HeardEntry = { id, time: capturedAt, text: utterance.text, outcome: "ignored",
      ...(options.typed ? { typed: true as const } : {}),
      rule: decision.kind, matchedName: null, pauseMs: null, detail: "",
      // A near miss on the first word drops nothing, so it records no prefix.
      ...("prefix" in decision && decision.prefix && { prefix: decision.prefix }) };
    this.heard.record(entry, options.mode);
    // The inbox and question routes pass over a resend command.
    if (decision.kind === "resend") {
      this.routeResend(decision, resendPick, entry, time, { localHold, wakeWord, heldSends: options.heldSends });
      return true;
    }
    const answered = this.answerCard(utterance, decision, entry, time, { roster, unsureCards, cardFill: state.cardFill === true,
      heldSends: options.heldSends, practice: options.practice, wakeWord });
    if (answered !== false) return answered;
    if (decision.kind === "ignored") {
      entry.rule = decision.reason;
      entry.matchedName = decision.closest ?? null;
      if (decision.closestReferenceName) entry.matchedReferenceName = true;
      if (fillerOnly) return true;
      // Speech nobody received: a resend can send its words, the address left out.
      if (decision.reason === "no-name" || decision.reason === "near-miss") {
        this.setMessage(entry, [messagePart(decision.reason === "no-name" ? utterance.text : messageAfterOpeningWord(utterance.text, roster), null, "ignored")]);
      }
      // A push-to-talk hold is speech the operator meant to send: it is never dropped silently.
      if (localHold && prefixRecovery) this.unaddressedHold(entry, decision.reason, roster, time);
      return true;
    }
    if (decision.kind === "control") {
      entry.outcome = "control";
      entry.rule = decision.command;
      if (decision.command === "cancel") {
        const target = options.cancelTarget;
        const owned = (id: string) => {
          const item = this.open.get(id);
          return !options.practice || (!!item && practiceOwned(item.card, options.practice));
        };
        const cancelled = target === undefined ? this.cancelLatestAt(time, captureKey, options.practice)
          : target !== null && owned(target) && this.cancel(target, undefined, time) ? target : undefined;
        if (cancelled) entry.detail = cancelled;
        else entry.rule = "nothing-pending";
      } else await this.pickBySpeech(entry, decision, time);
      return true;
    }
    entry.pauseMs = decision.pauseMs;
    if (decision.kind === "needs-model") {
      this.startModelStep(decision, utterance, entry, time, options.heldSends);
      return true;
    }
    if (decision.kind === "suggest") {
      // A possible call sign after a word recovery cannot vouch for: the operator names the
      // recipient. The card holds the message after the name and sends nothing until picked.
      entry.rule = "suggested-prefix";
      entry.suggested = decision.candidates.map(target => target.name);
      this.setMessage(entry, [messagePart(decision.text, null, "unsure")]);
      this.openCard({ entry, time, heldSends: options.heldSends, message: decision.text, commands: [decision.command],
        pickTargets: decision.candidates, choicesOfferedAt: laterTime(time, this.now()),
        card: { id, state: "unsure", deadline: null, openQuestions: 0, reason: entry.rule, ...(decision.prefix && { prefix: decision.prefix }),
          candidates: decision.candidates.map(agentRow), parts: [{ target: null, text: utterance.text }] } });
      return true;
    }
    entry.rule = decision.prefix === undefined ? decision.match : "recovered-prefix";
    recordMatchedName(entry, decision.target);
    this.setMessage(entry, [messagePart(decision.text, decision.target, "pending")]);
    const card: VoiceCard = {
      id, state: "pending", deadline: null, openQuestions: 0, reason: entry.rule,
      parts: [{ target: decision.target, text: decision.text }], candidates: [],
    };
    this.openCard({ card, entry, time, message: decision.text, commands: [decision.command], heldSends: options.heldSends });
    return true;
  }

  /** The recipient and question cards a name said at `time` could answer, and the choices already closed. */
  private recipientPicks(time: ActionTime, practice?: ReadonlySet<string>): { unsureCards: VoiceCard[]; priorPickNames: string[] } {
    const unsureCards = this.picksLostThrough && offsetUs(time, this.picksLostThrough) <= 0 ? [] : Array.from(this.open.values())
      .filter(item => (item.card.state === "unsure" || item.card.state === "resolving") &&
        offsetUs(item.time, time) <= 0 && (!item.choicesOfferedAt || offsetUs(item.choicesOfferedAt, time) <= 0) &&
        (!practice || practiceOwned(item.card, practice)))
      .map(({ card }) => card);
    const priorPickNames = this.priorChoices
      .filter(window => offsetUs(window.from, time) <= 0 && offsetUs(time, window.until) <= 0)
      .flatMap(window => {
        // At a timestamp tie, count an unchanged action once. A row with the same
        // name can now confirm a different recipient or split.
        const current = offsetUs(window.until, time) === 0 && unsureCards.find(card =>
          card.id === window.cardId && card.state === window.state && card.reason === window.reason);
        if (!current) return window.choices.map(choice => choice.title);
        const titlesById = new Map(current.candidates.map(row => [row.id, row.title]));
        return window.choices.filter(choice => titlesById.get(choice.id) !== choice.title).map(choice => choice.title);
      });
    return { unsureCards, priorPickNames };
  }

  private async pickBySpeech(entry: HeardEntry, decision: Extract<VoiceRouteDecision, { command: "pick" }>, time: ActionTime): Promise<void> {
    if (await this.pick(decision.cardId, decision.candidateId, time)) return;
    entry.outcome = "ignored";
    entry.rule = "candidate-unavailable";
  }

  /** Offer speech to the inbox and to open questions. False when no card takes it. */
  private answerCard(utterance: VoiceUtterance, decision: VoiceRouteDecision, entry: HeardEntry, time: ActionTime,
    { roster, unsureCards, cardFill, heldSends, practice, wakeWord }: { roster: readonly SpokenName[]; unsureCards: VoiceCard[]; cardFill: boolean;
      heldSends?: Set<string>; practice?: ReadonlySet<string>; wakeWord?: string }): boolean | Promise<boolean> {
    if (!this.questions) return false;
    // With card fill, a call sign always starts a message: only unnamed speech answers a card.
    const named = decision.kind === "addressed" || decision.kind === "needs-model";
    let capturedAtMonotonicMs: number | undefined;
    const questionCaptureTime = () => capturedAtMonotonicMs ??= this.questionTime(time);
    const inbox = this.routeInbox(utterance, decision, entry, time, questionCaptureTime, heldSends, roster, practice, { cardFill, wakeWord });
    if (inbox !== false) return inbox;
    const routed = cardFill && named ? false : this.routeQuestion(utterance, decision, entry, time, questionCaptureTime, unsureCards, heldSends, practice);
    if (routed !== false) return routed;
    const fill = !fillerOnlyCapture(utterance.text, roster) && !practice && (cardFill || this.practiceQuestionFocused(roster))
      ? this.cardFill(utterance, decision) : undefined;
    if (!fill) return false;
    // Fixed phrases fill directly. Other speech for a plan form goes to the decision model with the whole form.
    const filled = this.routeInbox(fill.utterance, decision, entry, time, questionCaptureTime, heldSends, roster, practice,
      { cardFill, wakeWord, modelFill: !fill.fixed, fill: true, answer: fill.answer });
    if (filled !== false) return filled;
    return this.routeQuestion(fill.utterance, decision, entry, time, questionCaptureTime, unsureCards, heldSends, practice);
  }

  private recipientPickerFull(): boolean {
    return this.open.size + this.delivering.size >= MAX_ACTIVE_CARDS ||
      [...this.open.values()].filter(item => item.card.state === "unsure").length >= MAX_UNSURE_CARDS;
  }

  /** Make `entry` a message entry: the words it holds, which a resend can send if nobody receives them. */
  private setMessage(entry: HeardEntry, parts: HeardMessagePart[], stop = false): void {
    entry.message = { parts, ...(stop && { stop: true as const }) };
    this.heard.noteMessage(entry);
  }

  /** Keep a message entry's parts in step with the card that now holds its words. */
  private syncMessage(item: OpenCard): void {
    const { card, entry } = item;
    const message = entry.message;
    if (!message) return;
    if (item.commands?.includes("stop")) message.stop = true;
    else delete message.stop;
    if (card.state === "unsure") {
      // A split choice may still send the words; "Who is this for?" has sent nothing yet.
      message.choosing = item.splitPicks ? "split" : "recipient";
      message.parts = [messagePart(item.message, item.splitPicks ? card.parts[0]?.target : null, "unsure")];
      return;
    }
    delete message.choosing;
    message.parts = card.parts.map(part => messagePart(part.text, part.target, card.state));
  }

  /**
   * "Send that to Luna": resend the last voice message nobody received (`resendSource`). A source
   * that can be resent opens a resend card, or a recipient card when the name is in doubt; anything
   * else is a notice that says why. The command's own entry is never a source.
   */
  private routeResend(decision: Extract<VoiceRouteDecision, { kind: "resend" }>, picked: ResendSource | undefined, entry: HeardEntry,
    time: ActionTime, options: { localHold?: boolean; wakeWord?: string; heldSends?: Set<string> }): void {
    const { recipient } = decision;
    const id = entry.id;
    if (recipient.kind === "one") recordMatchedName(entry, recipient.target);
    if (recipient.kind === "none") {
      // In Always-on this is ambient speech ("send it to me"): listed, with no card.
      entry.rule = "resend-no-recipient";
      if (options.localHold) this.resendNotice(entry, "resend-no-recipient", resendNoRecipientText(recipient.heard));
      return;
    }
    const named = recipient.kind === "one" ? spokenNameLabel(recipient.target) : null;
    if (!picked) return;
    if (!picked.ok) {
      const { refusal } = picked;
      this.resendNotice(entry, refusal.rule, resendRefusalText(refusal, named, entry.time, phrase => withWakeWord(phrase, options.wakeWord)),
        refusal.rule === "resend-expired" ? refusal.words : undefined);
      return;
    }
    const { source, part } = picked;
    const resend: VoiceCardResend = { sourceId: source.id, heardAt: source.time, firstOutcome: part.outcome,
      ...(part.recipient && { firstRecipient: part.recipient }) };
    entry.resendOf = { id: source.id, heardAt: source.time, words: part.words };
    source.resentBy = { id, recipient: named, state: recipient.kind === "one" ? "pending" : "choosing", at: entry.time };
    // The source's own "Who is this for?" card closes: its words now go out on the resend card.
    const sourceCard = this.open.get(source.id);
    if (sourceCard?.card.state === "unsure" && sourceCard.entry === source) {
      this.settleUnsent(sourceCard, "cancelled", named ? "Resent to " + named : "Resending: choose the recipient on the new card", undefined, true);
    } else if (sourceCard?.card.state === "pending" && sourceCard.entry === source) {
      // A source still counting down reaches nobody (`unreachablePending`), or it would have been
      // refused as in flight. It ends now, through the ordinary delivery path, as not running.
      void this.sendNow(source.id);
    }
    if (recipient.kind === "ask") {
      this.openCard({ entry, time, heldSends: options.heldSends, message: part.words, pickTargets: recipient.candidates,
        choicesOfferedAt: laterTime(time, this.now()),
        card: { id, state: "unsure", deadline: null, openQuestions: 0, reason: "resend-recipient", resend,
          candidates: recipient.candidates.map(agentRow), parts: [{ target: null, text: part.words }] } });
      return;
    }
    this.openCard({ entry, time, heldSends: options.heldSends, message: part.words, commands: [undefined],
      card: { id, state: "pending", deadline: null, openQuestions: 0, reason: "resend", resend,
        parts: [{ target: recipient.target, text: part.words }], candidates: [] } });
  }

  /**
   * Whether a resend command would add a card: not when it is refused (a notice takes no slot), and
   * not when the card it opens replaces its source's own "Who is this for?" card or its countdown to
   * nobody who can receive it.
   */
  private resendNeedsSlot(picked: ResendSource): boolean {
    if (!picked.ok) return false;
    const sourceCard = this.open.get(picked.source.id);
    return !((sourceCard?.card.state === "unsure" || sourceCard?.card.state === "pending") && sourceCard.entry === picked.source);
  }

  /**
   * Message entries whose card is counting down to nobody who can receive it: every part is for
   * an agent the delivery would refuse now (`checkedTarget`), such as a stopped one. The countdown
   * can only end in "isn't running", so a resend takes their words instead of waiting it out.
   * A hibernated task wakes for its message, so its card is still on its way.
   */
  private unreachablePending(): Set<string> {
    const roster = this.state().roster;
    const ids = new Set<string>();
    for (const item of this.open.values()) {
      if (item.card.state !== "pending" || item.answer || item.inboxAction || !item.entry.message || !item.card.parts.length) continue;
      if (item.card.parts.every(part => part.target && !this.checkedTarget(roster, part.target))) ids.add(item.entry.id);
    }
    return ids;
  }

  /** A resend that sends nothing: a `cancelled` notice card with its sentence, and the same rule in Recently heard. */
  private resendNotice(entry: HeardEntry, rule: string, detail: string, words?: string): void {
    entry.rule = rule;
    entry.outcome = "cancelled";
    entry.detail = detail;
    this.publish({ id: entry.id, state: "cancelled", reason: rule, detail, parts: words === undefined ? [] : [{ target: null, text: words }],
      candidates: [], openQuestions: 0, deadline: null });
  }

  /**
   * Follow a resend card's outcome onto its source's mark, on every change and not only the first:
   * queued, held or sent marks it delivered; cancelled, failed or not running frees the source for
   * another try. A source the list has evicted needs nothing.
   */
  private markResend(card: VoiceCard, state: VoiceCard["state"], recipient?: SpokenName): void {
    if (!card.resend) return;
    const source = this.heard.list().find(heard => heard.id === card.resend!.sourceId);
    const mark = source?.resentBy;
    if (!mark || mark.id !== card.id) return;
    if (state === "cancelled" || state === "failed" || state === "not-running") delete source.resentBy;
    else if (state === "queued" || state === "held" || state === "sent") mark.state = "delivered";
    else if (state === "pending" && recipient) Object.assign(mark, { state: "pending", recipient: spokenNameLabel(recipient) });
  }

  private holdNotice(entry: HeardEntry, detail: string): void {
    entry.rule = "unaddressed-hold";
    entry.outcome = "cancelled";
    entry.detail = detail;
    this.publish({ id: entry.id, state: "cancelled", reason: entry.rule, detail, parts: [{ target: null, text: entry.text }],
      candidates: [], openQuestions: 0, deadline: null });
  }

  /**
   * The roster entry a focus command sends a request for: an exact or sound-alike match to a
   * running session. Every other parse ends in a notice, a "Focus which?" card or a Recently heard
   * row, and sends nothing to a window. `accept` and `routeFocus` both read this, so the dictation
   * exception and the request cannot disagree.
   */
  private focusRequestTarget(parse: VoiceFocusParse): SpokenName | undefined {
    const { match } = parse;
    if (match.kind !== "exact" && match.kind !== "phonetic") return;
    return match.target.state === "running" && match.target.sessionId ? match.target : undefined;
  }

  /**
   * "focus Steve": open the named agent's conversation in one dashboard and put the caret in its
   * message box. Sends nothing and never asks a model. A name in doubt opens "Focus which?"; an
   * agent that is not running, or a name nobody answers to, shows a notice (`focus-notice`).
   * `owner` and `dictation` come from a field that heard the command (the dictation exception).
   */
  private routeFocus(utterance: VoiceUtterance, parse: VoiceFocusParse, time: ActionTime,
    options: { localHold?: boolean; mode?: HeardCaptureMode; owner?: string; dictation?: FocusDictation; onCapacity?: () => void; heldSends?: Set<string>;
      typed?: boolean; practice?: ReadonlySet<string> }): boolean {
    const { id, capturedAt, text } = utterance;
    const { match } = parse;
    // A full set of cards refuses the capture before anything is recorded, so a retry can open it.
    if (match.kind === "ask" && this.recipientPickerFull() && options.onCapacity) {
      options.onCapacity();
      return false;
    }
    this.rememberUtterance(id);
    const entry: HeardEntry = { id, time: capturedAt, text, outcome: "ignored", rule: "focus", matchedName: null, pauseMs: null, detail: "",
      ...(options.typed ? { typed: true as const } : {}), ...(parse.prefix && { prefix: parse.prefix }) };
    this.heard.record(entry, options.mode);
    if (match.kind === "unknown") {
      const detail = `Not focused. No agent answers to “${parse.nameText}”.`;
      entry.detail = detail;
      if (focusUnknownNameNotice(parse, options.localHold === true)) this.focusNotice(entry, null, detail);
      return true;
    }
    if (match.kind === "ask") {
      entry.rule = "focus-unsure";
      entry.suggested = match.candidates.map(target => target.name);
      entry.detail = "Asked: " + match.candidates.map(spokenNameLabel).join(" or ");
      this.openCard({ entry, time, heldSends: options.heldSends, message: "", pickTargets: match.candidates, focusPick: true,
        choicesOfferedAt: laterTime(time, this.now()),
        card: { id, state: "unsure", deadline: null, openQuestions: 0, reason: "focus-unsure", ...(parse.prefix && { prefix: parse.prefix }),
          candidates: match.candidates.map(agentRow), parts: [{ target: null, text }] } });
      return true;
    }
    recordMatchedName(entry, match.target);
    this.requestFocus(entry, match.target, { bySound: match.kind === "phonetic", picked: false, owner: options.owner, dictation: options.dictation,
      practice: options.practice });
    return true;
  }

  /** A focus notice: a settled card with the sentence as its detail, like the push-to-talk "Not sent" notices. */
  private focusNotice(entry: HeardEntry, target: SpokenName | null, detail: string): void {
    this.publish({ id: entry.id, state: "cancelled", reason: "focus-notice", detail, parts: [{ target, text: entry.text }],
      candidates: [], openQuestions: 0, deadline: null });
  }

  /** Why `target` cannot be focused now, or null when it is a running session a window can open. */
  private focusRefusal(target: SpokenName): { outcome: HeardEntry["outcome"]; detail: string } | null {
    const name = spokenNameLabel(target);
    if (target.state === "running" && target.sessionId) return null;
    if (target.state === "hibernated") return { outcome: "not-running", detail: `${name} is hibernated. Resume it in the Backlog, then say it again.` };
    if (target.kind === "resident") return { outcome: "not-running", detail: `${name} isn’t running. Relaunch, then say it again.` };
    return { outcome: "not-running", detail: `${name} isn’t running. Nothing to focus.` };
  }

  /**
   * Send one dashboard window a focus request for a running `target`. A newer request replaces an
   * older one in the same window. The request settles when the window completes it, or on its own
   * timer: 5 seconds for the claim, then 5 for the result. The utterance request never waits on it.
   */
  private requestFocus(entry: HeardEntry, captured: SpokenName,
    options: { bySound: boolean; picked: boolean; owner?: string; dictation?: FocusDictation; practice?: ReadonlySet<string> }): void {
    // A pick can come after the roster moved on: read the agent as it stands now.
    const target = this.state().roster.find(row => row.key === captured.key) ?? captured;
    recordMatchedName(entry, target);
    const refusal = this.focusRefusal(target);
    const windowId = refusal ? undefined : this.openCards.focusWindow(options.owner);
    if (!windowId || refusal) {
      entry.outcome = refusal?.outcome ?? "failed";
      entry.detail = refusal?.detail ?? "Open the Mission Control dashboard, then say it again.";
      this.heard.save(entry);
      this.focusNotice(entry, target, entry.detail);
      if (options.dictation && options.owner) this.dictateBack(options.owner, options.dictation);
      return;
    }
    // A later focus replaces an older one in this window, and any "Focus which?" still asking. A
    // typed practice focus replaces only the practice agents' own (`practiceOwned`).
    for (const older of this.focusRequests.values()) {
      if (older.windowId !== windowId) continue;
      if (options.practice && !options.practice.has(older.target.key)) continue;
      this.settleFocus(older, "replaced");
    }
    for (const item of this.open.values()) {
      if (!item.focusPick || item.card.id === entry.id) continue;
      if (options.practice && !practiceOwned(item.card, options.practice)) continue;
      this.cancel(item.card.id, "Replaced by a later focus.");
    }
    const dictation = options.dictation && windowId === options.owner ? options.dictation : undefined;
    // The phrase belongs to its field's window. A focus sent anywhere else leaves it to be typed now.
    if (options.dictation && !dictation && options.owner) this.dictateBack(options.owner, options.dictation);
    const id = randomUUID();
    const request: FocusRequest = { id, windowId, entry, target, bySound: options.bySound, picked: options.picked,
      ...(dictation && { dictation }), claimed: false,
      timer: setTimeout(() => this.settleFocus(request, "unconfirmed"), VOICE_FOCUS_REQUEST_TIMEOUT_MS) };
    request.timer.unref?.();
    this.focusRequests.set(id, request);
    entry.outcome = "control";
    entry.detail = "Focusing " + spokenNameLabel(target);
    this.heard.save(entry);
    this.questions?.focusSession?.({ type: "voice_focus_session", windowId, requestId: id, sessionId: target.sessionId!,
      resident: target.kind === "resident", activate: this.state().focusBringsForward === true, ...(dictation && { dictation }) });
  }

  private dictateBack(windowId: string, dictation: FocusDictation): void {
    this.questions?.dictate?.(windowId, dictation.target, dictation.text, dictation.capture, false);
  }

  /**
   * The window took the request: from now on it owns any phrase the request carries. A repeated
   * claim succeeds again, so a window whose acknowledgement was lost in transit can retry; only one
   * window ever receives a request, so a repeat is always that window.
   */
  claimFocus(id: string): boolean {
    const request = this.focusRequests.get(id);
    if (!request) return false;
    if (request.claimed) return true;
    request.claimed = true;
    clearTimeout(request.timer);
    request.timer = setTimeout(() => this.settleFocus(request, "unconfirmed"), VOICE_FOCUS_REQUEST_TIMEOUT_MS);
    request.timer.unref?.();
    return true;
  }

  completeFocus(id: string, result: VoiceFocusResult, reason?: string): boolean {
    const request = this.focusRequests.get(id);
    if (!request?.claimed) return false;
    this.settleFocus(request, result, reason);
    return true;
  }

  /**
   * Record how a focus request ended, show its notice, and say who was focused when that is on.
   * A request that settles before its claim gives its phrase back to its field, and a later claim
   * is refused: the request is gone.
   */
  private settleFocus(request: FocusRequest, result: FocusSettlement, reason?: string): void {
    if (this.focusRequests.get(request.id) !== request) return;
    this.focusRequests.delete(request.id);
    clearTimeout(request.timer);
    if (!request.claimed && request.dictation) this.dictateBack(request.windowId, request.dictation);
    const { entry, target } = request;
    const name = spokenNameLabel(target);
    const notice = (detail: string) => {
      entry.outcome = "failed";
      entry.detail = detail;
      this.heard.save(entry);
      this.focusNotice(entry, target, detail);
    };
    switch (result) {
      case "focused":
      case "background": {
        const background = result === "background";
        entry.outcome = "control";
        entry.detail = request.picked ? "picked" : voiceFocusedDetail(name, { background, bySound: request.bySound });
        this.heard.save(entry);
        if (background) this.focusNotice(entry, target, `${name} is ready in Mission Control. Switch to it to type.`);
        this.speech?.focused?.(target, background);
        return;
      }
      case "replaced":
        entry.outcome = "cancelled";
        entry.detail = "Replaced by a later focus";
        this.heard.save(entry);
        return;
      case "dialog-open": return notice("Close the open dialog, then say it again.");
      case "stayed": return notice("Mission Control stayed on this page. Say it again after you leave it.");
      case "box-unavailable": return notice(`${name}’s conversation is open. Its message box is unavailable: ${reason ?? "it cannot take a message now."}`);
      case "unavailable": return notice(`Mission Control could not find ${name}’s conversation. Say it again.`);
      case "unconfirmed": return notice(`Mission Control could not confirm ${name}’s message box opened.`);
    }
  }

  /**
   * A released push-to-talk hold with no recipient in its address window. The whole capture waits on a
   * "Who is this for?" card listing running residents and sessions, most recently addressed first, and
   * nothing is sent until the operator picks. With nobody to offer, or no room for another card, a
   * "Not sent" notice keeps the transcript visible instead.
   */
  private unaddressedHold(entry: HeardEntry, reason: Extract<VoiceRouteDecision, { kind: "ignored" }>["reason"],
    roster: readonly SpokenName[], time: ActionTime): void {
    const recent = new Map<string, number>();
    for (const heard of this.heard.list()) {
      if (heard.matchedKey && !recent.has(heard.matchedKey)) recent.set(heard.matchedKey, recent.size);
    }
    const candidates = roster.filter(target => target.state === "running" && target.sessionId)
      .toSorted((a, b) => (recent.get(a.key) ?? recent.size) - (recent.get(b.key) ?? recent.size));
    let detail: string | undefined;
    if (reason === "ambiguous-pick") detail = "Not sent. Click a recipient on the original card.";
    else if (reason === "no-message") detail = "Not sent. Say a message after the name.";
    else if (!candidates.length) detail = "Not sent. No recipients are running.";
    else if (this.recipientPickerFull()) detail = "Not sent. The voice cards are full.";
    if (detail) {
      // A hold nobody could be offered still holds an undelivered message; a bare name or an ambiguous pick does not.
      if (reason !== "ambiguous-pick" && reason !== "no-message") this.setMessage(entry, [messagePart(entry.text, null, "cancelled")]);
      else delete entry.message;
      this.holdNotice(entry, detail);
      return;
    }
    entry.matchedName = null;
    delete entry.matchedReferenceName;
    entry.rule = "unaddressed-hold";
    entry.suggested = candidates.map(target => target.name);
    const card: VoiceCard = { id: entry.id, state: "unsure", deadline: null, openQuestions: 0, reason: entry.rule,
      parts: [{ target: null, text: entry.text }], candidates: candidates.map(agentRow) };
    this.openCard({ entry, card, time, message: entry.text, pickTargets: candidates, choicesOfferedAt: laterTime(time, this.now()) });
  }

  /**
   * Whether the focused card is a voice practice agent's question. Card fill without a name is a
   * preview, but the practice question is the practice's own: it takes the option alone either way.
   */
  private practiceQuestionFocused(roster: readonly SpokenName[]): boolean {
    const report = this.openCards.current;
    const card = report && focusedVoiceCard(report.cards);
    if (card?.kind !== "question") return false;
    return !!roster.find(target => target.sessionId === card.sessionId)?.practice;
  }

  /**
   * Unnamed speech becomes a reply to the focused question or plan card. Only speech no call
   * sign claims qualifies: a name, even one only close to a roster name, keeps its own route.
   * "My answer is Mars" replies "Mars", as the named form does; a bare "my answer is" fills nothing.
   * `answer` marks such an explicit answer: it only fills, so "my answer is submit" never submits.
   */
  private cardFill(utterance: VoiceUtterance, decision: VoiceRouteDecision): { utterance: VoiceUtterance; fixed: boolean; answer: boolean } | undefined {
    if (decision.kind !== "ignored" || decision.reason !== "no-name") return undefined;
    const report = this.openCards.current;
    const card = report && focusedVoiceCard(report.cards);
    if (card?.kind !== "question" && card?.kind !== "plan") return undefined;
    const fill = cardFillText(utterance.text);
    const answer = fill ? explicitAnswerText(fill.text) : undefined;
    const text = answer ?? fill?.text;
    return text ? { utterance: { ...utterance, text: "reply, " + text }, fixed: answer === undefined ? fill!.fixed : choiceLike(answer),
      answer: answer !== undefined } : undefined;
  }

  private routeInbox(utterance: VoiceUtterance, decision: VoiceRouteDecision, entry: HeardEntry, time: ActionTime, questionCaptureTime: () => number,
    heldSends?: Set<string>, roster: readonly SpokenName[] = this.state().roster, practice?: ReadonlySet<string>,
    mode: { cardFill?: boolean; wakeWord?: string; modelFill?: boolean; fill?: boolean; answer?: boolean } = {}): boolean | Promise<boolean> {
    const inbox = this.questions?.inbox;
    if (!inbox || decision.kind === "control") return false;
    // An unaddressed reply goes to whatever card is focused, which may be a real agent's.
    const reply = practice ? null : /^reply(?:,\s*|\s+)(.+)$/iu.exec(utterance.text.trim());
    const named = decision.kind === "addressed" && !decision.command ? decision : null;
    if (!reply && !named) return false;
    const body = reply ? reply[1]!.trim() : withoutRepeatedCallSign(named!.text.trim(), named!.target.name);
    const target = reply ? null : named!.target;
    const report = this.openCards.current;
    const address = target && { key: target.key, sessionId: target.sessionId };
    const candidates = addressedCards(report?.cards ?? [], address);
    const card = focusedVoiceCard(candidates);
    const owner = target ?? (card && roster.find(r => r.sessionId === card.sessionId || (card.kind !== "question" && r.key === card.agentKey))) ?? null;
    const item: OpenCard = { time, entry, message: body, heldSends, card: { id: utterance.id, state: "pending", reason: "inbox-action",
      parts: [{ target: owner, text: body }], deadline: null, openQuestions: 0, candidates: [] } };
    const notice = (detail: string, reason: string) => {
      entry.rule = reason;
      entry.outcome = "cancelled";
      entry.detail = detail;
      this.publish({ ...item.card, state: "cancelled", reason, detail });
      return true;
    };
    const submit = !mode.answer && /^submit[.!?]*$/iu.test(body);
    const eligibleCapture = (at: number) => Number.isFinite(at) && this.openCards.captureTiming(time.openedAt, at) === "eligible";
    // An unnamed card fill also carries choice phrases ("option B") that only a one-decision plan takes.
    const planCommand = (submit || isFormChoice(body) || mode.fill === true) && inbox.formsEnabled() && !(mode.cardFill && target);
    const plan = planCommand && report ? planVoiceTarget(report.cards, address) : undefined;
    const forms = planCommand ? inbox.forms() : [];
    const form = plan && forms.find(f => f.id === plan.id);
    const windowId = report?.windowId;
    const name = owner ? spokenNameLabel(owner) : "reply";
    // Only a phrase that names the agent needs the wake word: “reply” stays with the focused card.
    const say = (command: string) => withWakeWord(name + ", " + command, owner ? mode.wakeWord : undefined);
    const notOpen = () => {
      const formName = owner ? name + "'s plan form" : "the plan form";
      return notice("Open " + formName + (submit ? " to submit it" : " and say your choice again"), "form-not-open");
    };
    if (planCommand && target && !plan && candidates.some(c => c.kind === "plan")) {
      return notice("Focus the plan form you want and say it again.", "question-notice");
    }
    if (planCommand && target && !form && forms.some(f => f.sessionId === target.sessionId)) return notOpen();
    if (form && windowId) {
      if (this.formOwner?.ownsReview(form.id)) return notice("Finish the active voice form first.", "question-notice");
      const signal = this.lifetime.signal;
      const current = () => {
        const live = this.openCards.current;
        return !signal.aborted && live?.windowId === windowId && planVoiceTarget(live.cards, address)?.id === form.id &&
          inbox.formsEnabled() && inbox.forms().some(f => f.id === form.id);
      };
      const capturedAtMonotonicMs = questionCaptureTime();
      if (!eligibleCapture(capturedAtMonotonicMs)) return notice("The open card changed. Say it again.", "question-notice");
      entry.rule = submit ? "form-submit" : "form-fill";
      entry.outcome = "control";
      if (submit) {
        const retry = () => notice("Still matching a plan choice. When the selection appears, say “" + say("submit") + "” again.", "question-notice");
        if (this.forms.isMatching(form.id)) return retry();
        const submitId = this.forms.request(form.id, capturedAtMonotonicMs, missing => {
          if (missing === undefined) notOpen();
          else if (missing === "matching") retry();
          else notice("Not sent. The " + spokenOrdinal(missing) + " one has no answer yet. Say “" + say(spokenOrdinal(missing) + " one A") + "”.", "form-incomplete");
        });
        inbox.emit({ type: "voice_form_submit", address, windowId, reviewId: form.id, submitId });
        return true;
      }
      const match = this.forms.beginFill(form.id, capturedAtMonotonicMs);
      return formChoices(form, body, this.decider, owner, signal, mode.modelFill, this.forms.get(form.id)?.selections).then(selections => {
        if (signal.aborted) return true;
        if (!selections || !current()) return notice("No matching decision. Say its position and option letter.", "question-notice");
        const changes = match.apply(selections);
        if (!changes) return notice("Open the plan form and say your selection again.", "question-notice");
        if (changes.length) inbox.emit({ type: "voice_form_fill", address, windowId, reviewId: form.id, selections: changes, capturedAtMonotonicMs });
        return true;
      }).finally(match.finish);
    }
    // Explicit question-answer phrases retain their phase 13 meaning even beside an inbox reply box.
    if (target && (explicitAnswerText(body) !== undefined || this.isQuestionChoice(body, [target], questionCaptureTime))) return false;
    let actionCard = card;
    if (target) {
      // A named command identifies its control across the agent's open cards. Plain
      // dictation is contextual, and an unnamed "reply" always stays with the focused card.
      const command = namedInboxCommand(body);
      // routeUtterance already classified interrupts. A remaining "stop" is message text.
      if (command?.action === "stop") return false;
      const offering = candidates.filter(c => (c.kind === "report" || c.kind === "stuck" || c.kind === "reply") &&
        (command ? c.actions?.includes(command.action) : spokenInboxAction(c.actions ?? [], body, false)));
      const selected = focusedVoiceCard(offering);
      if (command?.action === "mark-read") {
        // Reports and Replies share the rule: the open card first, else the agent's only unread one.
        const readable = (c: (typeof candidates)[number]) => c.kind === "report" || c.kind === "reply";
        // Named for what the operator would open: a drawn report, else a drawn Reply, else what the agent has.
        const drawnKind = candidates.some(c => c.kind === "report") ? "report" : candidates.some(c => c.kind === "reply") ? "reply" : undefined;
        const openFirst = (drawnKind ?? (target && inbox.unreadKind(target)) ?? "report") === "reply"
          ? "Open the reply first." : "Open the report first.";
        if (!selected && candidates.some(readable)) return notice(openFirst, "question-notice");
        const open = selected && readable(selected) ? { kind: selected.kind as "report" | "reply", id: selected.id } : null;
        const read = inbox.markReadTarget(target, open);
        if (!read) return notice(openFirst, "question-notice");
        actionCard = candidates.find(c => c.kind === read.kind && c.id === read.id);
        if (!actionCard) {
          // A sole unread report or Reply can be addressed even without a dashboard. Recheck the
          // target before running the button's operator action after the cancel window.
          item.inboxAction = async () => {
            const again = inbox.markReadTarget(target, null);
            const invoked = again?.kind === read.kind && again.id === read.id && await inbox.markUndrawnRead(read);
            return invoked ? "invoked" : "unavailable";
          };
        }
      } else if (command && !offering.length) {
        return notice(inboxActionDetails.unavailable, "inbox-action");
      } else if (offering.length && (command || !card || card.kind === "report" || card.kind === "stuck" || card.kind === "reply")) {
        actionCard = selected;
        if (!actionCard && command) return notice("Focus the card you want and say it again.", "question-notice");
      }
    }
    if (!item.inboxAction) {
      if (!actionCard || !windowId || (actionCard.kind !== "report" && actionCard.kind !== "stuck" && actionCard.kind !== "reply")) return false;
      if (!eligibleCapture(questionCaptureTime())) return notice("The open card changed. Say it again.", "question-notice");
      const action = spokenInboxAction(actionCard.actions ?? [], body, !!reply);
      if (!action || action.action === "stop") return false;
      const { kind, id } = actionCard;
      item.inboxAction = () => {
        const live = this.openCards.current;
        if (live?.windowId !== windowId || !live.cards.some(c => c.kind === kind && c.id === id && c.actions?.includes(action.action))) return Promise.resolve("unavailable");
        const requestId = crypto.randomUUID();
        return new Promise(resolve => {
          const finish = (result: InboxActionResult) => {
            clearTimeout(request.timer);
            this.inboxRequests.delete(requestId);
            resolve(result);
          };
          const timer = setTimeout(finish, VOICE_INBOX_ACTION_TIMEOUT_MS, "unavailable").unref();
          const request = { claimed: false, timer, finish };
          this.inboxRequests.set(requestId, request);
          inbox.emit({ type: "voice_inbox_action", address, windowId, kind, cardId: id, ...action, requestId });
        });
      };
    }
    if (this.open.size + this.delivering.size >= MAX_ACTIVE_CARDS) return true;
    entry.rule = "inbox-action";
    recordMatchedName(entry, owner);
    this.openCard(item);
    return true;
  }

  claimInbox(id: string) {
    const request = this.inboxRequests.get(id);
    if (!request || request.claimed) return false;
    request.claimed = true;
    clearTimeout(request.timer);
    request.timer = setTimeout(request.finish, VOICE_INBOX_ACTION_TIMEOUT_MS, "unconfirmed").unref();
    return true;
  }

  completeInbox(id: string, invoked: boolean) {
    const request = this.inboxRequests.get(id);
    if (!request?.claimed) return false;
    request.finish(invoked ? "invoked" : "unavailable");
    return true;
  }

  private routeQuestion(utterance: VoiceUtterance, decision: VoiceRouteDecision, entry: HeardEntry,
    time: ActionTime, questionCaptureTime: () => number, unsure: VoiceCard[], heldSends?: Set<string>, practice?: ReadonlySet<string>): boolean | Promise<boolean> {
    const words = utterance.text.trim();
    const correction = /^no(?:,\s*|\s+)(.+)$/iu.exec(words);
    if (correction) {
      const latest = this.correctionTarget(time);
      if (!latest?.answer) return false;
      // A typed practice correction never replaces a real agent's answer.
      if (practice && !practiceOwned(latest.card, practice)) return false;
      const review = this.questions!.pending().find(q => q.id === latest.answer!.reviewId);
      entry.outcome = "control";
      entry.rule = "switch-answer";
      const index = spokenIndex(correction[1]!, true);
      if (index !== undefined && review && performance.now() < latest.answerExpiresAt! && review.decisions?.[0]?.options[index]) {
        return this.prepareAnswer(latest, review, "option " + (index + 1), false, { id: utterance.id, time }).then(() => true);
      }
      return true;
    }
    const picks = unsure.filter(c => c.candidates[0]?.kind === "question");
    const index = /^option /iu.test(words) ? undefined : spokenIndex(words, false, false);
    if (picks.length && index !== undefined && index >= 0) {
      const retired = this.priorChoices.some(window => window.reason === "answer" && window.state === "unsure" &&
        offsetUs(window.from, time) <= 0 && offsetUs(time, window.until) <= 0);
      const row = !retired && picks.length === 1 && picks[0]!.candidates[index];
      entry.outcome = "control";
      entry.rule = "pick-question";
      return row ? this.pick(picks[0]!.id, row.id, time) : true;
    }
    if (decision.kind === "control") return false;
    const reply = practice ? null : /^reply(?:,\s*|\s+)([\s\S]+)$/iu.exec(words);
    const addressed = (decision.kind === "addressed" && !decision.command) ||
      (decision.kind === "needs-model" && decision.reason === "second-name") ? decision : null;
    const ambiguous = decision.kind === "needs-model" && decision.reason === "ambiguous-name" && !decision.command ? decision : null;
    if (!reply && !addressed && !ambiguous) return false;
    const target = reply ? null : addressed?.target ?? null;
    const body = reply ? reply[1]!.trim() : addressed ? withoutRepeatedCallSign(addressed.text.trim(), addressed.target.name)
      : ambiguous!.text.trim();
    if (!body) return false;
    const answer = explicitAnswerText(body);
    const choiceCommand = this.isQuestionChoice(body, target ? [target] : ambiguous?.candidates ?? [], questionCaptureTime);
    const explicit = !reply && (answer !== undefined || choiceCommand);
    if (!explicit && !(reply && this.openCards.replyWindows().length)) return false;
    const monotonicMs = questionCaptureTime();
    if (this.open.size + this.delivering.size >= MAX_ACTIVE_CARDS) return true;
    const content = explicit ? answer ?? body : body;
    const item: OpenCard = { entry, time, message: body, heldSends, answerCapture: { ...time, monotonicMs, sequence: ++this.answerSequence },
      card: { id: utterance.id, reason: "answer", state: "pending", parts: [{ target, text: body }],
        openQuestions: 0, deadline: null, candidates: [] } };
    if (!Number.isFinite(monotonicMs)) {
      this.questionNotice(item, "The clock changed during capture. Say your answer again.");
      return true;
    }
    if (ambiguous && explicit) {
      item.recipientAnswer = { words: content, choiceCommand };
      item.pickTargets = ambiguous.candidates;
      item.card = { ...item.card, state: "unsure", reason: "ambiguous-name", candidates: ambiguous.candidates.map(agentRow) };
      item.choicesOfferedAt = laterTime(time, this.now());
      this.openCard(item);
      return true;
    }
    return this.routeCapturedAnswer(item, target, content, choiceCommand, true);
  }

  private capturedQuestions(target: SpokenName | null, monotonicMs: number): ReviewItem[] {
    const reviews = target ? (target.sessionId ? this.questions!.forSession(target.sessionId) : []) : this.questions!.pending();
    return reviews.filter(review => {
      const times = this.questionTimes.get(review);
      // Restored pending questions predate this listener. A question that closed
      // during transcription still counts, so its answer cannot move to a neighbor.
      return (times?.created === undefined || times.created <= monotonicMs) &&
        (review.status === "pending" || (times?.closed !== undefined && times.closed >= monotonicMs));
    });
  }

  private isQuestionChoice(words: string, targets: readonly SpokenName[], questionCaptureTime: () => number): boolean {
    const choice = requestedChoice(words);
    if (!Array.isArray(choice)) return choice !== undefined;
    if (!targets.length) return false;
    const capturedAt = questionCaptureTime();
    // Keep an indeterminate named list on the answer route so it gets the clock-change notice.
    if (!Number.isFinite(capturedAt)) return true;
    // A named badge list can claim an answer only when every possible question takes checkboxes.
    // An explicit reply uses the confirmed card and matches its options after choosing the target.
    return targets.every(target => {
      const candidates = this.capturedQuestions(target, capturedAt);
      return candidates.length > 0 && candidates.every(q => q.decisions?.[0]?.multiSelect === true);
    });
  }

  /** `messageFallback`: the utterance is still unrouted, so returning false delivers it as a message. */
  private routeCapturedAnswer(item: OpenCard, target: SpokenName | null, content: string, choiceCommand: boolean,
    messageFallback = false): boolean | Promise<boolean> {
    const candidates = this.capturedQuestions(target, item.answerCapture!.monotonicMs);
    const pending = candidates.filter(q => q.status === "pending");
    recordMatchedName(item.entry, target);
    if (!target && !pending.length) return false;
    // A badge list that took the answer route had a checkbox question at capture time.
    if (!pending.length && messageFallback && choiceCommand && singleOptionVerbChoice(content)) return false;
    if (!pending.length) {
      this.questionNotice(item, spokenNameLabel(target!) + " has no open questions");
      return true;
    }
    if (!content && target) {
      this.offerQuestions(item, pending, target, content, choiceCommand);
      return true;
    }
    return this.routeAnswerContent(item, candidates, content, choiceCommand, target).then(() => true);
  }

  private offerQuestions(item: OpenCard, pending: ReviewItem[], target: SpokenName, words: string, choiceCommand: boolean): void {
    item.choicesOfferedAt = laterTime(item.time, this.now());
    item.questionPick = { target, words, choiceCommand };
    item.card.state = "unsure";
    item.card.candidates = pending.map((q, i) => ({ kind: "question", id: q.id, title: q.title,
      detail: (i + 1) + " · asked " + Math.max(0, Math.floor((Date.now() - q.createdAt) / 60000)) + "m ago" }));
    this.openCard(item);
  }

  private confirmationSignal(signal?: AbortSignal): AbortSignal {
    const signals = [this.lifetime.signal, AbortSignal.timeout(VOICE_DASHBOARD_CONFIRM_MS)];
    if (signal) signals.push(signal);
    return AbortSignal.any(signals);
  }

  private prepareQuestionReply(item: OpenCard, review: ReviewItem, words: string, choiceCommand: boolean, open?: ReviewItem) {
    const woke = this.questionTimes.get(review)?.reminded;
    if (woke !== undefined && item.answerCapture!.monotonicMs <= woke) {
      if (this.open.get(item.card.id) === item) this.take(item);
      this.questionNotice(item, "This question reopened after you spoke. Say your answer again.");
      return;
    }
    const allowText = !choiceCommand && (review.id === open?.id || !review.decisions?.length);
    return this.prepareAnswer(item, review, words, allowText);
  }

  private questionNotice(item: OpenCard, detail: string): void {
    item.entry.detail = detail;
    item.entry.outcome = "cancelled";
    this.heard.save(item.entry);
    this.publish({ ...item.card, state: "cancelled", reason: "question-notice", detail, deadline: null });
  }

  private syncResolving(): void {
    const next = [...this.open.values()].some(({ card }) => card.state === "resolving");
    if (next === this.resolvingOpen) return;
    this.resolvingOpen = next;
    this.onResolvingChange?.(next);
  }

  private reserveAnswer(item: OpenCard): void {
    const id = item.card.id;
    item.card = { ...item.card, state: "resolving", candidates: [] };
    item.modelStep = new AbortController();
    this.open.set(id, item);
    this.pendingVoiceActions.push({ id, kind: "card", ...item.time, cancel: () => this.cancel(id) });
    this.syncResolving();
  }

  private async routeAnswerContent(item: OpenCard, candidates: ReviewItem[], words: string, choiceCommand: boolean,
    target: SpokenName | null, picked?: ReviewItem): Promise<void> {
    const fixed = picked ?? (target && candidates.length === 1 ? candidates[0] : undefined);
    // An unnamed reply exists only for a live dashboard, which may be suspended under load.
    const windows = target ? this.openCards.reportingWindows() : this.openCards.replyWindows();
    // A single named or picked question has a destination even with every dashboard
    // closed. Its Other field still needs a confirmed open card to accept dictation.
    if (fixed && (!windows.length || choiceCommand || !fixed.decisions?.[0]?.allowOther)) {
      await this.prepareQuestionReply(item, fixed, words, choiceCommand);
      return;
    }
    if (!windows.length) {
      if (target) this.offerQuestions(item, candidates.filter(q => q.status === "pending"), target, words, choiceCommand);
      return;
    }
    const drawn = this.openCards.target(candidates, !!target);
    const previousWindow = this.openCards.dashboard;
    const calibratingTarget = this.openCards.calibrating ? drawn?.id : undefined;
    this.reserveAnswer(item);
    const windowId = await this.openCards.confirmReplyWindow(windows, this.questions!.confirmFocus, this.confirmationSignal(item.modelStep!.signal));
    if (this.open.get(item.card.id) !== item) return;
    const current = new Map(this.questions!.pending().map(q => [q.id, q]));
    const pending = candidates.filter(q => current.has(q.id));
    // Include the originally eligible cards when reading focus. Settling one while
    // we await the report must not turn its unfocused neighbor into the sole target.
    const focused = this.openCards.target(candidates, !!target);
    // Picking sets a new time for cancellation priority. Only the original
    // speech can establish whether the operator dictated into an open card.
    const capture = item.answerCapture!;
    const timing = this.openCards.captureTiming(capture.openedAt, capture.monotonicMs);
    const changedDuringCalibration = windowId === previousWindow && calibratingTarget && calibratingTarget !== focused?.id;
    const open = windowId && focused && timing === "eligible" && this.openCards.footerOwner(focused.id) === windowId &&
      !changedDuringCalibration ? focused : undefined;
    const destination = fixed ?? open;
    const review = destination && current.get(destination.id);
    if (review) {
      await this.prepareQuestionReply(item, review, words, choiceCommand, open);
      return;
    }
    this.take(item);
    if (target) {
      if (pending.length && !fixed) this.offerQuestions(item, pending, target, words, choiceCommand);
      else this.questionNotice(item, "That question is already settled.");
    } else if ((!windowId && (drawn || !previousWindow)) || (focused && timing !== "eligible" && (timing === "uncertain" || windowId !== previousWindow)) ||
      changedDuringCalibration) {
      this.questionNotice(item, "Question focus changed near the start of speech. Say “reply” and your answer again.");
    }
  }

  private async prepareAnswer(item: OpenCard, review: ReviewItem, words: string, allowText: boolean,
    correction?: { id: string; time: ActionTime }): Promise<void> {
    const id = correction?.id ?? item.card.id;
    const signal = this.lifetime.signal;
    const capture = correction
      ? { ...correction.time, monotonicMs: this.questionTime(correction.time), sequence: ++this.answerSequence }
      : item.answerCapture!;
    if (this.formOwner?.ownsReview(review.id)) {
      if (this.open.get(id) === item) this.take(item);
      return this.questionNotice(item, "Finish the active voice form first.");
    }
    const attempt = { ...capture, reviewId: review.id };
    const accepted = this.lastAnswer.get(review.id);
    if (accepted && compareAnswerCaptures(attempt, accepted) < 0) {
      if (!correction && this.open.get(id) === item) this.take(item);
      return;
    }
    if (!correction) {
      item.answerAttempt = attempt;
      if (this.open.get(id) !== item) this.reserveAnswer(item);
    }
    const target = item.card.parts[0]?.target ?? null;
    const result = await matchAnswer(review, words, allowText, this.decider, target, item.modelStep?.signal ?? signal);
    // A concurrent correction can have changed the action ID while matching. Compare
    // capture times on the live item; its original time still orders spoken Cancel.
    const previousId = item.card.id;
    if (signal.aborted || this.open.get(previousId) !== item || this.state().mode === "off") return;
    const latest = this.lastAnswer.get(review.id);
    if (latest && compareAnswerCaptures(attempt, latest) < 0) return;
    if (!this.questions!.pending().some(q => q.id === review.id)) {
      this.take(item);
      this.questionNotice(item, "That question is already settled.");
      return;
    }
    if (!result || result === "matcher-failed") {
      if (correction) return;
      this.take(item);
      this.questionNotice(item, result === "matcher-failed" ? "Could not match an option. Try again." : "No matching option.");
      return;
    }
    for (const other of this.open.values()) {
      if (other === item || other.answerAttempt?.reviewId !== review.id) continue;
      if (compareAnswerCaptures(other.answerAttempt, attempt) > 0) continue;
      if (!this.cancel(other.card.id)) { this.take(item); return; }
    }
    item.answerAttempt = attempt;
    this.lastAnswer.set(review.id, attempt);
    clearTimeout(item.timer);
    const window = this.window();
    const windowMs = window.enabled ? window.seconds * 1000 : 0;
    const deadline = Date.now() + windowMs;
    const expiresAt = performance.now() + windowMs;
    item.answerExpiresAt = expiresAt;
    if (correction) {
      // Replace the action in place so delayed buttons cannot act on the new answer,
      // while spoken Cancel still follows the original capture order.
      this.open.delete(previousId);
      this.open.set(id, item);
      const action = this.pendingVoiceActions.find(a => a.kind === "card" && a.id === previousId)!;
      action.id = id;
      action.cancel = () => this.cancel(id);
      if (!item.answer?.footerWindowId) this.questions!.removeCompanion(previousId);
    }
    item.answer = { ...result, id, originId: item.entry.id, reviewId: review.id, deadline, windowMs, switched: !!correction,
      footerWindowId: this.openCards.footerOwner(review.id) };
    if (!correction) this.recordCorrectionTarget(false);
    item.card = { ...item.card, id, state: "pending", reason: "voice-answer", detail: undefined, candidates: [], questionTitle: review.title, deadline, windowMs,
      parts: [{ target: target ?? this.state().roster.find(row => row.sessionId === review.sessionId) ?? null, text: result.text }] };
    item.entry.rule = "voice-answer";
    item.entry.outcome = "pending";
    this.heard.save(item.entry);
    if (windowMs) this.armCountdown(item, Math.max(0, Math.ceil(expiresAt - performance.now())));
    // Sync resolving after armCountdown opens the Cancel window so queued replies see zero gap.
    this.syncResolving();
    this.questions!.publish(review.id, item.answer);
    if (!item.answer.footerWindowId) this.publish(item.card);
    if (!windowMs) {
      // In a separated capture still routing, a Cancel later in the capture must reach it first.
      // Its zero-length window has not started, so the card has no deadline to expire meanwhile.
      if (item.heldSends && this.activeHolds.has(item.heldSends)) {
        item.card = { ...item.card, deadline: null };
        item.heldSends.add(id);
      } else await this.sendNow(id);
    }
  }

  /**
   * Hand a `needs-model` decision to the model step without holding the listener's request.
   *
   * The card is open, and in the cancel order, from the start, so "cancel" stops it while it is
   * resolving; it is published as `resolving` only once the step has taken a second, so a quick
   * answer shows no intermediate state. A card cancelled, or voice turned off, while the step
   * runs is gone from `open` when the answer comes, and that answer is dropped.
   */
  private startModelStep(decision: NeedsModel, utterance: VoiceUtterance, entry: HeardEntry, time: ActionTime,
    heldSends?: Set<string>): void {
    const { id } = utterance;
    entry.rule = decision.reason;
    recordMatchedName(entry, decision.reason === "second-name" ? decision.target : null);
    entry.outcome = "resolving";
    this.setMessage(entry, [messagePart(decision.text, decision.reason === "second-name" ? decision.target : null, "resolving")],
      decision.reason === "ambiguous-name" && decision.command === "stop");
    const possible = decision.reason === "ambiguous-name" ? new Set([...decision.candidates, ...decision.splits.map(s => s.target)]) : decision.candidates;
    const candidates = [...possible].map(agentRow);
    const modelStep = new AbortController();
    const item: OpenCard = {
      entry, time, heldSends,
      message: decision.text,
      choicesOfferedAt: laterTime(time, this.now()),
      modelStep,
      commands: decision.reason === "ambiguous-name" ? [decision.command] : undefined,
      card: { id, state: "resolving", deadline: null, openQuestions: 0, reason: decision.reason, candidates,
        parts: [{ target: decision.reason === "second-name" ? decision.target : null, text: utterance.text }] },
    };
    this.open.set(id, item);
    this.speech?.resolving?.();
    this.pendingVoiceActions.push({ id, kind: "card", ...time, cancel: () => this.cancel(id) });
    this.syncResolving();
    item.timer = setTimeout(() => {
      if (this.open.get(id) !== item) return;
      item.resolvingVisible = true;
      this.publish(item.card);
    }, VOICE_RESOLVING_AFTER_MS);
    item.timer.unref?.();
    const startedAt = performance.now();
    const ask = async (current: NeedsModel): Promise<VoiceDecisionResult> => {
      const questions = voiceQuestionsFor(current, utterance);
      if (!questions.length) return { rung: "none", answers: [], detail: "manual selection required" };
      const involved = new Set(questions.flatMap(q => q.kind === "split" ? [q.first.id, q.second.id] :
        q.kind === "who" ? q.candidates.map(c => c.id) : []));
      const agents = current.candidates.filter(c => involved.has(c.key)).map(c => c.agent);
      try {
        return await this.decider.ask(questions, { agents, signal: modelStep.signal, startedAt });
      } catch {
        return { rung: "none", answers: [], detail: "routing failed" };
      }
    };
    const settle = async (): Promise<void> => {
      let result = await ask(decision);
      if (this.open.get(id) !== item) return;
      if (decision.reason === "ambiguous-name" && decision.splits.length) {
        const target = decision.candidates.find(c => c.key === result.answers[0]?.choice);
        if (target) {
          decision = { ...decision, target, reason: "second-name",
            candidates: [...new Set([target, ...decision.splits.map(s => s.target)])] };
          recordMatchedName(entry, target);
          this.closeChoices(item);
          item.card = { ...item.card, reason: decision.reason,
            parts: [{ ...item.card.parts[0]!, target }], candidates: decision.candidates.map(agentRow) };
          if (item.resolvingVisible) {
            this.publish(item.card);
            if (this.open.get(id) !== item) return;
          }
          result = await ask(decision);
          if (this.open.get(id) !== item) return;
        } else {
          item.remainingSplits = decision.splits;
        }
      }
      delete item.modelStep;
      clearTimeout(item.timer);
      this.closeChoices(item);
      const resolved = resolveVoiceDecision(decision, result);
      const verdict = resolved.state === "unsure" ? "not sure" : resolved.reason;
      entry.detail = `${result.detail}: ${verdict}`;
      if (resolved.state === "unsure") {
        const card: VoiceCard = { ...item.card, state: "unsure", candidates: decision.candidates.map(agentRow) };
        if (decision.reason === "second-name") {
          setSplitPicks(item, card, decision.target, decision.splits);
        }
        this.openCard({ ...item, timer: undefined, card, pickTargets: decision.candidates });
        return;
      }
      if (resolved.reason === "model") recordMatchedName(entry, resolved.parts[0]!.target);
      this.openCard({ ...item, timer: undefined, commands: resolved.commands ?? item.commands,
        card: { ...item.card, state: "pending", reason: resolved.reason, candidates: [], parts: resolved.parts,
          ...(resolved.reason === "mention" && decision.reason === "second-name" && { mentions: decision.candidates.filter(t => t.key !== resolved.parts[0]?.target?.key) }) } });
    };
    this.trackResolution(id, settle());
  }

  private trackResolution(id: string, work: Promise<void>): void {
    const done = work.finally(() => { if (this.resolutions.get(id) === done) this.resolutions.delete(id); });
    this.resolutions.set(id, done);
  }

  private openCard(item: OpenCard): void {
    const { card, entry } = item;
    // A resolving card already has its place in capture order, including ties.
    if (!this.open.has(card.id)) {
      this.pendingVoiceActions.push({ id: card.id, kind: "card", ...item.time, cancel: () => this.cancel(card.id) });
    }
    this.open.set(card.id, item);
    entry.outcome = card.state;
    this.syncMessage(item);
    if (card.state === "unsure") {
      const unsure = Array.from(this.open.values()).filter((item) => item.card.state === "unsure");
      if (unsure.length > MAX_UNSURE_CARDS) {
        const oldest = unsure.reduce((first, next) => offsetUs(next.time, item.time) < offsetUs(first.time, item.time) ? next : first);
        this.cancel(oldest.card.id, "Replaced by a newer unsure card.");
        if (oldest === item) return;
      }
    }
    if (card.state === "pending") {
      const window = this.window();
      card.openQuestions = this.openQuestionCount(card);
      // A separated capture is still routing. Nothing it opens may act yet - an immediate Stop
      // or, with the Cancel window Off, an immediate send: a Cancel later in the capture must
      // reach its card first. The capture releases its held cards in spoken order when done.
      // Once the capture holds an action, every later card waits behind it too: a message's
      // countdown must not run out before a Stop spoken ahead of it has been released.
      // A resend always counts down, so the Cancel window Off does not send it at once.
      const actsNow = (!window.enabled && !card.resend) || !!item.commands?.includes("stop");
      if (item.heldSends && this.activeHolds.has(item.heldSends) && (actsNow || item.heldSends.size > 0)) {
        item.heldSends.add(card.id);
        this.publish(card);
        this.syncResolving();
        return;
      }
      if (this.releasePending(item, window)) {
        this.syncResolving();
        return;
      }
    }
    this.publish(card);
    // Queue the routing question ("ask") before releasing `resolving` so it takes priority ahead of
    // queued background announcements, and clear resolving after armCountdown so Cancel window has no gap.
    if (card.state === "unsure" && !item.questionPick && this.open.get(card.id) === item) this.speech?.unsure(card);
    this.syncResolving();
  }

  /**
   * Starts what an open pending card does now: deliver its Stop parts, send it at once (only
   * Stops, or the Cancel window Off), or arm its countdown. Returns the send when it went out at
   * once; otherwise the caller publishes the card with its countdown.
   */
  private releasePending(item: OpenCard, window = this.window()): Promise<boolean> | undefined {
    const { card } = item;
    if (card.parts.length > 1 && item.commands?.includes("stop")) {
      card.parts = card.parts.map((part, i) => item.commands?.[i] === "stop" ? { ...part, immediateStop: true } : part);
      const delivery = this.newDelivery(item);
      const { signal } = this.lifetime;
      const stops = card.parts.flatMap((_, index) => item.commands?.[index] === "stop"
        ? [this.deliverPart(delivery, index, "stop", () => !signal.aborted)] : []);
      const done = Promise.all(stops).then(() => {
        if (this.open.get(card.id) !== item) return;
        item.card = { ...card, parts: delivery.card.parts.map((part, index) => ({ ...part, ...delivery.results[index] })) };
        this.publish(item.card);
      });
      item.splitStops = { delivery, done };
    }
    const stopsOnly = card.parts.every((_, index) => item.commands?.[index] === "stop");
    // The daemon chose a resend's words and the operator has not seen them yet: it always counts down.
    if (stopsOnly || (!window.enabled && !card.resend)) return this.sendNow(card.id);
    const ms = window.enabled ? window.seconds * 1000 : VOICE_RESEND_WINDOW_OFF_MS;
    card.windowMs = ms;
    card.deadline = Date.now() + ms;
    this.armCountdown(item, ms);
    return undefined;
  }

  // Claim synchronously before delivery can yield, so a timer and a button can't both send.
  private take(item: OpenCard, at?: ActionTime): void {
    this.closeChoices(item, at);
    clearTimeout(item.timer);
    this.open.delete(item.card.id);
    if (item.answer) {
      this.recordCorrectionTarget(true);
      this.questions?.publish(item.answer.reviewId, null);
    }
    const index = this.pendingVoiceActions.findIndex((a) => a.kind === "card" && a.id === item.card.id);
    if (index >= 0) this.pendingVoiceActions.splice(index, 1);
    if (item.card.deadline !== null) {
      this.onCancelWindowChange?.([...this.open.values()].some(({ card }) => card.state === "pending" && !!card.windowMs));
    }
    this.syncResolving();
  }

  cancelEditedAnswer(reviewId: string, originId: string): boolean {
    const item = [...this.open.values()].find(i => i.answer?.reviewId === reviewId && i.answer.originId === originId);
    return !!item && this.cancel(item.card.id);
  }

  cancel(id: string, detail?: string, capturedAt?: ActionTime, captureKey?: string): boolean {
    const item = this.open.get(id);
    if (!item) return false;
    if (capturedAt?.openedAtHostUs !== undefined && item.speechDeadlineUs !== undefined &&
        capturedAt.openedAtHostUs >= item.speechDeadlineUs) return false;
    if (item.card.deadline !== null && Date.now() >= item.card.deadline) {
      if (!captureKey || this.speechCaptures.get(captureKey)?.cardId !== id) return false;
    }
    return this.settleUnsent(item, "cancelled", detail, capturedAt);
  }

  private settleUnsent(item: OpenCard, outcome: "cancelled" | "failed", detail?: string, capturedAt?: ActionTime, showDetail = false): boolean {
    const id = item.card.id;
    this.speech?.stop(id);
    this.take(item, capturedAt);
    item.modelStep?.abort();
    item.entry.outcome = outcome;
    if (detail) item.entry.detail = detail;
    const message = item.entry.message;
    if (message) {
      delete message.choosing;
      // A split's stops report their own results through the delivery.
      message.parts.forEach((part, index) => { if (!item.splitStops || item.commands?.[index] !== "stop") part.outcome = outcome; });
    }
    this.markResend(item.card, outcome);
    this.heard.save(item.entry);
    if (item.splitStops) {
      const { delivery, done } = item.splitStops;
      for (const index of item.card.parts.keys()) {
        if (item.commands?.[index] !== "stop") delivery.results[index] = { outcome, detail };
      }
      if (delivery.card.parts.every((_, i) => delivery.results[i])) {
        delivery.ready = true;
        this.publishDelivery(delivery);
      } else {
        const stopping: VoiceCard = { ...delivery.card, state: outcome,
          parts: delivery.card.parts.map((part, i) => ({ ...part, ...delivery.results[i] })) };
        this.delivering.set(id, stopping);
        this.publish(stopping);
        void done.then(() => {
          if (this.delivering.get(id) !== stopping) return;
          this.delivering.delete(id);
          delivery.ready = true;
          this.publishDelivery(delivery);
        });
      }
    } else if (outcome === "failed" || (!item.answer?.footerWindowId && !(item.answerAttempt && !item.answer))) {
      this.publish({ ...item.card, state: outcome, deadline: null, ...((outcome === "failed" || showDetail) && { detail }) });
    }
    return true;
  }

  async pick(id: string, candidateId: string, time?: ActionTime): Promise<boolean> {
    const item = this.open.get(id);
    if (item?.card.state !== "unsure" || !item.card.candidates.some((c) => c.id === candidateId)) return false;
    if (item.questionPick) {
      const { target, words, choiceCommand } = item.questionPick;
      const pending = this.questions!.pending().filter(q => q.sessionId === target.sessionId);
      const review = pending.find(q => q.id === candidateId);
      if (review && !words) {
        if (item.modelStep) return false;
        item.modelStep = new AbortController();
        const isPending = () => this.questions!.pending().some(q => q.id === candidateId && q.sessionId === target.sessionId);
        const opened = await this.openCards.openQuestion(candidateId, this.questions!.confirmFocus, windowId => {
          if (!isPending()) return false;
          this.questions!.open(windowId, review);
          return true;
        }, this.confirmationSignal(item.modelStep.signal));
        if (this.open.get(id) !== item) return false;
        delete item.modelStep;
        if (!opened && isPending()) {
          item.card = { ...item.card, detail: "Focus a dashboard, then choose this question again." };
          this.publish(item.card);
        } else {
          this.take(item, time);
          this.questionNotice(item, opened ? "Opened question." : "That question is already settled.");
        }
        return true;
      }
      this.take(item, time);
      delete item.questionPick;
      if (!review) this.questionNotice(item, "That question is already settled.");
      else if (words) {
        this.questions!.removeCompanion(id);
        item.time = time ?? this.now();
        const work = this.routeAnswerContent(item, pending, words, choiceCommand, target, review)
          .catch(() => {
            if (this.open.get(id) !== item) return;
            this.take(item);
            this.questionNotice(item, "Could not match an option. Try again.");
          });
        this.trackResolution(id, work);
      }
      return true;
    }
    if (item.focusPick) {
      const target = item.pickTargets?.find(c => c.key === candidateId);
      if (!target) return false;
      this.speech?.stop(id);
      this.take(item, time);
      // The card has done its job: a focus that succeeds shows none, and a failure publishes its notice in its place.
      this.questions?.removeCompanion(id);
      this.requestFocus(item.entry, target, { bySound: false, picked: true });
      return true;
    }
    const roster = this.state().roster;
    const split = item.splitPicks?.get(candidateId);
    const target = item.splitPicks ? split?.target ?? item.card.parts[0]?.target
      : item.pickTargets?.find(c => c.key === candidateId);
    if (!target) return false;
    const pickedAt = time ?? this.now();
    let parts = [{ target, text: item.message }];
    if (split) {
      const first = item.card.parts[0]?.target;
      if (!first) return false;
      parts = [{ target: first, text: split.head }, { target, text: split.tail }];
    }
    if (parts.some(part => !this.checkedTarget(roster, part.target, split ? "deliver" : "single-pick"))) return false;
    this.speech?.stop(id);
    if (item.recipientAnswer) {
      const { words, choiceCommand } = item.recipientAnswer;
      this.take(item, pickedAt);
      this.questions!.removeCompanion(id);
      delete item.recipientAnswer;
      item.time = pickedAt;
      item.card = { ...item.card, reason: "answer", candidates: [], parts: [{ target, text: words }] };
      return this.routeCapturedAnswer(item, target, words, choiceCommand);
    }
    if (item.remainingSplits?.length) {
      const card: VoiceCard = { ...item.card, reason: "second-name", parts };
      this.closeChoices(item, pickedAt);
      setSplitPicks(item, card, target, item.remainingSplits, "boundary:");
      delete item.remainingSplits;
      item.card = card;
      delete item.pickTargets;
      recordMatchedName(item.entry, target);
      this.syncMessage(item);
      this.publish(card);
      return true;
    }
    this.take(item, pickedAt);
    recordMatchedName(item.entry, parts[0]!.target);
    item.entry.detail = "picked";
    // A resend keeps its reason and provenance; its source is now on its way to the picked recipient.
    const resend = item.card.reason === "resend-recipient";
    if (resend) this.markResend(item.card, "pending", target);
    this.openCard({ ...item, time: pickedAt, commands: split ? split.commands : item.commands, card: { ...item.card, state: "pending", reason: resend ? "resend" : split ? "split" : "picked",
      ...(!split && item.splitPicks && { mentions: [...new Set([...item.splitPicks.values()].map(s => s.target))].filter(t => t.key !== target.key) }),
      candidates: [], parts } });
    return true;
  }

  private openQuestionCount(card: VoiceCard): number {
    const ids = new Set(card.parts.map(part => part.target?.sessionId ?? part.restoredSession?.id));
    let count = 0;
    for (const id of ids) if (id) count += this.deliverer.openQuestions?.(id) ?? 0;
    return count;
  }

  private checkedTarget(roster: readonly SpokenName[], captured: SpokenName | null, purpose: "deliver" | "single-pick" = "deliver"): SpokenName | undefined {
    if (!captured) return;
    // A sleeping task may wake during the cancel window. A running session stays pinned.
    const target = roster.find(row => row.key === captured.key && (captured.state === "hibernated"
      ? captured.taskId !== null && row.taskId === captured.taskId : row.sessionId === captured.sessionId));
    if (target?.state === "hibernated" && target.taskId) return target;
    if (purpose === "single-pick" && target?.state === "not-running" && captured.state === "not-running") return target;
    return target?.state === "running" && target.sessionId && this.deliverer.available?.(target.sessionId) !== false ? target : undefined;
  }

  private publishDelivery(delivery: CardDelivery): void {
    const { results, card, routingDetail } = delivery;
    const state = OUTCOME_SEVERITY.find(outcome => results.some(part => part.outcome === outcome))!;
    let detail = results[0]?.detail ?? routingDetail;
    if (results.length > 1) {
      const summary = results.map((part, index) => {
        const status = part.outcome === "not-running" ? "unavailable" : part.outcome;
        const reason = part.outcome === "failed" && part.detail ? " " + part.detail : "";
        return `Part ${index + 1} (${spokenNameLabel(card.parts[index]!.target!)}) ${status}.${reason}`;
      });
      detail = [routingDetail, summary.join(" ")].filter(Boolean).join("\n");
    }
    const entry = delivery.entry?.deref();
    if (entry) Object.assign(entry, { outcome: state, detail });
    if (entry?.message) {
      delete entry.message.choosing;
      entry.message.parts = card.parts.map((part, i) => messagePart(part.text, part.target, results[i]?.outcome ?? state));
    }
    this.markResend(card, state);
    delivery.published = { ...card, state, parts: card.parts.map((part, i) => ({ ...part, ...results[i] })), ...(detail && { detail }) };
    this.publish(delivery.published);
  }

  private newDelivery(item: OpenCard): CardDelivery {
    return { card: { ...item.card, parts: [...item.card.parts], deadline: null },
      entry: new WeakRef(item.entry), routingDetail: item.entry.detail, results: [], ready: false };
  }

  private async deliverPart(delivery: CardDelivery, index: number, command: VoiceAddressedCommand | undefined, active: () => boolean): Promise<void> {
    const { id, parts } = delivery.card;
    const part = parts[index]!;
    const target = this.checkedTarget(this.state().roster, part.target);
    const receipt: OutboxReceipt = { delivery, index };
    let registeredId: string | undefined;
    let result: DeliveryResult = "not-running";
    try {
      if (target) {
        const partId = index === 0 ? id : `${id}#${index + 1}`;
        result = await this.deliverer.deliver(target, part.text, partId, command, active, turnId => {
          if (!active()) return;
          registeredId = turnId;
          this.outbox.set(turnId, receipt);
        });
      }
    } catch (error) {
      // The outbox row committed before the error (onQueued registered it): it is queued and will be
      // delivered, so the card follows it rather than reporting a failure. Reporting failed would also
      // make the words resendable while the row still sends them.
      result = registeredId !== undefined ? { outcome: "queued", turnId: registeredId }
        : { outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    if (registeredId !== undefined && this.outbox.get(registeredId) === receipt) this.outbox.delete(registeredId);
    if (!active()) return;
    const roster = this.state().roster;
    let latest = this.checkedTarget(roster, part.target) ?? target ?? part.target;
    let detail = typeof result !== "string" && result.outcome === "failed" ? result.detail : undefined;
    let unavailable = false;
    if (result === "not-running") {
      const stopped = roster.find(row => row.key === part.target?.key && row.state === "not-running");
      latest = stopped ?? latest;
      if ((stopped || target) && latest) {
        detail = `${spokenNameLabel(latest)} isn't running. Nothing was sent. ${latest.kind === "resident" ? "Relaunch the resident." : "Start a follow-up task."}`;
      } else {
        detail = VOICE_SESSION_UNAVAILABLE_DETAIL;
        unavailable = true;
      }
    }
    delivery.card.parts[index] = { ...part, target: latest, ...(command && { command }),
      ...(unavailable && { unavailable: true }),
      ...(typeof result !== "string" && "turnId" in result && { turnId: result.turnId }) };
    // A replay can settle synchronously inside submitSpoken, before deliver returns its row.
    if (!delivery.results[index]) {
      if (typeof result !== "string" && "turnId" in result) {
        delivery.results[index] = { outcome: receipt.queueState ?? result.outcome };
        this.outbox.set(result.turnId, receipt);
      } else {
        delivery.results[index] = { outcome: typeof result === "string" ? result : result.outcome, detail };
      }
    }
  }

  async sendNow(id: string, source?: { companion: boolean; windowId?: string }): Promise<boolean> {
    const item = this.open.get(id);
    if (item?.card.state !== "pending") return false;
    if (source?.companion && !item.answer) return false;
    if (source && item.answer) {
      const owner = source.companion ? undefined : source.windowId;
      if ((!source.companion && !owner) || item.answer.footerWindowId !== owner) return false;
      // Either submit control can overtake a handoff. Keep Cancel and expiry live
      // while the windows confirm which surface still owns this exact action.
      const request = this.questions!.confirmFocus;
      const signal = this.confirmationSignal();
      const confirmed = owner ? await this.openCards.confirmFocus(owner, request, signal)
        : await this.openCards.confirmCompanion(item.answer.reviewId, request, signal);
      if (!confirmed || this.open.get(id) !== item || item.answer.footerWindowId !== owner) return false;
    }
    this.take(item);
    if (this.state().mode === "off") return false;
    if (item.inboxAction) {
      const signal = this.lifetime.signal;
      const result = await item.inboxAction().catch(() => "unavailable" as const);
      if (signal.aborted) return false;
      const ok = result === "invoked";
      item.entry.outcome = ok ? "sent" : "failed";
      this.publish({ ...item.card, state: item.entry.outcome, deadline: null, detail: inboxActionDetails[result] });
      return ok;
    }
    if (item.answer) {
      const ok = this.questions!.pending().some(q => q.id === item.answer!.reviewId)
        && await this.questions!.resolve(item.answer).catch(() => false);
      item.entry.outcome = ok ? "sent" : "failed";
      this.heard.save(item.entry);
      if (!ok || !item.answer.footerWindowId) this.publish({ ...item.card, state: item.entry.outcome, deadline: null,
        detail: ok ? "Answer submitted." : "The question could not be answered." });
      return ok;
    }
    const inFlight = { ...item.card, reason: "delivering", deadline: null };
    this.delivering.set(id, inFlight);
    const active = () => this.delivering.get(id) === inFlight && this.state().mode !== "off";
    const delivery = item.splitStops?.delivery ?? this.newDelivery(item);
    if (item.card.parts.length > 1 || this.checkedTarget(this.state().roster, item.card.parts[0]!.target)) this.publish(inFlight);
    for (const index of item.card.parts.keys()) {
      if (!active()) return true;
      if (item.splitStops && item.commands?.[index] === "stop") continue;
      await this.deliverPart(delivery, index, item.commands?.[index], active);
    }
    if (item.splitStops) await item.splitStops.done;
    if (!active()) return true;
    this.delivering.delete(id);
    delivery.ready = true;
    delivery.card.openQuestions = this.openQuestionCount(delivery.card);
    this.publishDelivery(delivery);
    return true;
  }

  /** Keep live receipts in sync with blocking reviews and restore held rows after discovery. */
  syncQueuedTurns(session: Session, blockingReview: boolean): void {
    const outcome = blockingReview ? "held" : "queued";
    const changed = new Set<CardDelivery>();
    const missing: Session["pendingTurns"] = [];
    for (const turn of session.pendingTurns) {
      if (turn.state !== "queued" || turn.spokenWords === undefined || !turn.id.startsWith(VOICE_TURN_PREFIX)) continue;
      const receipt = this.outbox.get(turn.id);
      if (!receipt) {
        if (outcome === "held") missing.push(turn);
        continue;
      }
      const { delivery, index } = receipt;
      receipt.queueState = outcome;
      const result = delivery.results[index];
      if (result && result.outcome !== outcome) {
        delivery.results[index] = { outcome };
        if (delivery.ready) changed.add(delivery);
      }
    }
    for (const delivery of changed) {
      delivery.card.openQuestions = this.openQuestionCount(delivery.card);
      this.publishDelivery(delivery);
    }
    if (!missing.length) return;
    const { mode, roster } = this.state();
    if (mode === "off") return;
    const target = roster.find(row => row.sessionId === session.id) ?? null;
    const restoredSession = target ? undefined : { id: session.id, name: agentDisplayName(sessionDisplayNameInput(session, [])).name };
    for (const turn of missing) {
      const id = turn.id.slice(VOICE_TURN_PREFIX.length);
      // Split parts append # and their index to the URL-unreserved capture ID. The
      // live delivery owns every part, even before its queue callback registers a receipt.
      if (this.delivering.has(id.split("#", 1)[0]!)) continue;
      const card: VoiceCard = { id, state: "held", deadline: null,
        parts: [{ target, restoredSession, text: turn.spokenWords!, turnId: turn.id }], candidates: [], reason: "outbox",
        openQuestions: this.deliverer.openQuestions?.(session.id) ?? session.pendingReviews };
      const delivery: CardDelivery = { card, results: [{ outcome: "held" }], ready: true, routingDetail: "" };
      this.outbox.set(turn.id, { delivery, index: 0 });
      this.publishDelivery(delivery);
    }
  }

  isHeldTurn(turnId: string): boolean {
    const receipt = this.outbox.get(turnId);
    return receipt?.delivery.results[receipt.index]?.outcome === "held";
  }

  settleSpoken(turnId: string, outcome: SpokenSettlement): void {
    const receipt = this.outbox.get(turnId);
    if (!receipt) return;
    this.outbox.delete(turnId);
    receipt.delivery.results[receipt.index] = typeof outcome === "string" ? { outcome } : outcome;
    if (receipt.delivery.ready) this.publishDelivery(receipt.delivery);
  }

  /** Voice off (and, through `reset`, a daemon stop) ends every card and empties Recently heard. */
  clearActionsAndHistory(reason: VoiceHistoryStart["reason"] = "voice-off"): void {
    this.forms.clear();
    for (const request of this.inboxRequests.values()) request.finish(request.claimed ? "unconfirmed" : "unavailable");
    // Turning Voice off drops every focus request and its phrase, as it drops any capture in flight.
    for (const request of this.focusRequests.values()) clearTimeout(request.timer);
    this.focusRequests.clear();
    for (const item of this.open.values()) {
      clearTimeout(item.timer);
      item.modelStep?.abort();
    }
    for (const capture of this.speechCaptures.values()) clearTimeout(capture.timeout);
    for (const capture of this.dictationCaptures.values()) clearTimeout(capture.timeout);
    this.dictationCaptures.clear();
    this.expiredDictationThroughUs = -1;
    this.speechCaptures.clear();
    this.expiredSpeechKeys.clear();
    this.openCards.clear();
    this.open.clear();
    this.lastAnswer.clear();
    this.questionTimes = new WeakMap();
    this.correctionTargets.length = 0;
    this.resolutions.clear();
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.delivering.clear();
    this.outbox.clear();
    this.pendingVoiceActions.length = 0;
    this.clearHistory(reason);
    this.priorChoices.length = 0;
    this.picksLostThrough = undefined;
    this.onCancelWindowChange?.(false);
    this.syncResolving();
  }

  reset(): void {
    this.stopFormCapture?.();
    // What a resend can reach next starts as it does when the daemon starts.
    this.clearActionsAndHistory("daemon-start");
    this.epochStart = this.clockSampleAt = performance.now();
    this.questionClockOffsetMs = voiceFocusClockSkewMs();
    this.priorEpochs.length = 0;
    this.lostEpochThrough = -Infinity;
    this.recentIds.clear();
  }
}
