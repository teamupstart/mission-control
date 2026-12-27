import { createHash, randomUUID } from "node:crypto";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { conversationLine } from "./conversation-answer.ts";
import { VOICE_ALWAYS_ON_SPEECH_WAIT_MS, VOICE_DICTATION_HANDOFF_GRACE_MS, VOICE_MAX_HOLD_MS, VOICE_SPEECH_STOP_UNCONFIRMED, type VoiceCapability } from "@shared/voice.ts";
import type { DictationFreshness } from "./dictation-freshness.ts";
import {
  VOICE_SPEECH_CONFIRM_LIMIT_MS, VOICE_SPEECH_END_MARGIN_MS, VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS, VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS,
  VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SPEECH_STALL_GRACE_MS, VOICE_SPEECH_STALL_THRESHOLD_MS, VOICE_SPEECH_START_LIMIT_MS,
  VOICE_SPEECH_SYSTEM_LIMIT_MS, synthesisTimeoutMs,
  type SpeakDirective, type SpeakerOverlayState, type VoiceSpeechJob, type VoiceSpeechState,
  captionTiming, captionWordOffsets, SPEAKER_HOLD_MS, SPEAKER_FADE_MS, type SpeechPartId, type VoiceSpeechVoice,
} from "@shared/voice-speech.ts";
import { verifySupervisorReport, type SupervisorReportState } from "./supervisor-auth.ts";
import { pcmCaptionStarts } from "./speech-caption-timing.ts";
import { announcementName, SpeechHolds, SUPERVISOR_DIRECTORY, type Hold } from "./speech-holds.ts";
import type { AnnouncementClaims } from "./announcement-claims.ts";
import { boundedSpokenAnswer, boundedSpokenLine, spokenSpeechParts, spokenWords, withCallSign } from "@shared/voice-announcements.ts";
import type { LongAnswerLevel } from "@shared/voice-direct-answers.ts";
import type { HeldLineKind } from "@shared/voice-call-holds.ts";
import type { HeldLineProof } from "./call-holds.ts";

export interface VoiceSynthesizer {
  synthesize(text: string, voice: VoiceSpeechVoice, options?: { signal?: AbortSignal; speed?: number; part?: { index: number; count: number } }):
    Promise<{ wav: Uint8Array<ArrayBuffer>; durationMs: number }>;
  warm(): void;
  stop(): void;
}
const unavailable: VoiceSynthesizer = {
  async synthesize() { throw new Error("No speech model is ready."); }, warm() {}, stop() {},
};

/**
 * Why the manager ended a line, for the `cause=` field of the playback log. A closed set so a typo or a
 * new cause cannot reach the log unlisted: `docs/voice.md` names each of them, and a test keeps the two equal.
 */
export const SPEECH_STOP_CAUSES = [
  "call", "call-auto-mute", "call-hold", "card-closed", "claim-refused", "conversation-ended", "handoff-not-ready",
  "invalid-before-handoff", "invalid-before-start", "listener-changed", "muted", "next-part-failed", "no-longer-valid",
  "no-target", "over-budget", "playback-off", "push-to-talk", "talk-key", "text-changed", "voice-off", "withdrawn",
  "yielded-to-next-line",
] as const;
export type SpeechStopCause = (typeof SPEECH_STOP_CAUSES)[number];

interface SpeechDeps {
  conversation?(): string | undefined;
  directory: string;
  /** Monotonic milliseconds for deadlines, retention and caption pacing. */
  now(): number;
  wallNow?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
  /** Peak daemon event-loop stall (ms) observed since the current deadline was armed. */
  eventLoopStallMs?(): number;
  /**
   * Where a job can play now. An announcement names its own voice; null when it cannot be heard.
   * `parts` says the listener plays a job as ordered parts (`audioParts` in its hello).
   */
  target(purpose: VoiceSpeechJob["purpose"], voice?: VoiceSpeechVoice): { instance: string; voice: VoiceSpeechVoice; parts?: boolean } | null;
  changed(): void;
  synthesizer?: VoiceSynthesizer;
  speechSpeed?(): number;
  /** The at-most-once owner for announcements. Without it no announcement is admitted. */
  claims?: Pick<AnnouncementClaims, "admit" | "handOff">;
  /**
   * True while announcements must wait rather than start, such as while the talk key is held.
   * A waiting announcement keeps its place and starts at `resume()`, if it is still valid.
   */
  holdAnnouncements?(): boolean;
  /** Whether the shell reports a call now. Only the playback log reads it. */
  callDetected?(): boolean;
  /**
   * Dictation the listener has not posted yet: whether any is open (an open hold, or a released one
   * still decoding or posting), how many captures hold it, and the released holds the daemon still
   * accepts. Every spoken line waits while `open` holds and starts at `resume()`, so playback can
   * never cut off a message being dictated.
   */
  dictation?(): { open: boolean; openCount: number; draining: number; countdown?: boolean;
    /** Always-on phrases begun and not yet received. They hold one line back for a bounded total time. */
    speechCount?: number;
    /** Brief post-dictation grace holding queued announcements (not operator/routing speech). */
    postDictationGrace?: boolean;
    /** Whether active operator dictation (talk-key hold or draining dictation) is pausing TTL credit. */
    activeDictation?: boolean;
    /** Maximum active-dictation credit for freshness TTL (`dictationWaitMs()`). */
    maxCreditMs?: number };
  /**
   * The call sign to say before a speaker's line, or null for none: null unless the operator
   * turned on "Always say the agent's call sign" and the speaker has a name on the roster.
   */
  callSign?(speaker: string): string | null;
  /**
   * A detected call holds every spoken line: take this newly claimed announcement into the held
   * list instead of admitting it. True when it was taken; `open` then returns null and the line is
   * never heard from this queue. See `holdAnnouncementsForCall` for lines already admitted.
   */
  divert?(announcement: AnnouncementJob): boolean;
}

/**
 * A spoken line from a session or resident, from any producer. The producer owns its policy; the
 * manager asks before synthesis, again before handoff, and whenever policy changes. The manager
 * owns the rest: it claims `eventKey` through `SpeechDeps.claims` at admission and records the
 * handoff there before any listener can receive audio, so no producer implements either rule.
 * Never logged or persisted.
 */
export interface AnnouncementJob {
  eventKey: string;
  /**
   * `interactive` (a direct answer) is served with routing questions and samples, ahead of
   * waiting `background` lines (inbox notices, work acknowledgments), which may be dropped
   * oldest first under pressure. Either way the active line finishes first.
   */
  priority: "interactive" | "background";
  /** The speaker's exact built-in voice. Never replaced by the global or a system voice. */
  voice: VoiceSpeechVoice;
  /**
   * Who speaks: the speaker's source key (`session:<id>` or `resident:<profile id>`). The manager
   * reads the speaker's call sign from it, so no producer adds or forgets the name itself.
   */
  speaker: string;
  conversation?: string;
  /** Question exchanges never project review or proposal text into global captions. */
  privateExchange?: boolean;
  playbackStarted?(id: string, atUs?: number): void;
  /** The speaker's display name, for the held list when the roster knows no call sign for it. */
  speakerName?: string;
  /**
   * What the line is, as the held list's chip shows it when a call holds it. Required: every line
   * can be held, and a question waiting on the operator must not read as a plain reply.
   */
  kind: HeldLineKind;
  /** This job plays a line the held list keeps. A call that starts retires it unread, never holds it again. */
  heldLineId?: string;
  /** Optional shared dictation-wait freshness tracker credited while active dictation defers playback. */
  freshness?: DictationFreshness;
  /** Apply live opt-outs to the producer's queued decision before evaluating it. */
  refreshPolicy?(): void;
  /** Whether it may still be heard. A superseded start may finish once its audio reached the listener. */
  valid(alreadyDelivered?: boolean): boolean;
  /**
   * The line as current policy renders it (privacy, the latest title). The manager speaks it only
   * within the shared budget (`boundedSpokenLine`: two sentences, 25 words) and drops a line over
   * it without cropping, so a producer that wants a fallback renders the fallback itself. The
   * speaker's call sign is the manager's to add, after that budget: never render it here.
   */
  render(): string;
  /**
   * The longer budget `render`'s line is held to, read beside it: Detailed or Extended while
   * `voice-answer-length` is on and the line is the agent's spoken answer, null otherwise. A line
   * under a longer budget is spoken in parts, one sentence each, under this one job's claim, hold
   * and capture pause, to a listener that plays parts; any other listener gets the shared budget,
   * so the producer renders a brief line for it. Must answer the same way as `render` for one line.
   */
  budget?(): LongAnswerLevel | null;
  /**
   * Words the manager appends after the rendered line passed the budget, like the call sign is
   * added before it: where the rest of the reply is ("More is in your inbox."). Never counted
   * against the speaker's own words, and null for none. Must answer the same way for one line.
   */
  tail?(): string | null;
  /** Check ownership before handoff and before serving the first audio fetch. Pending withholds audio. */
  checkHandoff?(): boolean | "pending";
  /** Told once the handoff is recorded, so the producer can freeze what was said. */
  handedOff?(): void;
  /** Optional server-only proof attached when a call diverts or holds this rendered line. */
  heldProof?(rendered: { text: string; level: LongAnswerLevel | null }): HeldLineProof | null;
  /** Called immediately after the call-hold queue takes this line, with its held id and whether proof persisted. */
  onHeld?(heldLineId: string, hasProof: boolean): void;
  /**
   * Told exactly once per admitted announcement how it ended, when the manager lets go of it:
   * - `finished`: the listener reported the line ended and no stop was requested. Nothing else
   *   is `finished`, so a line cut short, never handed off or never confirmed is not.
   * - `stopped`: stopped before or during playback (Stop, a talk-key press, a policy check
   *   before handoff, a refused handoff, an over-budget line, or a handed-off line retired by
   *   `revalidate` or discarded by `dispose`).
   * - `failed`: synthesis, the preparation deadline, the listener or its hold ledger failed.
   * - `timed-out`: the listener never started or never ended the line in time.
   * - `dropped`: retired by the manager before any listener could play any of it: evicted from
   *   the queue under pressure, withdrawn while certainly unplayed (`withdrawUnplayed`), or
   *   retired by `revalidate` or discarded by `dispose` before it was handed to a listener. A line
   *   already handed off that either of those two ends settles as `stopped`, because some of it
   *   may have been heard; `dropped` never describes audio that may have played.
   * `open` returning null means the job was never admitted and this is never called; the
   * producer treats that refusal as `dropped` itself. Must not throw; an error is ignored.
   */
  settled?(outcome: AnnouncementOutcome, atUs?: number): void;
}

/** How an admitted announcement ended. See `AnnouncementJob.settled`. */
export type AnnouncementOutcome = "finished" | "stopped" | "failed" | "timed-out" | "dropped";

/** Playback and call holds must validate the same words, before any call sign or inbox cue.
 * Render first because the producer selects the budget while choosing its spoken version. */
export function renderAnnouncement(announcement: AnnouncementJob, parts: boolean) {
  const rendered = announcement.render();
  const level = parts ? announcement.budget?.() ?? null : null;
  const text = level ? boundedSpokenAnswer(rendered, level) : boundedSpokenLine(rendered);
  return text === null ? null : { text, level };
}

/**
 * The line an announcement speaks: the producer's rendered line within its budget (the shared one,
 * or its longer `budget` when the listener plays parts), then the call sign before it and its tail
 * after it. Null when the rendered line is over budget. The budget is checked before the name and
 * the tail are added, so neither counts against the speaker's own words.
 */
function spokenLine(announcement: AnnouncementJob, callSign: string | null, parts = false): string | null {
  if (announcement.conversation) return conversationLine(announcement.render());
  const line = renderAnnouncement(announcement, parts);
  if (line === null) return null;
  const tail = announcement.tail?.()?.trim();
  return withCallSign(line.text, callSign) + (tail ? " " + tail : "");
}

type PlaybackEnd = (pending: boolean) => { endedUs: number; recoveredStartUs?: number } | undefined;

interface HandoffClock {
  wall: number;
  monotonic: number;
  recovered: boolean;
}

interface Playback {
  job: VoiceSpeechJob;
  handoff?: HandoffClock;
  /** Monotonic time of the listener's started event for the current audio part. */
  speakingSince?: number;
  pcmStartsMs?: number[];
  wordStartsMs?: number[];
  timingReceipt?: TimingReceipt;
  playBy?: number;
  /** One-shot grace already granted after a daemon event-loop stall in the current playback phase. */
  playStallExtended?: boolean;
  /** A confirmed ordinary turn delayed the first microphone pause acknowledgment. */
  waitingForPause?: boolean;
  /** A failed hold release moves the job to stopping, hiding its prior start state. */
  retryEnd?: { pendingStart: boolean };
  hold?: Hold;
  wav?: Uint8Array<ArrayBuffer>;
  timer?: unknown;
  synthesis?: AbortController;
  /** The neural speed picked at first synthesis, used for every part of this job. */
  speed?: number;
  unanswered?: boolean;
  confirmBy?: number;
  /** One-shot grace already granted after a daemon event-loop stall while awaiting stop confirmation. */
  confirmStallExtended?: boolean;
  onStop?: "failed" | "stopped" | "timed-out" | "finished";
  announcement?: AnnouncementJob;
  /** The manager chose to retire this announcement unheard: its outcome is `dropped`. */
  dropped?: boolean;
  /** The producer was told how this announcement ended. */
  settled?: boolean;
  /** Preparation began: the job is the active line and keeps its place ahead of later work. */
  started?: boolean;
  /** The holder fetched this job's audio or reported it started: it may have been heard. */
  delivered?: boolean;
  /**
   * The call sign the prepared audio says, decided when its line was last synthesized. Later
   * checks compare against it, so turning the setting on or off never stops a line already
   * prepared or playing; it applies from the next line.
   */
  callSign?: string | null;
  /** When this line first waited for open dictation, for the handoff log line. */
  dictationWaitFrom?: number;
  /**
   * When Always-on speech first held this line back, moved on by each Cancel countdown since. Never
   * restarted: the bound is per line.
   */
  speechWaitFrom?: number;
  /** When a Cancel countdown last stopped this line's speech clock. */
  countdownFrom?: number;
  /** A call already offered this announcement to the held list (`holdAnnouncementsForCall`). */
  callHeld?: boolean;
  /** Why the manager ended it, for the playback log line. The first cause wins. */
  cause?: SpeechStopCause;
  /** Monotonic time the listener first reported the current part started, for the playback log line. */
  startedAt?: number;
  /** The interval a recovered start and the end receipt record between them (ms), or null when they do not order. */
  recoveredMs?: number | null;
  /** The listener plays parts: a line under a longer budget is split into them. */
  partsAllowed?: boolean;
  /** A multi-part job's parts, one sentence each, in order. Absent on a single-part job. */
  parts?: string[];
  /** The part handed to the listener now, 1-based. */
  part?: number;
  /** The part after the current one: synthesizing, ready, or failed or late. */
  next?: { controller: AbortController; timer: unknown } | { audio: { wav: Uint8Array<ArrayBuffer>; durationMs: number } } | { failed: true };
  /** The current part ended and the next is still synthesizing. */
  awaitingNext?: boolean;
  /** Another line is waiting for the speaker: end this answer once the current part ends. */
  endAfterPart?: boolean;
}

const MAX_PENDING_JOBS = 2;
/** Background lines waiting behind the active one. The oldest is dropped first under pressure. */
const MAX_PENDING_ANNOUNCEMENTS = 3;
/** Synthesis attempts for one announcement: a transient failure retries once, before handoff only. */
const ANNOUNCEMENT_ATTEMPTS = 2;

function synthesisFailureReason(error: unknown): "timeout" | "error" {
  return typeof error === "object" && error !== null && "name" in error
    && (error as { name?: unknown }).name === "TimeoutError" ? "timeout" : "error";
}
// The listener can buffer 330 seconds in a hold and retry its POST for another 55 seconds.
const PLAYBACK_HISTORY_MS = 390_000;

function playbackInterval(start: HandoffClock, ended: number, monotonic: number) {
  // Across a backward step, buffered frames can be dated on either side of
  // the jump. Elapsed time bounds both ends even if the wall readings reverse.
  const elapsed = monotonic - start.monotonic;
  const ambiguous = Math.floor(elapsed) > ended - start.wall;
  const from = ambiguous ? ended - Math.ceil(elapsed) : start.wall;
  const until = ambiguous ? start.wall + Math.ceil(elapsed) : ended;
  return { from: start.recovered ? -Infinity : from, until, monotonic, ambiguous };
}

function speechPartId(item: Playback): SpeechPartId {
  return { jobId: item.job.id, part: item.part ?? 1 };
}

function partText(item: Playback) {
  return item.parts ? item.parts[item.part! - 1]! : item.job.text;
}

const spokenKey = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

type WordTiming = { text: string; startMs: number };
type TimingReceipt = { digest: string; match: { matchedWords: number; complete: boolean; reference?: string[] } };

// An upload can be accepted before its acknowledgement is lost. Identify
// the entire report, including any unmatched tail, without keeping ASR text.
function timingDigest(words: WordTiming[]) {
  return createHash("sha256").update(JSON.stringify(words.map(({ text, startMs }) => [text, startMs]))).digest("hex");
}

function matchingStarts(text: string, durationMs: number, words: WordTiming[]) {
  const offsets = captionWordOffsets(text);
  const reference = offsets.map((offset, i) => spokenKey(text.slice(offset, offsets[i + 1])));
  const starts: number[] = [];
  for (const [i, expected] of reference.entries()) {
    const word = words[i];
    if (!word || word.startMs >= durationMs || word.startMs < (starts.at(-1) ?? 0) ||
        spokenKey(word.text) !== expected) break;
    starts.push(word.startMs);
  }
  const complete = starts.length === reference.length;
  return { starts, match: { matchedWords: starts.length, complete, ...(!complete && { reference }) } };
}

function extendsPrefix(previous: number[], next: number[]) {
  return next.length > previous.length && previous.every((start, index) => start === next[index]);
}

function captionCutoff(elapsedMs: number, starts?: number[], pcmStartsMs?: number[]) {
  const timing = captionTiming(starts, pcmStartsMs);
  return timing.times.length ? { spokenWords: timing.countAt(elapsedMs), matchedWords: timing.matched } : {};
}

const STALL_PROBE_INTERVAL_MS = 50;

export class VoiceSpeechManager {
  readonly announced = new Set<string>();
  lastAudition: VoiceSpeechState["lastAudition"] = null;
  private readonly ledger: SpeechHolds;
  private readonly jobs = new Map<string, Playback>();
  private playbackRevision = 0;
  private lastStop?: Required<Pick<SpeakerOverlayState, "stoppedAt" | "stoppedPart">>;
  private lateAlignment?: { holder: string; text: string; starts: number[]; timingReceipt?: TimingReceipt;
    pcmStartsMs?: number[]; durationMs: number; elapsedMs: number; timer: unknown };
  private readonly history: (ReturnType<typeof playbackInterval> & { job: string })[] = [];
  private discardedThrough = -Infinity;
  private awaitingRestartGrant: boolean;
  private unknown = false;
  private enabled = true;
  private readonly synth: VoiceSynthesizer;
  private loopDelay?: IntervalHistogram;
  private loopDelayEnabled = false;
  private stallBeatTimer?: ReturnType<typeof setInterval>;
  private lastLoopBeatNs?: bigint;
  private peakBeatGapMs = 0;

  constructor(private readonly deps: SpeechDeps) {
    this.synth = deps.synthesizer ?? unavailable;
    this.ledger = new SpeechHolds(deps.directory);
    const { holds, unknown } = this.ledger.load();
    this.unknown = unknown && holds.length > 0;
    for (const hold of holds) this.recoverHold(hold);
    this.awaitingRestartGrant = this.ledger.hasPriorSpeech();
  }

  private recoverHold(hold: Hold) {
    const named = "instance" in hold;
    const job: VoiceSpeechJob = { id: hold.jobId, purpose: named ? hold.purpose : "ask", state: "stopping",
      text: "", voice: null, cardId: null, durationMs: null, holder: named ? hold.instance : null };
    const item: Playback = { job, handoff: this.handoffClock(true), hold, onStop: "failed" };
    this.jobs.set(job.id, item);
    this.confirm(item);
  }

  private items() { return [...this.jobs.values()]; }
  get live() {
    // A directory that becomes readable may identify additional players after jobs were queued.
    return this.items().find(item => item.hold)?.job ?? this.jobs.values().next().value?.job ?? null;
  }

  /** Bound a dashboard wait by the listener's deadline, even for call-sign-only playback. */
  playbackRemainingMs(jobId: string) {
    const deadline = this.jobs.get(jobId)?.playBy;
    return deadline === undefined ? 0 : Math.max(0, deadline - this.deps.now());
  }

  /** Project the actual synthesis input, never a re-render or a queued part. */
  speakerOverlay(captions: boolean, nameOf: (line: AnnouncementJob) => string): SpeakerOverlayState {
    const job = this.live;
    const item = job && this.jobs.get(job.id);
    if (job?.state !== "speaking" || !item?.announcement || item.awaitingNext || item.speakingSince === undefined) {
      const stop = this.lastStop;
      if (stop && !captions) {
        const { jobId, part, completed } = stop.stoppedPart;
        return { playbackRevision: this.playbackRevision, captions, current: null, stoppedAt: stop.stoppedAt,
          stoppedPart: { jobId, part, completed } };
      }
      return { playbackRevision: this.playbackRevision, captions, current: null, ...stop };
    }
    const name = item.callSign ?? nameOf(item.announcement);
    const showText = captions && !item.announcement.privateExchange;
    const id = speechPartId(item);
    // Analyse once, only for a captioned part with missing listener timings.
    if (showText && item.wav && !item.pcmStartsMs) {
      const count = captionWordOffsets(partText(item)).length;
      item.pcmStartsMs = count > (item.wordStartsMs?.length ?? 0) ? pcmCaptionStarts(item.wav, count) : [];
    }
    const caption = showText && job.durationMs !== null ? {
      ...id,
      text: partText(item),
      ...(item.pcmStartsMs && item.pcmStartsMs.length > (item.wordStartsMs?.length ?? 0) && { pcmStartsMs: item.pcmStartsMs }),
      ...(item.wordStartsMs && { wordStartsMs: item.wordStartsMs }),
      startedAt: item.speakingSince,
      elapsedMs: Math.max(0, Math.floor(this.deps.now() - item.speakingSince)),
      durationMs: job.durationMs,
    } : undefined;
    return { playbackRevision: this.playbackRevision, captions, current: { ...id, name, ...(caption && { caption }) } };
  }

  /** Disable new playback and timers while the holder finishes the stop handshake. */
  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.stopAll(undefined, "voice-off");
      for (const item of this.items()) this.clear(item);
      this.stopStallMonitor();
      this.synth.stop();
    } else if (this.held) {
      for (const item of this.items()) if (!item.unanswered) this.confirm(item);
    }
  }

  get directiveKey() { return this.items().filter(i => i.hold).map(i => i.job.id + i.job.state + (i.part ?? "")).join(","); }
  stopAll(purpose?: VoiceSpeechJob["purpose"], cause?: SpeechStopCause) {
    for (const { job } of this.items().reverse()) if (!purpose || job.purpose === purpose) this.stop(job.id, "stopped", cause);
  }
  get held() { return this.items().some(i => i.hold); }
  /**
   * The talk key went down while a line holds the speaker: stop that line, through the listener's
   * stop handshake, so the microphone can open for the press. Lines still waiting keep their place.
   * Returns whether any line held the speaker.
   */
  interruptForPress(): boolean {
    const holding = this.items().filter(item => item.hold);
    for (const { job } of holding) this.stop(job.id, "stopped", "talk-key");
    return holding.length > 0;
  }
  launchExited(instance: string) {
    return this.ledger.exitRecorded(announcementName(instance));
  }
  canRetireLaunch(instance: string) {
    return this.knowsLaunch(instance) || this.holds().some(hold => "supervisor" in hold);
  }
  private knowsLaunch(instance: string) {
    return this.announced.has(instance) || this.ledger.knowsLaunch(instance) || this.holds().some(hold =>
      "instance" in hold ? hold.instance === instance : hold.supervisor === announcementName(instance));
  }
  get listenerFailure(): VoiceCapability | null {
    if (this.unknown) return { available: false, reason: "the record of unfinished speech could not be read" };
    if (this.items().some(i => i.unanswered)) {
      return { available: false, code: VOICE_SPEECH_STOP_UNCONFIRMED, reason: "the listener did not confirm that speech had stopped" };
    }
    return null;
  }
  private handoffClock(recovered: boolean) {
    return { wall: (this.deps.wallNow ?? Date.now)(), monotonic: this.deps.now(), recovered };
  }
  private pruneHistory(now: number) {
    const cutoff = now - PLAYBACK_HISTORY_MS;
    let count = 0;
    while (count < this.history.length && this.history[count]!.monotonic <= cutoff) {
      this.discardedThrough = Math.max(this.discardedThrough, this.history[count++]!.until);
    }
    if (count) this.history.splice(0, count);
  }
  captureGranted(at: number) {
    if (!this.awaitingRestartGrant) return;
    // A prior daemon's playback intervals are unavailable. Buffered audio must
    // belong to this daemon's first capture grant or a later one.
    this.discardedThrough = Math.max(this.discardedThrough, at - 1);
    this.awaitingRestartGrant = false;
  }
  captureConflict(time: number, grantTime?: number, interruptedJob?: string, pendingJob?: string): "while-speaking" | "stale" | null {
    const monotonic = this.deps.now();
    const wall = (this.deps.wallNow ?? Date.now)();
    this.pruneHistory(monotonic);
    if (this.items().some(i => i.handoff && !(i.job.id === pendingJob && i.waitingForPause && !i.delivered && i.job.state === "ready") &&
        time >= playbackInterval(i.handoff, wall, monotonic).from)) return "while-speaking";
    // At millisecond precision the first captured frame and the playback confirmation
    // can share a timestamp. Only a valid capture grant issued at that boundary counts.
    // A capture granted after a line ended opened its microphone after that line stopped, so none of
    // its audio is the line, even when clock skew dates its first frame a moment earlier.
    if (this.history.some(h => h.job !== interruptedJob && (h.ambiguous || grantTime === undefined || grantTime < h.until) && time >= h.from &&
      (time < h.until || (time === h.until && (h.ambiguous || grantTime !== time))))) return "while-speaking";
    return this.awaitingRestartGrant || time <= this.discardedThrough ? "stale" : null;
  }
  private holds() { return this.items().flatMap(item => item.hold ? [item.hold] : []); }
  private save() { return this.ledger.save(this.holds()); }
  private hasHold(hold: Hold) {
    return this.holds().some(existing => "instance" in hold
      ? "instance" in existing && existing.instance === hold.instance
      : "supervisor" in existing && existing.supervisor === hold.supervisor);
  }
  private releaseHold(hold: Hold) {
    const remaining = this.holds().filter(other => other !== hold);
    const directory = remaining.find(other => "supervisor" in other && other.supervisor === SUPERVISOR_DIRECTORY);
    if (!("instance" in hold) || !directory || !("supervisor" in directory)) return this.ledger.save(remaining);
    // While discovery is incomplete this receipt can reappear on every supervisor
    // report. Record its confirmation in the same write that releases its exact hold.
    const confirmed = [...new Set([...(directory.confirmed ?? []), announcementName(hold.instance)])];
    if (!this.ledger.save(remaining.map(other => other === directory ? { ...directory, confirmed } : other))) return false;
    directory.confirmed = confirmed;
    return true;
  }
  supervised(instance: string, state: SupervisorReportState, proof?: string): "accepted" | "unauthorized" | "already_exited" | "unavailable" | "hold_unavailable" {
    if (!proof || !verifySupervisorReport(instance, state, proof, () => this.knowsLaunch(instance))) return "unauthorized";
    const report = this.ledger.recordAnnouncement(instance, state, this.holds(), proof);
    if (report !== "accepted") {
      this.announced.delete(instance);
      this.deps.changed();
      return report;
    }
    if (state === "started") this.announced.add(instance);
    else this.announced.delete(instance);
    for (const item of this.items()) {
      const hold = item.hold;
      if (hold && "supervisor" in hold) {
        if (hold.supervisor === SUPERVISOR_DIRECTORY) {
          const discovered = this.ledger.discover();
          const additions = discovered.filter(possible => !this.hasHold(possible)
            && !hold.confirmed?.includes("instance" in possible ? announcementName(possible.instance) : possible.supervisor));
          if (additions.length) {
            if (!this.ledger.save([...this.holds(), ...additions])) return "hold_unavailable";
            for (const possible of additions) this.recoverHold(possible);
          }
          if (discovered.some(h => "supervisor" in h && h.supervisor === SUPERVISOR_DIRECTORY)) continue;
        } else {
          // A signed report matches its exact launch receipt even if the receipt has disappeared.
          const recorded = hold.supervisor === announcementName(instance) ? instance : this.ledger.supervisorRecord(hold.supervisor);
          if (!recorded) continue;
          const receipt = announcementName(recorded);
          if (hold.lastCandidate === receipt) continue;
          if (!this.ledger.exitRecorded(receipt)) {
            const possible = { jobId: randomUUID(), instance: recorded, purpose: "ask" } as const;
            if (!this.hasHold(possible)) this.recoverHold(possible);
          }
          if (hold.supervisor !== receipt) {
            // Stop a possible replacement as well. Its silence cannot discharge the original slot.
            hold.lastCandidate = receipt;
            if (!this.save()) {
              delete hold.lastCandidate;
              return "hold_unavailable";
            }
            continue;
          }
        }
        if (!this.finish(item, "failed")) return "hold_unavailable";
      }
    }
    if (state === "exited") {
      for (const item of this.items()) {
        if (item.job.holder === instance && !this.finish(item, "failed")) return "hold_unavailable";
      }
    }
    this.deps.changed();
    return "accepted";
  }

  speak(instance?: string): SpeakDirective | null {
    if (!instance) return null;
    const item = this.items().find(i => i.job.holder === instance);
    if (!item) return null;
    this.checkPlaybackDeadline(item);
    const { job } = item;
    if (job.state === "stopping") return { id: job.id, stop: true };
    if (job.voice?.engine === "system") return { id: job.id, kind: "system", voiceId: job.voice.id, text: job.text };
    return { id: job.id, kind: "audio", durationMs: job.durationMs!,
      ...(item.parts && { part: item.part!, last: item.part === item.parts.length }) };
  }

  retryingEnd(id: string) { return !!this.jobs.get(id)?.retryEnd; }

  conversationPart(id: string, instance: string | undefined, generation: string, terminal?: "finished" | "stopped"): number | undefined {
    const item = this.jobs.get(id);
    if (!instance || !item?.hold || item.job.holder !== instance || item.announcement?.conversation !== generation) return;
    // Only the matching terminal receipt may retry. Never reopen fetch, start or part advance.
    if (item.job.state === "stopping") {
      if (!terminal || !item.retryEnd || terminal !== item.onStop) return;
    } else if (item.job.state !== "ready" && item.job.state !== "speaking") return;
    // While synthesis catches up, keep the tap on the last part under the same hold.
    return item.part ?? 1;
  }

  // The hold stays durable and no audio can be fetched until the owner actually
  // pauses. Time spent finishing its turn is not time spent starting the player.
  waitForTurn(id: string) {
    const item = this.jobs.get(id);
    if (!item || item.job.state !== "ready" || item.delivered || !item.announcement?.conversation) return;
    item.waitingForPause = true;
    this.clear(item);
    delete item.playBy;
  }

  capturePaused(id: string) {
    const item = this.jobs.get(id);
    if (!item?.waitingForPause) return;
    delete item.waitingForPause;
    if (item.job.state === "ready") this.armPlayback(item, VOICE_SPEECH_START_LIMIT_MS);
  }

  requestTimings(id: string) {
    const item = this.jobs.get(id);
    if (!item?.announcement || !item.wav) return false;
    item.wordStartsMs ??= [];
    return true;
  }

  /** Only retain timings for a matching prefix of the original synthesis input.
   * Recognizer output never replaces the speaker's words. */
  playbackTimings(id: string, instance: string | undefined, part: number, words: WordTiming[]) {
    const late = this.lateAlignment;
    const stop = this.lastStop;
    if (late && stop && stop.stoppedPart.jobId === id && stop.stoppedPart.part === part) {
      if (instance !== late.holder || this.deps.now() >= stop.stoppedAt + SPEAKER_HOLD_MS + SPEAKER_FADE_MS) return false;
      const digest = timingDigest(words);
      if (late.timingReceipt?.digest === digest) return late.timingReceipt.match;
      const { starts, match } = matchingStarts(late.text, late.durationMs, words);
      // As during playback, a first miss requests the synthesis reference.
      // Acknowledge it without replacing the caption frozen at interruption.
      if (late.timingReceipt && !extendsPrefix(late.starts, starts)) return false;
      late.timingReceipt = { digest, match };
      if (!starts.length) return match;
      late.starts = starts;
      const cutoff = captionCutoff(late.elapsedMs, starts, late.pcmStartsMs);
      this.lastStop = { ...stop, stoppedPart: { ...stop.stoppedPart, ...cutoff } };
      this.deps.changed();
      return match;
    }
    const item = this.jobs.get(id);
    if (!instance || item?.job.holder !== instance || !item.wordStartsMs ||
        part !== (item.part ?? 1) || item.awaitingNext || item.job.durationMs === null ||
        (item.playBy !== undefined && this.deps.now() >= item.playBy) ||
        (item.job.state !== "ready" && item.job.state !== "speaking")) return false;
    const digest = timingDigest(words);
    if (item.timingReceipt?.digest === digest) return item.timingReceipt.match;
    const { starts, match } = matchingStarts(partText(item), item.job.durationMs, words);
    if (item.timingReceipt && !extendsPrefix(item.wordStartsMs, starts)) return false;
    item.timingReceipt = { digest, match };
    if (!starts.length) return match;
    item.wordStartsMs = starts;
    if (item.job.state === "speaking") this.deps.changed();
    return match;
  }

  // Fetch and playback start are separate listener requests. The call can end between them.
  private stopIfConversationExpired(item: Playback): boolean {
    if (!item.announcement?.conversation || item.announcement.valid()) return false;
    this.stop(item.job.id, "stopped", "conversation-ended");
    return true;
  }

  /** The current part's audio. A multi-part job serves only the part its directive names now. */
  audio(id: string, instance?: string, part?: number) {
    const item = this.jobs.get(id);
    if (!instance || item?.job.holder !== instance) return;
    this.checkPlaybackDeadline(item);
    if (item.job.state === "stopping" || this.stopIfConversationExpired(item)) return;
    if (part !== undefined && part !== (item.part ?? 1)) return;
    if (item.wav && !item.delivered) {
      const ready = item.announcement?.checkHandoff?.();
      if (ready === false) this.stop(id, "stopped", "handoff-not-ready");
      if (ready === false || ready === "pending") return;
      item.delivered = true;
    }
    return item.wav;
  }

  open(purpose: Exclude<VoiceSpeechJob["purpose"], "announcement" | "reply">, text: string, cardId: string | null): VoiceSpeechJob | null;
  open(purpose: "announcement", text: string, cardId: null, announcement: AnnouncementJob): VoiceSpeechJob | null;
  /**
   * The operator's Play on a stored inbox Reply: a speaker's line in that speaker's own voice, with
   * every check an announcement has, but repeatable. It takes no announcement claim, so the claims
   * ledger never records it and a later Play is heard again. Its `eventKey` only keeps one press
   * from queueing the same Reply twice. `cardId` names the Reply, so a dashboard can draw Stop.
   */
  open(purpose: "reply", text: string, cardId: string, announcement: AnnouncementJob): VoiceSpeechJob | null;
  open(purpose: VoiceSpeechJob["purpose"], text: string, cardId: string | null, announcement?: AnnouncementJob) {
    // An announcement may wait behind a line that is stopping: it starts only once the listener
    // confirms silence. Routing questions and samples are refused then, as before.
    if (this.live?.state === "stopping" && !announcement) return null;
    const waiting = this.items().filter(item => !item.started && !item.hold);
    const background = (item: Playback) => item.announcement?.priority === "background";
    if (announcement && this.items().some(item => item.announcement?.eventKey === announcement.eventKey)) return null;
    if (announcement?.priority !== "background" && this.items().filter(item => !background(item)).length >= 1 + MAX_PENDING_JOBS) return null;
    // The one logical claim, before anything is evicted for it: an event already claimed is never
    // heard again, and a refused repeat must not cost a valid waiting notice its place.
    if (announcement && purpose === "announcement" && !this.deps.claims?.admit(announcement.eventKey)) return null;
    // Claim even a suppressed notice so a duplicate after hangup cannot replay it.
    if (this.deps.conversation?.() !== announcement?.conversation) return null;
    // A call holds it: the held list owns the claimed line from here, and nothing plays it now. An
    // operator's Play of a stored Reply is never held: it is refused while the call lasts.
    if (announcement && purpose === "announcement" && this.deps.divert?.(announcement)) return null;
    if (announcement?.priority === "background") {
      const queued = waiting.filter(background);
      // Under pressure the oldest pending notice is the stalest: drop it, never the active line.
      if (queued.length >= MAX_PENDING_ANNOUNCEMENTS) {
        queued[0]!.dropped = true;
        this.finish(queued[0]!, "stopped");
      }
    }
    const job: VoiceSpeechJob = { id: randomUUID(), purpose, text, cardId, state: "preparing",
      holder: null, voice: null, durationMs: null };
    // A routing question, a sample or a focus confirmation needs the speaker and the microphone a
    // long answer holds: the answer ends after the part playing now, then this line plays.
    if (!announcement) for (const item of this.items()) if (item.parts && item.hold) this.endAfterPart(item);
    this.jobs.set(job.id, { job, announcement });
    this.syncDictation();
    // Routing questions, samples and focus lines take no claim and leave no row: say that one opened.
    if (!announcement) console.warn(`[voice] speech opened purpose=${purpose} textChars=${text.length} call=${this.deps.callDetected?.() ? "yes" : "no"} job=${job.id}`);
    this.order();
    if (job === this.live) void this.prepare(this.jobs.get(job.id)!);
    return job;
  }

  /**
   * The active line keeps its place. Behind it, routing questions and samples come before
   * background announcements, each in arrival order.
   */
  private order() {
    const items = this.items();
    const rank = (item: Playback) => item.started || item.hold ? 0 : item.announcement?.priority === "background" ? 2 : 1;
    const sorted = [...items].sort((a, b) => rank(a) - rank(b));
    if (sorted.every((item, index) => item === items[index])) return;
    this.jobs.clear();
    for (const item of sorted) this.jobs.set(item.job.id, item);
  }

  private callSign(announcement: AnnouncementJob): string | null {
    return this.deps.callSign?.(announcement.speaker) ?? null;
  }

  /** Synchronize bounded active-dictation freshness credit across all queued announcements. */
  syncDictation() {
    const dictation = this.deps.dictation?.();
    const active = dictation?.activeDictation !== undefined
      ? dictation.activeDictation
      : Boolean((dictation?.open && !dictation.countdown) || this.deps.holdAnnouncements?.());
    const maxCreditMs = dictation?.maxCreditMs ?? VOICE_MAX_HOLD_MS + VOICE_DICTATION_HANDOFF_GRACE_MS;
    const now = this.deps.now();
    for (const item of this.items()) {
      const freshness = item.announcement?.freshness;
      if (!freshness) continue;
      freshness.attachClock(this.deps.now);
      freshness.sync(!item.hold && active, now, maxCreditMs);
    }
  }

  /** Recheck every announcement after a policy change: drop what is no longer eligible. */
  revalidate() {
    this.syncDictation();
    for (const item of this.items()) {
      const announcement = item.announcement;
      if (!announcement || item.job.state === "stopping") continue;
      announcement.refreshPolicy?.();
      // Handed-off audio cannot be rebuilt: stop it if its words no longer match policy.
      const stale = item.hold && spokenLine(announcement, item.callSign ?? null, item.partsAllowed) !== item.job.text;
      if (!announcement.valid(item.delivered) || stale) {
        // Once handed off, the listener may be playing it: that is a stop, not a drop.
        if (!item.hold) item.dropped = true;
        this.stop(item.job.id, "stopped", stale && announcement.valid(item.delivered) ? "text-changed" : "no-longer-valid");
      }
    }
  }

  /**
   * A call began: no session or resident may speak. Each announcement waiting, preparing or playing
   * is offered to `hold` once (a replay of a held line is not: its line stays held, unread), with
   * whether a listener may already have it, then retired: dropped when no listener had it, stopped
   * through the listener's stop handshake when one did. A line cut off mid-word is held whole.
   */
  holdAnnouncementsForCall(hold: (announcement: AnnouncementJob, alreadyDelivered: boolean) => void) {
    this.syncDictation();
    for (const item of this.items()) {
      const announcement = item.announcement;
      // A stop below can publish, and that publication holds lines too: each is offered once.
      if (!announcement || item.callHeld || !this.jobs.has(item.job.id) || item.job.state === "stopping") continue;
      item.callHeld = true;
      // A Reply's Play is the operator's own replay of a stored line: stopped, never held again.
      if (!announcement.conversation && !announcement.heldLineId && item.job.purpose === "announcement") hold(announcement, !!item.delivered);
      if (!item.hold) item.dropped = true;
      this.stop(item.job.id, "stopped", "call-hold");
    }
  }

  /**
   * Withdraw an announcement only if it was certainly never heard: not handed to a listener, or
   * handed off but its audio never fetched and its playback never started. Returns whether it was
   * withdrawn (stopped before any listener could play it); a line that may have been heard is
   * left alone. Lets a replacement speak in place of an obsolete line without risking a repeat.
   */
  withdrawUnplayed(eventKey: string): boolean {
    const item = this.items().find(candidate => candidate.announcement?.eventKey === eventKey);
    if (!item || item.delivered || item.job.state === "speaking") return false;
    if (item.job.state !== "stopping") {
      item.dropped = true;
      this.stop(item.job.id, "stopped", "withdrawn");
    }
    return true;
  }

  /** Whether open dictation or Always-on speech holds this line back, noting when it first did. */
  private awaitDictation(item: Playback): boolean {
    const dictation = this.deps.dictation?.();
    if (!dictation) return false;
    const now = this.deps.now();
    // A countdown holds the line under its own limit, so its time is not taken from the speech wait.
    if (item.countdownFrom !== undefined && item.speechWaitFrom !== undefined) item.speechWaitFrom += now - item.countdownFrom;
    item.countdownFrom = dictation.countdown ? now : undefined;
    if (dictation.speechCount && !dictation.countdown) item.speechWaitFrom ??= now;
    if (!dictation.open && !(dictation.speechCount && this.speechWaitLeft(item) > 0)) {
      if (item.job.purpose === "announcement" && dictation.postDictationGrace) {
        item.dictationWaitFrom ??= now;
        return true;
      }
      return false;
    }
    item.dictationWaitFrom ??= now;
    return true;
  }

  private speechWaitLeft(item: Playback): number {
    return item.speechWaitFrom === undefined ? 0 : item.speechWaitFrom + VOICE_ALWAYS_ON_SPEECH_WAIT_MS - this.deps.now();
  }

  /** Put a line that must wait back in its place. `resume` prepares it again. */
  private defer(item: Playback) {
    this.clear(item);
    item.started = false;
    // Speech that never settles publishes nothing at the bound, so the line wakes itself.
    const left = this.speechWaitLeft(item);
    if (left > 0) this.arm(item, left, () => this.resume());
  }

  /** Start the first waiting line once nothing holds playback back (a released talk key). */
  resume() {
    this.syncDictation();
    const first = this.jobs.values().next().value;
    if (this.enabled && !this.held && first && !first.started && first.job.state === "preparing") void this.prepare(first);
  }

  private async prepare(item: Playback) {
    this.syncDictation();
    const job = item.job;
    item.started = true;
    const announcement = item.announcement;
    announcement?.refreshPolicy?.();
    if (announcement && !announcement.valid()) { item.cause ??= "invalid-before-start"; return this.finish(item, "stopped"); }
    if ((announcement && this.deps.holdAnnouncements?.()) || this.awaitDictation(item)) {
      // Not started: it keeps its claim and its place, and `resume` tries again on release.
      return this.defer(item);
    }
    const target = this.deps.target(job.purpose, announcement?.voice);
    if (!target || (announcement && !announcement.valid())) {
      item.cause ??= target ? "invalid-before-start" : "no-target";
      return this.finish(item, announcement ? "stopped" : "failed");
    }
    job.voice = target.voice;
    item.partsAllowed = !!announcement && !!target.parts && target.voice.engine === "neural";
    const deadline = this.deps.now() + VOICE_SPEECH_PREPARE_LIMIT_MS;
    if (target.voice.engine === "neural") {
      const speed = item.speed ??= this.deps.speechSpeed?.() ?? 1;
      this.deps.changed();
      if (!this.jobs.has(job.id)) return;
      let activePrepareAttempt: { text: string; startedAt: number; attempt: number } | undefined;
      const expire = () => {
        if (item.synthesis && activePrepareAttempt) {
          this.logSynthesisFailure(item, {
            part: 1, parts: item.parts?.length ?? 1, text: activePrepareAttempt.text, speed,
            attempt: activePrepareAttempt.attempt, reason: "timeout",
            elapsedMs: Math.max(0, Math.round(this.deps.now() - activePrepareAttempt.startedAt)),
            limitMs: VOICE_SPEECH_PREPARE_LIMIT_MS, willRetry: false,
          });
        }
        this.finish(item, "failed");
      };
      this.arm(item, VOICE_SPEECH_PREPARE_LIMIT_MS, expire);
      for (let attempt = 1; ; attempt++) {
        if (announcement) {
          // The shared budget, for every producer: an over-budget line is dropped, never cropped.
          // The call sign is this one choke point's too, so every producer's line carries it.
          item.callSign = this.callSign(announcement);
          const line = spokenLine(announcement, item.callSign, item.partsAllowed);
          if (line === null) { item.cause ??= "over-budget"; return this.finish(item, "stopped"); }
          job.text = line;
          this.splitParts(item, announcement);
        }
        const synthText = item.parts?.[0] ?? job.text;
        const synthStart = this.deps.now();
        activePrepareAttempt = { text: synthText, startedAt: synthStart, attempt };
        item.synthesis = new AbortController();
        try {
          // A multi-part job synthesizes its first part now, within the preparation deadline.
          const audio = await this.synth.synthesize(synthText, target.voice, {
            signal: item.synthesis.signal, speed, part: { index: 1, count: item.parts?.length ?? 1 },
          });
          if (!this.jobs.has(job.id)) return;
          if (this.deps.now() >= deadline) return expire();
          delete item.synthesis;
          activePrepareAttempt = undefined;
          announcement?.refreshPolicy?.();
          // A policy change during synthesis (private mode, a newer title) rebuilds the line once.
          if (announcement && announcement.valid() && spokenLine(announcement, this.callSign(announcement), item.partsAllowed) !== job.text && attempt < ANNOUNCEMENT_ATTEMPTS) continue;
          item.wav = audio.wav;
          job.durationMs = audio.durationMs;
          break;
        } catch (error) {
          delete item.synthesis;
          activePrepareAttempt = undefined;
          if (!this.jobs.has(job.id)) return;
          const willRetry = !!announcement && attempt < ANNOUNCEMENT_ATTEMPTS && announcement.valid() && this.deps.now() < deadline;
          this.logSynthesisFailure(item, {
            part: 1, parts: item.parts?.length ?? 1, text: synthText, speed, attempt,
            reason: synthesisFailureReason(error),
            elapsedMs: Math.max(0, Math.round(this.deps.now() - synthStart)),
            limitMs: VOICE_SPEECH_PREPARE_LIMIT_MS, willRetry,
          });
          // Nothing has reached a listener yet, so a fresh announcement may try once more.
          if (willRetry) continue;
          this.finish(item, "failed");
          return;
        }
      }
    }
    this.handOff(item, deadline);
  }

  private handOff(item: Playback, deadline: number) {
    this.syncDictation();
    const { job, announcement } = item;
    if (this.deps.now() >= deadline) return this.finish(item, "failed");
    if ((announcement && this.deps.holdAnnouncements?.()) || this.awaitDictation(item)) {
      // The talk key went down, or dictation opened, during synthesis. Nothing was handed off: wait
      // for `resume`, which prepares again (the synthesizer's cache makes that cheap) and rechecks every policy.
      delete item.wav;
      job.durationMs = null;
      return this.defer(item);
    }
    const current = this.deps.target(job.purpose, announcement?.voice);
    if (!current || !this.announced.has(current.instance) || current.voice.engine !== job.voice?.engine ||
        current.voice.id !== job.voice.id) {
      item.cause ??= current ? "listener-changed" : "no-target";
      return this.finish(item, "failed");
    }
    if (announcement) {
      announcement.refreshPolicy?.();
      if (!announcement.valid() || spokenLine(announcement, item.callSign ?? null, item.partsAllowed) !== job.text) {
        item.cause ??= "invalid-before-handoff";
        return this.finish(item, "stopped");
      }
      const ready = announcement.checkHandoff?.();
      if (ready === "pending") {
        // Continue at the next page without synthesizing again or extending the preparation deadline.
        this.arm(item, Math.min(100, deadline - this.deps.now()), () => this.handOff(item, deadline));
        return;
      }
      if (ready === false || (job.purpose === "announcement" && !this.deps.claims?.handOff(announcement.eventKey))) {
        item.cause ??= ready === false ? "handoff-not-ready" : "claim-refused";
        return this.finish(item, "stopped");
      }
      announcement.handedOff?.();
    }
    item.hold = { jobId: job.id, instance: current.instance, purpose: job.purpose };
    if (!this.save()) {
      delete item.hold;
      return this.finish(item, "failed");
    }
    this.syncDictation();
    job.holder = current.instance;
    const dictation = this.deps.dictation?.();
    if (item.dictationWaitFrom !== undefined || dictation?.openCount || dictation?.speechCount) {
      // Never the words: only how long the line waited and what dictation was still open.
      console.warn(`[voice] speech handoff waited for dictation purpose=${job.purpose} ` +
        `waitedMs=${item.dictationWaitFrom === undefined ? 0 : this.deps.now() - item.dictationWaitFrom} ` +
        `dictationOpen=${dictation?.openCount ?? 0} draining=${dictation?.draining ?? 0}` +
        (dictation?.countdown ? " countdown=true" : "") +
        (dictation?.speechCount ? ` speechOpen=${dictation.speechCount}` : "") +
        (dictation?.openCount || dictation?.speechCount ? " waitExpired=true" : ""));
    }
    item.handoff = this.handoffClock(false);
    job.state = "ready";
    this.logSpeech("handed", item);
    this.armPlayback(item, VOICE_SPEECH_START_LIMIT_MS);
    // The next part synthesizes while this one is fetched and played.
    this.synthesizeNext(item);
    this.deps.changed();
  }

  /**
   * A line under a longer budget, for a listener that plays parts, becomes one part per sentence
   * (with overly long single sentences split into balanced clause chunks). One short sentence, or
   * the shared budget, is a single-part job, exactly as before.
   */
  private splitParts(item: Playback, announcement: AnnouncementJob) {
    const parts = item.partsAllowed && announcement.budget?.() ? spokenSpeechParts(item.job.text) : [];
    if (parts.length > 1) {
      item.parts = parts;
      item.part = 1;
      item.job.part = 1;
      item.job.parts = parts.length;
    } else {
      delete item.parts;
      delete item.part;
      delete item.job.part;
      delete item.job.parts;
    }
  }

  /** Synthesize the part after the current one, under its own per-attempt deadline with one retry. */
  private synthesizeNext(item: Playback, attempt = 1) {
    const { job, parts } = item;
    const index = item.part ?? 0;
    if (!parts || index >= parts.length || !job.voice || job.state === "stopping" || item.endAfterPart || !this.jobs.has(job.id)) return;
    const text = parts[index]!;
    const partNumber = index + 1;
    const totalParts = parts.length;
    const speed = item.speed ?? 1;
    const limitMs = Math.max(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS, synthesisTimeoutMs(text));
    const startedAt = this.deps.now();
    const controller = new AbortController();
    let settled = false;
    let timer: unknown;
    const handleFailure = (reason: "timeout" | "error") => {
      if (settled) return;
      settled = true;
      this.clearTimer(timer);
      const pending = item.next;
      if (!pending || !("controller" in pending) || pending.controller !== controller) return;
      if (reason === "timeout") controller.abort(new DOMException("Part synthesis timed out", "TimeoutError"));
      if (!this.jobs.has(job.id) || job.state === "stopping") return;
      const active = !item.endAfterPart && (!item.announcement || item.announcement.valid(item.delivered));
      const willRetry = active && attempt < VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS;
      this.logSynthesisFailure(item, {
        part: partNumber, parts: totalParts, text, speed, attempt, reason,
        elapsedMs: Math.max(0, Math.round(this.deps.now() - startedAt)),
        limitMs, willRetry,
      });
      if (willRetry) {
        this.synthesizeNext(item, attempt + 1);
        return;
      }
      item.next = { failed: true };
      // The answer ends after the last good part.
      if (item.awaitingNext) this.stop(job.id, "stopped", "next-part-failed");
    };
    timer = this.deps.setTimer ? this.deps.setTimer(() => handleFailure("timeout"), limitMs)
      : setTimeout(() => handleFailure("timeout"), limitMs).unref();
    item.next = { controller, timer };
    this.synth.synthesize(text, job.voice, {
      signal: controller.signal, speed: item.speed, part: { index: partNumber, count: totalParts },
    }).then(audio => {
      if (settled) return;
      settled = true;
      const pending = item.next;
      if (!pending || !("controller" in pending) || pending.controller !== controller || !this.jobs.has(job.id)) return;
      this.clearTimer(timer);
      item.next = { audio };
      if (item.awaitingNext) this.advance(item);
    }, error => {
      handleFailure(synthesisFailureReason(error));
    });
  }

  /** Hand the next part to the listener: same job, claim, hold and capture pause. */
  private advance(item: Playback) {
    const next = item.next;
    if (!next || !("audio" in next) || !item.parts || item.part === undefined || item.job.state === "stopping") return;
    item.part += 1;
    delete item.pcmStartsMs;
    delete item.wordStartsMs;
    delete item.timingReceipt;
    item.job.part = item.part;
    item.wav = next.audio.wav;
    item.job.durationMs = next.audio.durationMs;
    item.job.state = "ready";
    // Each part is its own handoff and start: the part before it started and was heard, and says nothing of this one.
    delete item.startedAt;
    delete item.recoveredMs;
    this.logSpeech("handed", item);
    delete item.next;
    item.awaitingNext = false;
    this.armPlayback(item, VOICE_SPEECH_START_LIMIT_MS);
    this.synthesizeNext(item);
    this.deps.changed();
  }

  /** End a long answer once the part playing now ends: at once when it is between parts. */
  private endAfterPart(item: Playback) {
    if (item.awaitingNext) this.stop(item.job.id, "stopped", "yielded-to-next-line");
    else item.endAfterPart = true;
  }

  private clearTimer(timer: unknown) {
    (this.deps.clearTimer ?? clearTimeout)(timer as ReturnType<typeof setTimeout>);
  }

  private abandonNext(item: Playback) {
    const next = item.next;
    delete item.next;
    item.awaitingNext = false;
    if (next && "controller" in next) {
      this.clearTimer(next.timer);
      next.controller.abort();
    }
  }

  private clearAlignment() {
    if (this.lateAlignment) this.clearTimer(this.lateAlignment.timer);
    this.lateAlignment = undefined;
  }

  // Consume each listener start once. Neither a stop acknowledgement nor
  // waiting for the next synthesis can move the original fade deadline.
  private endSpeakerPart(item: Playback, completed: boolean) {
    if (!item.announcement || item.speakingSince === undefined) return;
    this.playbackRevision++;
    const stoppedAt = this.deps.now();
    const elapsedMs = stoppedAt - item.speakingSince;
    const stoppedPart: NonNullable<SpeakerOverlayState["stoppedPart"]> = { ...speechPartId(item), completed };
    if (!completed) {
      Object.assign(stoppedPart, captionCutoff(elapsedMs, item.wordStartsMs, item.pcmStartsMs));
      if (item.wordStartsMs && item.job.holder && item.job.durationMs !== null) {
        // The job can be released immediately. Keep only the matching input
        // for this fade, never the WAV or the job's callbacks.
        const expire = () => { this.lateAlignment = undefined; };
        const ms = SPEAKER_HOLD_MS + SPEAKER_FADE_MS;
        const timer = this.deps.setTimer ? this.deps.setTimer(expire, ms) : setTimeout(expire, ms).unref();
        this.lateAlignment = { holder: item.job.holder, text: partText(item), starts: item.wordStartsMs,
          pcmStartsMs: item.pcmStartsMs, timingReceipt: item.timingReceipt, durationMs: item.job.durationMs, elapsedMs, timer };
      }
    }
    this.lastStop = { stoppedAt, stoppedPart };
    delete item.speakingSince;
  }

  stop(id = this.live?.id, outcome: "stopped" | "timed-out" = "stopped", cause?: SpeechStopCause) {
    const item = id && this.jobs.get(id);
    if (!item || item.job.state === "stopping") return;
    if (cause) item.cause ??= cause;
    if (!item.hold) return this.finish(item, outcome);
    this.endSpeakerPart(item, false);
    // The remaining parts of a long answer are never played: stop synthesizing them now.
    this.abandonNext(item);
    item.job.state = "stopping";
    item.onStop = outcome;
    this.confirm(item);
    this.deps.changed();
  }

  stopCard(id: string) {
    for (const { job } of this.items()) if (job.cardId === id) this.stop(job.id, "stopped", "card-closed");
  }

  event(id: string, instance: string | undefined, type: "started" | "ended" | "part-ended", outcome: "finished" | "stopped" | "failed" = "finished",
    capturePausePending = false, part?: number, physical?: {
      partEnded?: (pending: boolean) => number | undefined;
      started?: () => number | undefined;
      stopped?: PlaybackEnd;
      finished?: PlaybackEnd;
    }) {
    const item = this.jobs.get(id);
    if (!instance || item?.job.holder !== instance) return "not_holder";
    this.checkPlaybackDeadline(item);
    if (type === "ended") {
      // Finished means every part played: a multi-part job that ends early was not fully spoken.
      const early = outcome === "finished" && !!item.parts && item.part! < item.parts.length;
      if (outcome === "finished" && part !== undefined && part !== (item.part ?? 1)) return "wrong_part";
      // A physical finish must be final. A legacy listener can acknowledge
      // an early stop with just the current part number.
      if (early && physical?.finished) return "wrong_part";
      const terminal = item.onStop ?? (early ? "stopped" : outcome);
      const end = terminal === "finished" ? physical?.finished : terminal === "stopped" ? physical?.stopped : undefined;
      const pending = item.retryEnd?.pendingStart ??
        (!!end && item.job.state === "ready" && !capturePausePending && !!item.announcement?.valid());
      const released = this.finish(item, terminal, () => {
        const receipt = end?.(pending);
        if (receipt?.recoveredStartUs !== undefined) {
          // The listener did start the line; its start never reached the daemon, only this receipt did.
          this.markStarted(item, receipt.recoveredStartUs);
          // The daemon's clock says nothing about how long it played: only the receipt's two times do.
          const interval = (receipt.endedUs - receipt.recoveredStartUs) / 1000;
          item.recoveredMs = interval >= 0 ? interval : null;
          item.announcement?.playbackStarted?.(id, receipt.recoveredStartUs);
        }
        return receipt?.endedUs;
      });
      if (!released && end) item.retryEnd = { pendingStart: pending };
      return released ? "accepted" : "hold_unavailable";
    }
    if (item.job.state === "stopping") return "stopping";
    if (type === "part-ended") {
      if (capturePausePending && item.announcement?.conversation) return "capture_active";
      return this.partEnded(item, part, physical?.partEnded);
    }
    // A retry acknowledges the original start, even if the admission window has since closed.
    if (item.job.state === "speaking") return "accepted";
    if (this.stopIfConversationExpired(item)) return "stopping";
    if (capturePausePending) return "capture_active";
    if (item.announcement?.checkHandoff && item.wav && !item.delivered) return "audio_unfetched";
    if (item.job.state === "ready") {
      const startedUs = physical?.started?.();
      // A cancelled start may reach us once the next part is ready.
      if (physical?.started && startedUs === undefined) return "wrong_part";
      item.delivered = true;
      this.recordStart(item, startedUs);
      this.armPlayback(item, item.job.durationMs === null ? VOICE_SPEECH_SYSTEM_LIMIT_MS : item.job.durationMs + VOICE_SPEECH_END_MARGIN_MS);
      this.deps.changed();
    }
    return "accepted";
  }

  /** The listener's first start for the part playing now, whether it arrived as a start or in the end receipt that recovered it. */
  private markStarted(item: Playback, recoveredStartUs?: number) {
    if (item.startedAt !== undefined) return;
    item.startedAt = this.deps.now();
    this.logSpeech("started", item, recoveredStartUs);
  }

  private recordStart(item: Playback, startedUs?: number) {
    item.job.state = "speaking";
    this.markStarted(item);
    if (item.announcement) {
      this.playbackRevision++;
      this.clearAlignment();
      this.lastStop = undefined;
      item.speakingSince = this.deps.now();
      item.announcement.playbackStarted?.(item.job.id, startedUs);
    }
  }

  /**
   * A part other than the last ended. The job keeps its hold: the next part plays when it is
   * ready, and the answer ends here (outcome `stopped`) if it failed or ran late, or if another
   * line is waiting for the speaker.
   */
  private partEnded(item: Playback, part: number | undefined, carryCapture?: (pending: boolean) => number | undefined) {
    if (item.awaitingNext || !item.parts || part === undefined || part !== item.part || part >= item.parts.length) return "wrong_part";
    const pending = item.job.state === "ready";
    if (pending && (!carryCapture || !item.announcement?.valid())) return "wrong_part";
    if (!pending && item.job.state !== "speaking") return "wrong_part";
    const startedUs = carryCapture?.(pending);
    if (carryCapture && startedUs === undefined) return "wrong_part";
    if (pending) this.recordStart(item, startedUs);
    this.endSpeakerPart(item, true);
    this.clear(item);
    delete item.playBy;
    if (item.endAfterPart || (item.next && "failed" in item.next)) {
      this.stop(item.job.id, "stopped", item.endAfterPart ? "yielded-to-next-line" : "next-part-failed");
      return "accepted";
    }
    if (item.next && "audio" in item.next) this.advance(item);
    else {
      item.awaitingNext = true;
      this.deps.changed();
    }
    return "accepted";
  }

  private finish(item: Playback, state: "stopped" | "timed-out" | "failed" | "finished", terminalTime?: () => number | undefined) {
    this.endSpeakerPart(item, state === "finished");
    if (item.confirmBy !== undefined && this.deps.now() >= item.confirmBy) {
      if (!this.extendConfirmForStall(item)) this.missedConfirmation(item);
    }
    const wasFirst = item.job === this.live;
    if (item.hold && !this.releaseHold(item.hold)) {
      item.job.state = "stopping";
      item.onStop = state;
      this.confirm(item);
      this.deps.changed();
      return false;
    }
    this.clear(item);
    if (item.synthesis) {
      item.synthesis.abort();
      delete item.synthesis;
      try { this.synth.stop(); } catch { /* The request is aborted even if backend cleanup fails. */ }
    }
    this.abandonNext(item);
    item.job.state = state;
    this.jobs.delete(item.job.id);
    if (this.jobs.size === 0) this.stopStallMonitor();
    if (item.handoff) {
      const monotonic = this.deps.now();
      const ended = (this.deps.wallNow ?? Date.now)();
      this.pruneHistory(monotonic);
      this.history.push({ ...playbackInterval(item.handoff, ended, monotonic), job: item.job.id });
      if (!this.held) this.unknown = false;
    }
    if (item.job.purpose === "audition") this.lastAudition = { id: item.job.id, state };
    const terminalAt = terminalTime?.();
    // After the terminal receipt, which can carry a start the daemon was never told of, so `heard` is right.
    this.logPlayback(item, state);
    this.settle(item, item.dropped ? "dropped" : state, terminalAt);
    this.deps.changed();
    const next = this.jobs.values().next().value;
    if (wasFirst && this.enabled && !this.held && next?.job.state === "preparing" && !next.started) void this.prepare(next);
    return true;
  }

  /**
   * Diagnostic line when neural synthesis fails or times out (and whether a retry will follow).
   * Records counts, timings, speed, part index/count and failure reason only: never spoken words.
   */
  private logSynthesisFailure(
    item: Playback,
    info: {
      part: number;
      parts: number;
      text: string;
      speed: number;
      attempt: number;
      reason: "timeout" | "error";
      elapsedMs: number;
      limitMs: number;
      willRetry: boolean;
    },
  ) {
    const { job, announcement } = item;
    const fields = [
      `purpose=${job.purpose}`, `part=${info.part}/${info.parts}`, `attempt=${info.attempt}`,
      `reason=${info.reason}`, `retrying=${info.willRetry ? "yes" : "no"}`,
      `elapsedMs=${info.elapsedMs}`, `limitMs=${info.limitMs}`,
      `textChars=${info.text.length}`, `words=${spokenWords(info.text)}`, `speed=${info.speed}`,
      `voice=${job.voice?.id ?? "-"}`,
      ...(announcement ? [`kind=${announcement.kind ?? "-"}`, `speaker=${announcement.speaker}`] : []),
      `job=${job.id}`,
    ];
    console.warn(`[voice] speech synthesis ${fields.join(" ")}`);
  }

  /**
   * One line when a line is handed to the listener (`handed`) and one when the listener first reports it
   * started (`started`), each written at that moment, so a daemon that exits in between, or before the line
   * ends, still leaves the evidence of how far it got. Both share `job` with the open and outcome lines. They
   * record what the daemon did and what the listener reported, never which words were audible. Counts and
   * identifiers only.
   */
  private logSpeech(event: "handed" | "started", item: Playback, recoveredStartUs?: number) {
    const { job, announcement } = item;
    // A recovered start is logged when the end receipt arrives, which can be after the call cleared, so `call`
    // there says what the daemon saw at the receipt, not at the start. The receipt's own start time is kept.
    const call = this.deps.callDetected?.() ? "yes" : "no";
    const callField = recoveredStartUs === undefined ? `call=${call}` : `recovered=yes startUs=${recoveredStartUs} callAtReceipt=${call}`;
    const fields = [
      `purpose=${job.purpose}`, `part=${item.part ?? 1}/${item.parts?.length ?? 1}`, `voice=${job.voice?.id ?? "-"}`,
      `durationMs=${job.durationMs === null ? "-" : Math.round(job.durationMs)}`,
      `textChars=${job.text.length}`, `nameChars=${item.callSign?.length ?? 0}`,
      ...(announcement ? [`kind=${announcement.kind ?? "-"}`, `speaker=${announcement.speaker}`] : []),
      callField, `job=${job.id}`,
    ];
    console.warn(`[voice] speech ${event} ${fields.join(" ")}`);
  }

  /**
   * One line per line that ends, so a name cut off after its first word shows as `heard=yes` with
   * a `sinceStartMs` short of `durationMs` and a `cause`. `sinceStartMs` is daemon time from the listener's
   * first started report to this line being finalized, not audio time (see docs/voice.md). Only counts and identifiers: never the words, the name or a title.
   */
  private logPlayback(item: Playback, state: string) {
    const { job, announcement } = item;
    const at = this.deps.now();
    const fields = [
      `purpose=${job.purpose}`, `outcome=${item.dropped ? "dropped" : state}`, `cause=${item.cause ?? "-"}`,
      `handedOff=${item.handoff ? "yes" : "no"}`, `heard=${item.startedAt === undefined ? "no" : "yes"}`,
      `sinceStartMs=${item.recoveredMs !== undefined ? item.recoveredMs === null ? "-" : Math.round(item.recoveredMs)
        : item.startedAt === undefined ? 0 : Math.max(0, Math.round(at - item.startedAt))}`,
      `durationMs=${job.durationMs === null ? "-" : Math.round(job.durationMs)}`,
      `textChars=${job.text.length}`, `nameChars=${item.callSign?.length ?? 0}`,
      `part=${item.part ?? 1}/${item.parts?.length ?? 1}`, `voice=${job.voice?.id ?? "-"}`,
      ...(announcement ? [`kind=${announcement.kind ?? "-"}`, `speaker=${announcement.speaker}`] : []),
      `call=${this.deps.callDetected?.() ? "yes" : "no"}`, `job=${job.id}`,
    ];
    console.warn(`[voice] speech playback ${fields.join(" ")}`);
  }

  private settle(item: Playback, outcome: AnnouncementOutcome, atUs?: number) {
    if (!item.announcement?.settled || item.settled) return;
    item.settled = true;
    try { item.announcement.settled(outcome, atUs); } catch { /* A producer's bookkeeping cannot break playback. */ }
  }

  private resetStallMonitor() {
    if (this.deps.eventLoopStallMs || this.deps.setTimer) return;
    if (!this.loopDelay) this.loopDelay = monitorEventLoopDelay({ resolution: 20 });
    if (!this.loopDelayEnabled) {
      this.loopDelay.enable();
      this.loopDelayEnabled = true;
    }
    this.loopDelay.reset();
    this.peakBeatGapMs = 0;
    // Measure real event-loop stall time with process.hrtime.bigint() (same OS monotonic clock as
    // monitorEventLoopDelay) so logical performance.now() mocks cannot synthesize fake stalls.
    this.lastLoopBeatNs = process.hrtime.bigint();
    if (!this.stallBeatTimer) {
      this.stallBeatTimer = setInterval(() => {
        const nowNs = process.hrtime.bigint();
        if (this.lastLoopBeatNs !== undefined) {
          const gapMs = Number(nowNs - this.lastLoopBeatNs) / 1e6 - STALL_PROBE_INTERVAL_MS;
          this.peakBeatGapMs = Math.max(this.peakBeatGapMs, Math.max(0, gapMs));
        }
        this.lastLoopBeatNs = nowNs;
      }, STALL_PROBE_INTERVAL_MS);
      this.stallBeatTimer.unref();
    }
  }

  private stopStallMonitor() {
    if (this.loopDelay && this.loopDelayEnabled) {
      this.loopDelay.disable();
      this.loopDelayEnabled = false;
    }
    if (this.stallBeatTimer) {
      clearInterval(this.stallBeatTimer);
      this.stallBeatTimer = undefined;
    }
    this.lastLoopBeatNs = undefined;
    this.peakBeatGapMs = 0;
  }

  private observedStallMs(expectedAt?: number) {
    const inFlightStall = this.lastLoopBeatNs === undefined
      ? 0
      : Math.max(0, Number(process.hrtime.bigint() - this.lastLoopBeatNs) / 1e6 - STALL_PROBE_INTERVAL_MS);
    const loopStall = this.deps.eventLoopStallMs
      ? this.deps.eventLoopStallMs()
      : Math.max(
          this.loopDelayEnabled && this.loopDelay ? this.loopDelay.max / 1e6 : 0,
          this.peakBeatGapMs,
          inFlightStall,
        );
    const overshoot = expectedAt === undefined ? 0 : Math.max(0, this.deps.now() - expectedAt);
    return Math.max(loopStall, overshoot);
  }

  private extendPlaybackForStall(item: Playback, expectedAt?: number): boolean {
    if (item.playStallExtended || item.job.state === "stopping" || !this.jobs.has(item.job.id)) return false;
    const stallMs = this.observedStallMs(expectedAt);
    if (stallMs < VOICE_SPEECH_STALL_THRESHOLD_MS) return false;
    item.playStallExtended = true;
    item.playBy = this.deps.now() + VOICE_SPEECH_STALL_GRACE_MS;
    this.resetStallMonitor();
    console.warn(
      `[voice] speech deadline extended phase=${item.job.state} lagMs=${Math.round(stallMs)} ` +
      `graceMs=${VOICE_SPEECH_STALL_GRACE_MS} part=${item.part ?? 1}/${item.parts?.length ?? 1} job=${item.job.id}`,
    );
    this.arm(item, VOICE_SPEECH_STALL_GRACE_MS, () => this.stop(item.job.id, "timed-out"));
    return true;
  }

  private extendConfirmForStall(item: Playback, expectedAt?: number): boolean {
    if (item.confirmStallExtended || item.unanswered || !this.jobs.has(item.job.id)) return false;
    const stallMs = this.observedStallMs(expectedAt);
    if (stallMs < VOICE_SPEECH_STALL_THRESHOLD_MS) return false;
    item.confirmStallExtended = true;
    item.confirmBy = this.deps.now() + VOICE_SPEECH_STALL_GRACE_MS;
    this.resetStallMonitor();
    console.warn(
      `[voice] speech deadline extended phase=stopping lagMs=${Math.round(stallMs)} ` +
      `graceMs=${VOICE_SPEECH_STALL_GRACE_MS} part=${item.part ?? 1}/${item.parts?.length ?? 1} job=${item.job.id}`,
    );
    if (this.enabled) this.arm(item, VOICE_SPEECH_STALL_GRACE_MS, () => this.missedConfirmation(item));
    return true;
  }

  private confirm(item: Playback) {
    if (item.confirmBy === undefined) {
      item.confirmBy = this.deps.now() + VOICE_SPEECH_CONFIRM_LIMIT_MS;
      item.confirmStallExtended = false;
    }
    if (!this.enabled) return;
    const remaining = item.confirmBy - this.deps.now();
    if (remaining <= 0) {
      if (!this.extendConfirmForStall(item)) this.missedConfirmation(item);
    } else {
      this.resetStallMonitor();
      const expectedAt = item.confirmBy;
      this.arm(item, remaining, () => {
        if (!this.extendConfirmForStall(item, expectedAt)) this.missedConfirmation(item);
      });
    }
  }
  private missedConfirmation(item: Playback) {
    if (item.unanswered) return;
    item.unanswered = true;
    for (const queued of this.items()) if (!queued.hold) this.finish(queued, "failed");
    this.deps.changed();
  }
  private arm(item: Playback, ms: number, fn: () => void) {
    this.clear(item);
    item.timer = this.deps.setTimer ? this.deps.setTimer(fn, ms) : setTimeout(fn, ms).unref();
  }
  private armPlayback(item: Playback, ms: number) {
    item.playBy = this.deps.now() + ms;
    item.playStallExtended = false;
    this.resetStallMonitor();
    const expectedAt = item.playBy;
    this.arm(item, ms, () => {
      if (!this.extendPlaybackForStall(item, expectedAt)) this.stop(item.job.id, "timed-out");
    });
  }
  private checkPlaybackDeadline(item: Playback) {
    if (item.playBy !== undefined && item.job.state !== "stopping" && this.deps.now() >= item.playBy) {
      if (this.extendPlaybackForStall(item)) return;
      this.stop(item.job.id, "timed-out");
    }
  }
  private clear(item: Playback) {
    if (item.timer !== undefined) (this.deps.clearTimer ?? clearTimeout)(item.timer as ReturnType<typeof setTimeout>);
    delete item.timer;
  }
  dispose() {
    this.clearAlignment();
    this.stopStallMonitor();
    for (const item of this.items()) {
      this.clear(item);
      item.synthesis?.abort();
      this.abandonNext(item);
      this.settle(item, item.hold ? "stopped" : "dropped");
    }
    this.jobs.clear();
    this.synth.stop();
  }
}
