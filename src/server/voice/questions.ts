import type { OpenCardsReport, VoiceAnswer, VoiceTimeBounds } from "@shared/voice-answers.ts";
import { optionLetter, VOICE_DASHBOARD_CONFIRM_MS, voiceFocusClockSkewMs, voiceReplyState } from "@shared/voice-answers.ts";
import type { PlanDecision, PlanDecisionAnswer, ReviewItem, ServerEvent } from "@shared/types.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import type { VoiceDecider } from "./decide.ts";
import { badgeLetters, badgeSelection, isBadge, modelCardFill } from "./card-fill.ts";

export type VoiceFocusSessionEvent = Extract<ServerEvent, { type: "voice_focus_session" }>;

/** An inbox item "{name}, mark read" can read: a report, or a voice Reply (`voice-inbox-replies`). */
export interface ReadTarget { kind: "report" | "reply"; id: string }

export interface VoiceQuestions {
  inbox?: {
    forms(): ReviewItem[];
    formsEnabled(): boolean;
    /**
     * What "{name}, mark read" reads: the open report or Reply when it is that agent's, else the
     * agent's only unread report or Reply, else nothing.
     */
    markReadTarget(target: SpokenName, open: ReadTarget | null): ReadTarget | undefined;
    /** Which kind of unread item the agent has, reports first, for "Open the report first." */
    unreadKind(target: SpokenName): ReadTarget["kind"] | undefined;
    /** Mark a report or Reply read that no dashboard draws. */
    markUndrawnRead(target: ReadTarget): Promise<boolean>;
    emit(event: import("@shared/voice-answers.ts").VoiceInboxEvent): void;
  };
  pending(): ReviewItem[];
  forSession(sessionId: string): ReviewItem[];
  resolve(answer: VoiceAnswer): Promise<boolean>;
  publish(reviewId: string, answer: VoiceAnswer | null): void;
  removeCompanion(id: string): void;
  open(windowId: string, review: ReviewItem): void;
  dictate?(windowId: string, target: string, text: string, capture: string, interim: boolean): void;
  requestForm?(windowId: string, reference: string, channel?: import("@shared/voice-form-targets.ts").FormRequestChannel): void;
  probeDictation?(windowId: string, sequence: number): void;
  confirmFocus(windowId: string, sequence: number): void;
  /** Ask one dashboard window to open a session's conversation with the caret in its message box. */
  focusSession?(event: VoiceFocusSessionEvent): void;
  openInbox?(event: Extract<ServerEvent, { type: "voice_open_inbox" }>): void;
}

interface CardReportTiming {
  focusAtUs?: number;
  revision?: number;
  withdraw?: boolean;
  observation?: VoiceTimeBounds;
  observationId?: number;
  calibrating?: boolean;
  confirmed?: number;
}

// The browser and daemon each round their wall-to-monotonic calibration to milliseconds.
const FOCUS_CLOCK_ROUNDING_US = 2_000;
// Leave time to submit during even the shortest (one second) cancel window.
const BACKGROUND_CONFIRM_MS = 400;

interface CardStream {
  floorUs: number;
  clockOffsetUs: number;
  connectedAt: number;
  browser: boolean;
  resume?: { sequence: number; ask(): void };
}

/** Reports belong to a dashboard stream. A reconnect has ten seconds to reclaim its report. */
export class VoiceOpenCards {
  private readonly streams = new Map<string, CardStream>();
  private clockSkewMs = 0;
  private changedAt = 0;
  private observedAt?: VoiceTimeBounds;
  private replyState?: string;
  private latestFocusUs = 0;
  private readonly reports = new Map<string, { report: OpenCardsReport | null; focusAtUs: number; revision: number; clockOffsetUs: number;
    observation?: VoiceTimeBounds; observationId?: number; receivedAt: number; calibrating?: boolean }>();
  private confirmationSequence = 0;
  private readonly confirmations = new Map<number, { windowId: string; finish: (ok: boolean) => void; dictation?: (target?: string) => void }>();
  private readonly openingQuestions = new Set<() => void>();
  /** When each dashboard window last reported focus, for a voice focus while none holds it. */
  private readonly lastFocusUs = new Map<string, number>();
  /** Called when a window's stream closes, so a focus request sent to it stops waiting on it. */
  readonly closed = new Set<(windowId: string) => void>();

  constructor(private readonly changed: () => void = () => {}, private readonly observed?: (report: OpenCardsReport) => void) {}

  connect(windowId: string, browser = false): () => void {
    // The first observation in this stream happens after the dashboard gets its ID.
    // Freeze the causal lower bound here so HTTP arrival order cannot move it.
    const previous = this.reports.get(windowId);
    this.clockSkewMs = voiceFocusClockSkewMs(this.clockSkewMs);
    const token = { floorUs: this.latestFocusUs, clockOffsetUs: previous?.clockOffsetUs ?? this.clockSkewMs * 1000, connectedAt: performance.now(), browser };
    this.streams.set(windowId, token);
    if (previous) this.reportChanged();
    return () => {
      if (this.streams.get(windowId) !== token) return;
      this.streams.delete(windowId);
      for (const request of this.confirmations.values()) if (request.windowId === windowId) request.finish(false);
      for (const listener of this.closed) listener(windowId);
      // Keep the report for reconnection, but its footer cannot show a live countdown.
      if (this.reports.has(windowId)) this.reportChanged();
      setTimeout(() => {
        if (this.streams.has(windowId)) return;
        if (this.reports.delete(windowId)) this.changed();
      }, 10_000).unref();
    };
  }

  report(report: OpenCardsReport, timing: CardReportTiming = {}): boolean {
    const { focusAtUs: observedAtUs, revision = 0, withdraw, observation, observationId, calibrating } = timing;
    const stream = this.streams.get(report.windowId);
    if (!stream) return false;
    // A new stream cannot have observed focus before it existed. Keep later reports
    // on the same translated clock even if a browser's time has coarser precision.
    const offsetUs = observedAtUs !== undefined && !this.reports.has(report.windowId) && observedAtUs + stream.clockOffsetUs < stream.floorUs
      ? stream.floorUs + 1 - observedAtUs : stream.clockOffsetUs;
    const receivedUs = Math.floor((performance.timeOrigin + performance.now()) * 1000);
    const focusAtUs = observedAtUs === undefined ? Math.max(receivedUs, this.latestFocusUs + 1) : observedAtUs + offsetUs;
    if (focusAtUs > receivedUs + FOCUS_CLOCK_ROUNDING_US) return false;
    stream.clockOffsetUs = offsetUs;
    // A focus transition is dated by the observing dashboard, before HTTP delivery.
    const last = this.reports.get(report.windowId);
    if (last && (focusAtUs < last.focusAtUs || (focusAtUs === last.focusAtUs && revision < last.revision))) return true;
    if (stream.resume) {
      // The dashboard answers only its newest request, so a later request to this window
      // proves the report was read after the resume request too.
      if (calibrating || timing.confirmed === undefined || timing.confirmed < stream.resume.sequence) {
        if (!calibrating) stream.resume.ask();
        return true;
      }
      delete stream.resume;
    }
    // A standalone surface keeps its stream but ceases to be a dashboard. Retain
    // the order of its withdrawal so an in-flight report cannot resurrect its footer.
    const sameObservation = observationId !== undefined && last?.observationId === observationId;
    const receivedAt = sameObservation ? last.receivedAt : performance.now();
    this.reports.set(report.windowId, { report: withdraw ? null : report, focusAtUs, revision, clockOffsetUs: stream.clockOffsetUs,
      observation, observationId, receivedAt, calibrating });
    if (!withdraw) this.observed?.(report);
    if (!withdraw && report.focused) {
      this.latestFocusUs = Math.max(this.latestFocusUs, focusAtUs);
      this.lastFocusUs.set(report.windowId, focusAtUs);
    }
    // The question was already drawn by the first receipt of this observation.
    const clamp = (stamp: number) => Math.max(stream.connectedAt, Math.min(stamp, receivedAt));
    const observedAt = this.current === report && observation
      ? { earliest: clamp(observation.earliest), latest: clamp(observation.latest) }
      : this.current === report && observationId !== undefined
        ? { earliest: calibrating ? stream.connectedAt : receivedAt, latest: receivedAt } : undefined;
    this.reportChanged(observedAt, observationId !== last?.observationId || observation?.latest !== last?.observation?.latest ||
      observation?.earliest !== last?.observation?.earliest || !!calibrating !== !!last?.calibrating);
    if (!calibrating && timing.confirmed && timing.confirmed <= this.confirmationSequence) {
      for (const [sequence, request] of this.confirmations) {
        if (!request.dictation && request.windowId === report.windowId && sequence <= timing.confirmed) request.finish(true);
      }
    }
    return true;
  }

  private reportChanged(observedAt?: VoiceTimeBounds, observedAgain = false): void {
    const current = this.current;
    const state = voiceReplyState(current);
    if (state !== this.replyState || (observedAt !== undefined && observedAgain)) {
      this.replyState = state;
      this.observedAt = observedAt;
      this.changedAt = Date.now();
    }
    this.changed();
    for (const check of this.openingQuestions) check();
  }

  /** Only a report read from the DOM after this request can confirm the surface. */
  private confirmReport(windowId: string, request: VoiceQuestions["confirmFocus"], signal: AbortSignal, dictation?: (target?: string) => void): Promise<boolean> {
    if (signal.aborted || !this.streams.has(windowId)) return Promise.resolve(false);
    const sequence = ++this.confirmationSequence;
    return new Promise(resolve => {
      const stop = () => finish(false);
      const finish = (ok: boolean) => {
        this.confirmations.delete(sequence);
        signal.removeEventListener("abort", stop);
        resolve(ok);
      };
      this.confirmations.set(sequence, { windowId, finish, dictation });
      signal.addEventListener("abort", stop, { once: true });
      request(windowId, sequence);
    });
  }

  acknowledgeDictation(windowId: string, sequence: number, target?: string): boolean {
    const pending = this.confirmations.get(sequence);
    if (!pending?.dictation || pending.windowId !== windowId) return false;
    pending.dictation(target);
    pending.finish(true);
    return true;
  }

  /** One live editor can accept dictation. Routing to a session requires an
   * explicit no-editor reply from every probed browser. */
  async dictationField(request: VoiceQuestions["confirmFocus"], signal: AbortSignal) {
    const streams = new Map([...this.streams].filter(([, stream]) => stream.browser));
    if (!streams.size) {
      const report = this.current;
      return report?.dictationTarget ? { windowId: report.windowId, target: report.dictationTarget } : undefined;
    }
    const fields: Array<{ windowId: string; target: string }> = [];
    const background = new AbortController();
    const probe = AbortSignal.any([signal, AbortSignal.timeout(VOICE_DASHBOARD_CONFIRM_MS), background.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const replied = await Promise.all([...streams.keys()].map(windowId =>
        this.confirmReport(windowId, request, probe, target => {
          if (!target) return;
          fields.push({ windowId, target });
          // Give other windows a chance to report conflicting focus without
          // holding a live preview for the full dashboard confirmation deadline.
          if (streams.size > 1) timer ??= setTimeout(() => background.abort(), BACKGROUND_CONFIRM_MS);
        })));
      if (signal.aborted || fields.length > 1 ||
          [...this.streams].some(([id, stream]) => stream.browser && streams.get(id) !== stream)) return false;
      const field = fields[0];
      if (field) return this.streams.get(field.windowId) === streams.get(field.windowId) ? field : false;
      return replied.includes(false) ? false : undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async confirmFocus(windowId: string, request: VoiceQuestions["confirmFocus"], signal: AbortSignal): Promise<boolean> {
    return await this.confirmReport(windowId, request, signal) && this.current?.windowId === windowId;
  }

  /** Keep the picker until the live dashboard has actually focused the requested card. */
  async openQuestion(reviewId: string, request: VoiceQuestions["confirmFocus"], open: (windowId: string) => boolean,
    signal: AbortSignal): Promise<boolean> {
    const id = this.dashboard;
    const wasFocused = !!id && this.current?.windowId === id;
    if (!id || !await this.confirmReport(id, request, signal) || this.dashboard !== id || signal.aborted) return false;
    const stream = this.streams.get(id);
    if (wasFocused && this.current?.windowId !== id) return false;
    return new Promise(resolve => {
      const finish = (opened: boolean) => {
        this.openingQuestions.delete(check);
        signal.removeEventListener("abort", abort);
        resolve(opened);
      };
      const abort = () => finish(false);
      const check = () => {
        const report = this.reports.get(id)?.report;
        if (!report || this.streams.get(id) !== stream) finish(false);
        else if (this.dashboard !== id || (wasFocused && this.current?.windowId !== id)) finish(false);
        else if (report.cards.some(card => card.id === reviewId && card.focused)) {
          // The sole background dashboard can open the card for a standalone pick.
          // A different foreground dashboard must never acknowledge that handoff.
          finish(true);
        }
      };
      this.openingQuestions.add(check);
      signal.addEventListener("abort", abort, { once: true });
      if (open(id)) check();
      else finish(false);
    });
  }

  async confirmReplyWindow(windows: string[], request: VoiceQuestions["confirmFocus"], signal: AbortSignal): Promise<string | undefined> {
    const confirmed = new Set<string>();
    const background = new AbortController();
    const probe = AbortSignal.any([signal, background.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.all(windows.map(async id => {
        const stream = this.streams.get(id);
        if (await this.confirmReport(id, request, probe)) {
          confirmed.add(id);
          if (this.current?.windowId === id) {
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (confirmed.has(this.current?.windowId ?? "")) background.abort();
            }, BACKGROUND_CONFIRM_MS);
          }
        } else if (stream && background.signal.aborted && !signal.aborted) {
          this.suspend(id, stream, request);
        }
      }));
      const focused = this.current?.windowId;
      return !signal.aborted && focused && confirmed.has(focused) ? focused : undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A cached background or standalone window can have a newer focus report in flight. */
  reportingWindows(): string[] {
    return [...this.streams].filter(([id, stream]) => !stream.resume && (stream.browser || this.reports.has(id))).map(([id]) => id);
  }

  /** A suspended window missed one confirmation deadline, perhaps only under load, and is
   * still a live dashboard, possibly the one showing the focused question. A reply asks it
   * alongside every reporting window. Only its fresh confirmation resumes it and restores
   * its report, so a stale one still cannot claim the reply. */
  replyWindows(): string[] {
    return [...this.streams].filter(([id, stream]) => stream.browser || this.reports.has(id)).map(([id]) => id);
  }

  /** A late report from a suspended window must not reclaim a footer or a reply target. */
  private suspend(id: string, stream: CardStream, request: VoiceQuestions["confirmFocus"]): void {
    if (this.streams.get(id) !== stream || stream.resume) return;
    const sequence = ++this.confirmationSequence;
    stream.resume = { sequence, ask: () => request(id, sequence) };
    const last = this.reports.get(id);
    if (last) last.report = null;
    this.reportChanged();
    stream.resume.ask();
  }

  async confirmCompanion(reviewId: string, request: VoiceQuestions["confirmFocus"], signal: AbortSignal): Promise<boolean> {
    const confirmed = new Set<string>();
    const timeout = AbortSignal.timeout(BACKGROUND_CONFIRM_MS);
    const probe = AbortSignal.any([timeout, signal]);
    await Promise.all(this.reportingWindows().map(async windowId => {
      const stream = this.streams.get(windowId)!;
      if (await this.confirmReport(windowId, request, probe)) {
        confirmed.add(windowId);
      } else if (timeout.aborted && !signal.aborted && this.footerOwner(reviewId) !== windowId) {
        this.suspend(windowId, stream, request);
      }
    }));
    // A dashboard may have connected or disappeared during confirmation. Every
    // window still capable of taking the footer must have replied for this click.
    return !signal.aborted && !this.footerOwner(reviewId) && this.reportingWindows().every(id => confirmed.has(id));
  }

  get calibrating(): boolean {
    const report = this.current;
    return !!report && !!this.reports.get(report.windowId)?.calibrating;
  }

  get current(): OpenCardsReport | undefined {
    let current: OpenCardsReport | undefined;
    for (const { report, focusAtUs } of this.reports.values()) {
      if (!report?.focused || focusAtUs !== this.latestFocusUs || !this.streams.has(report.windowId)) continue;
      if (current) return undefined; // Indistinguishable focus transitions cannot target a reply.
      current = report;
    }
    return current;
  }

  get dashboard(): string | undefined {
    const focused = this.current;
    if (focused) return focused.windowId;
    // A click in the standalone companion can blur the dashboard before the pick arrives.
    // A sole live dashboard can still open a review. Only foreground cards receive replies.
    const live = [...this.reports.values()].flatMap(({ report }) => report && this.streams.has(report.windowId) ? [report.windowId] : []);
    return live.length === 1 ? live[0] : undefined;
  }

  /**
   * The dashboard a voice focus moves: `owner`, the window whose field heard the command, while its
   * stream is live; else the dashboard that holds focus; else the one focused most recently whose
   * stream is still live. A standalone surface (the floating pill, the tray popover) is never one.
   */
  focusWindow(owner?: string): string | undefined {
    if (owner && this.streams.has(owner)) return owner;
    const current = this.current;
    if (current) return current.windowId;
    let latest: { windowId: string; at: number } | undefined;
    for (const [windowId, at] of this.lastFocusUs) {
      if (!this.streams.has(windowId) || !this.reports.get(windowId)?.report) continue;
      if (!latest || at > latest.at) latest = { windowId, at };
    }
    return latest?.windowId;
  }

  /** Whether a window's stream is connected now. */
  live(windowId: string): boolean {
    return this.streams.has(windowId);
  }

  footerOwner(reviewId: string): string | undefined {
    const current = this.current;
    return current?.cards.some(card => card.id === reviewId) ? current.windowId : undefined;
  }

  captureTiming(capturedAt: number, monotonicCapture = performance.now() + (capturedAt - Date.now())): "before" | "uncertain" | "eligible" {
    if (!this.observedAt) return capturedAt < this.changedAt ? "before" : "eligible";
    if (monotonicCapture < this.observedAt.earliest) return "before";
    return monotonicCapture < this.observedAt.latest ? "uncertain" : "eligible";
  }

  target(questions: ReviewItem[], addressed = false): ReviewItem | undefined {
    const cards = this.current?.cards ?? [];
    // An unnamed reply follows focus across all drawn questions, including manual
    // forms. An explicitly addressed agent retains its own open-card targeting rule.
    const candidates = addressed ? cards.filter(card => questions.some(q => q.id === card.id)) : cards;
    const focused = candidates.length === 1 ? candidates : candidates.filter(card => card.focused);
    return focused.length === 1 ? questions.find(q => q.id === focused[0]!.id) : undefined;
  }

  clear(): void {
    for (const request of this.confirmations.values()) request.finish(false);
    this.replyState = undefined;
    this.latestFocusUs = 0;
    this.clockSkewMs = voiceFocusClockSkewMs(this.clockSkewMs);
    for (const stream of this.streams.values()) {
      stream.floorUs = 0;
      // The browser preserves its time origin for this stream across a voice restart.
      delete stream.resume;
    }
    this.reports.clear();
    this.lastFocusUs.clear();
  }
}

const smallNumbers = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const smallOrdinals = "zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const positions = new Map<string, number>();
for (const [i, word] of smallNumbers.entries()) {
  positions.set(word, i);
  positions.set(smallOrdinals[i]!, i);
}
for (const [i, word] of tens.entries()) {
  const value = (i + 2) * 10;
  positions.set(word, value);
  positions.set(word.slice(0, -1) + "ieth", value);
  for (let unit = 1; unit <= 9; unit++) {
    positions.set(word + " " + smallNumbers[unit], value + unit);
    positions.set(word + " " + smallOrdinals[unit], value + unit);
  }
}

const numberScales = [["trillion", 1e12], ["billion", 1e9], ["million", 1e6], ["thousand", 1000], ["hundred", 100]] as const;

function spokenNumber(value: string, start = 0): number | undefined {
  const small = positions.get(value);
  if (small !== undefined) return small;
  // Larger selectors are still commands when their positions exceed the form's options.
  const words = value.split(" ");
  for (let i = start; i < numberScales.length; i++) {
    const [scale, magnitude] = numberScales[i]!;
    const at = words.findIndex(w => w === scale || w === scale + "th");
    if (at < 0) continue;
    const prefix = words.slice(0, at).join(" ");
    const suffix = words.slice(at + 1).join(" ").replace(/^and /u, "");
    if (words[at] !== scale && suffix) return undefined;
    const leading = !prefix || prefix === "a" ? 1 : spokenNumber(prefix, i + 1);
    const trailing = suffix ? spokenNumber(suffix, i + 1) : 0;
    return leading && trailing !== undefined ? leading * magnitude + trailing : undefined;
  }
  return undefined;
}

export function spokenIndex(words: string, explicitLetters = false, allowLetters = true): number | undefined {
  const selector = words.trim().replace(/[.!?]+$/u, "").replace(/^(?:the |option )/iu, "");
  const value = selector.toLowerCase().replace(/-/gu, " ");
  if (/^\d+(?:st|nd|rd|th)?$/u.test(value)) return parseInt(value, 10) - 1;
  const number = spokenNumber(value) ?? (value.endsWith(" one") ? positions.get(value.slice(0, -4)) : undefined);
  if (number !== undefined) return number - 1;
  if (!allowLetters) return undefined;
  // Two letters cover every badge on a supported form. Longer labels can
  // still be identified as capitals or spelled letters, unlike “option pricing”.
  const letters = explicitLetters && /^(?:[a-z]\s+)+[a-z]$/u.test(value) ? value.replace(/\s+/gu, "") : value;
  const badge = explicitLetters && (/^[A-Z]+$/u.test(selector) || letters !== value || /^[a-z]{1,2}$/u.test(value));
  if (!badge && !/^a?[a-z]$/u.test(value)) return undefined;
  let position = 0;
  for (const letter of letters) position = position * 26 + letter.charCodeAt(0) - 96;
  return position - 1;
}

/** Empty text opens the picker. "Answer the email" is ordinary dictation. */
export function explicitAnswerText(body: string): string | undefined {
  const match = /^my\s+answer\s+is(?:\s*[:,]\s*|\s+|[.!?]?$)([\s\S]*)$/iu.exec(body)
    ?? /^answer(?:\s*[:,]\s*|[.!?]?$)([\s\S]*)$/iu.exec(body);
  return match?.[1]?.trim();
}

const choiceVerb = /^(?:i\s+)?(?:pick|choose|select)\s+(?:option\s+)?(.+?)\s*[.!?]*$/iu;

/**
 * These commands request options and cannot supply a written answer. "Pick",
 * "choose" and "select" count only before badges, a number or an ordinal, so "pick a name for
 * the branch" stays a message.
 */
export function requestedChoice(words: string): number | "recommended" | string[] | undefined {
  if (/^go with your recommendation[.!?]*$/iu.test(words)) return "recommended";
  const option = /^option\s+(.+?)\s*[.!?]*$/iu.exec(words)?.[1];
  if (option) return spokenIndex(option, true);
  const verb = choiceVerb.exec(words)?.[1];
  return verb ? verbSelection(verb) : undefined;
}

/**
 * After pick, choose or select, badges can be listed separately. A badge is one letter or
 * two capitals, so "select it" and "pick up" stay messages. Numbers and ordinals still count.
 */
function verbSelection(selector: string): number | string[] | undefined {
  const bare = selector.replace(/^(?:the |option )/iu, "").trim();
  const badges = badgeLetters(bare);
  if (badges && badges.length > 1) return badges;
  return isBadge(bare) ? spokenIndex(bare, true) : spokenIndex(selector, true, false);
}

/** A single-option verb ("pick B") reads as a message when its agent has no question to answer. */
export function singleOptionVerbChoice(words: string): boolean {
  const selector = choiceVerb.exec(words)?.[1];
  return !!selector && typeof verbSelection(selector) === "number";
}

function selectionText(decision: PlanDecision, selection: PlanDecisionAnswer, badges = false): string {
  return decision.options.flatMap((option, i) => selection.selected.includes(option.id)
    ? [badges ? optionLetter(i) + " · " + option.label : option.label] : []).join(", ");
}

function normalizedLabel(text: string): string {
  return text.trim().toLowerCase().replace(/[.!?]+$/u, "").trimEnd();
}

export async function matchAnswer(review: ReviewItem, words: string, allowText: boolean,
  decider: VoiceDecider | null, target: SpokenName | null, signal: AbortSignal) {
  const decisions = review.decisions ?? [];
  if (decisions.length > 1) return null;
  const decision = decisions[0];
  if (!decision) return allowText ? { selections: null, text: words, label: "written reply" } : null;
  const options = decision.options;
  const normalized = normalizedLabel(words);
  const spoken = words.trim().replace(/[.!?]+$/u, "");
  const choice = requestedChoice(words);
  const badges = decision.multiSelect && (Array.isArray(choice) ? choice : badgeLetters(spoken));
  if (badges && badges.length > 1) {
    const selection = badgeSelection(decision, badges);
    return selection && { selections: [selection], text: selectionText(decision, selection), label: selectionText(decision, selection, true) };
  }
  let option;
  if (choice === "recommended") {
    const recommended = options.filter(o => o.recommended);
    if (recommended.length !== 1) return null;
    option = recommended[0];
  } else if (typeof choice === "number") {
    option = options[choice];
    if (!option) return null;
  } else {
    const index = spokenIndex(words);
    const exact = options.filter(o => normalizedLabel(o.label) === normalized);
    option = exact.length === 1 ? exact[0] : index === undefined ? undefined : options[index];
    if (!option && index !== undefined) return null;
    if (decider && !option && options.length && decision.multiSelect) {
      // A checkbox question can take several options, so the model reads each one.
      const filled = await modelCardFill([decision], words, decider, target, signal);
      if (filled === "failed") return "matcher-failed" as const;
      const selection = filled[0];
      if (selection) return { selections: [selection], text: selectionText(decision, selection), label: selectionText(decision, selection, true) };
    } else if (decider && !option && options.length) {
      const result = await decider.ask([{ kind: "option", text: words, prompt: decision.question,
        options: options.map(o => ({ ...o, detail: o.detail ?? "" })) }], { agents: target ? [target.agent] : [], signal }).catch(() => null);
      if (!result || result.failed) return "matcher-failed" as const;
      option = options.find(o => o.id === result.answers[0]?.choice);
    }
  }
  if (!option && !(allowText && decision.allowOther)) return null;
  const selections = [{ decisionId: decision.id, selected: option ? [option.id] : [], other: option ? null : words }];
  return { selections, text: option?.label ?? words, label: option ? optionLetter(options.indexOf(option)) + " · " + option.label : "written reply" };
}
