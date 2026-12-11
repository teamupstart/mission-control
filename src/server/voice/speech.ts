import { randomUUID } from "node:crypto";
import { VOICE_SPEECH_STOP_UNCONFIRMED, type VoiceCapability } from "@shared/voice.ts";
import {
  VOICE_SPEECH_CONFIRM_LIMIT_MS, VOICE_SPEECH_END_MARGIN_MS, VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SPEECH_START_LIMIT_MS,
  VOICE_SPEECH_SYSTEM_LIMIT_MS, type SpeakDirective, type VoiceSpeechJob, type VoiceSpeechState, type VoiceSpeechVoice,
} from "@shared/voice-speech.ts";
import { verifySupervisorReport, type SupervisorReportState } from "./supervisor-auth.ts";
import { announcementName, SpeechHolds, SUPERVISOR_DIRECTORY, type Hold } from "./speech-holds.ts";
import type { AnnouncementClaims } from "./announcement-claims.ts";
import { boundedSpokenLine, withCallSign } from "@shared/voice-announcements.ts";
import type { HeldLineKind } from "@shared/voice-call-holds.ts";

export interface VoiceSynthesizer {
  synthesize(text: string, voice: VoiceSpeechVoice, signal?: AbortSignal): Promise<{ wav: Uint8Array<ArrayBuffer>; durationMs: number }>;
  warm(): void;
  stop(): void;
}
const unavailable: VoiceSynthesizer = {
  async synthesize() { throw new Error("No speech model is ready."); }, warm() {}, stop() {},
};

interface SpeechDeps {
  directory: string;
  /** Monotonic milliseconds for deadlines and retention. Listener timestamps use wallNow. */
  now(): number;
  wallNow?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
  /** Where a job can play now. An announcement names its own voice; null when it cannot be heard. */
  target(purpose: VoiceSpeechJob["purpose"], voice?: VoiceSpeechVoice): { instance: string; voice: VoiceSpeechVoice } | null;
  changed(): void;
  synthesizer?: VoiceSynthesizer;
  /** The at-most-once owner for announcements. Without it no announcement is admitted. */
  claims?: Pick<AnnouncementClaims, "admit" | "handOff">;
  /**
   * True while announcements must wait rather than start, such as while the talk key is held.
   * A waiting announcement keeps its place and starts at `resume()`, if it is still valid.
   */
  holdAnnouncements?(): boolean;
  /**
   * Dictation the listener has not posted yet: whether any is open (an open hold, or a released one
   * still decoding or posting), how many captures hold it, and the released holds the daemon still
   * accepts. Every spoken line waits while `open` holds and starts at `resume()`, so playback can
   * never cut off a message being dictated.
   */
  dictation?(): { open: boolean; openCount: number; draining: number; countdown?: boolean };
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
  /** The speaker's display name, for the held list when the roster knows no call sign for it. */
  speakerName?: string;
  /**
   * What the line is, as the held list's chip shows it when a call holds it. Required: every line
   * can be held, and a question waiting on the operator must not read as a plain reply.
   */
  kind: HeldLineKind;
  /** This job plays a line the held list keeps. A call that starts retires it unread, never holds it again. */
  heldLineId?: string;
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
   * Words the manager appends after the rendered line passed the budget, like the call sign is
   * added before it: where the rest of the reply is ("More is in your inbox."). Never counted
   * against the speaker's own words, and null for none. Must answer the same way for one line.
   */
  tail?(): string | null;
  /** Check ownership before handoff and before serving the first audio fetch. Pending withholds audio. */
  checkHandoff?(): boolean | "pending";
  /** Told once the handoff is recorded, so the producer can freeze what was said. */
  handedOff?(): void;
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
  settled?(outcome: AnnouncementOutcome): void;
}

/** How an admitted announcement ended. See `AnnouncementJob.settled`. */
export type AnnouncementOutcome = "finished" | "stopped" | "failed" | "timed-out" | "dropped";

/**
 * The line an announcement speaks: the producer's rendered line within the shared budget, then
 * the call sign before it and its tail after it. Null when the rendered line is over budget. The
 * budget is checked before the name and the tail are added, so neither counts against the
 * speaker's own words.
 */
function spokenLine(announcement: AnnouncementJob, callSign: string | null): string | null {
  const line = boundedSpokenLine(announcement.render());
  if (line === null) return null;
  const tail = announcement.tail?.()?.trim();
  return withCallSign(line, callSign) + (tail ? " " + tail : "");
}

interface HandoffClock {
  wall: number;
  monotonic: number;
  recovered: boolean;
}

interface Playback {
  job: VoiceSpeechJob;
  handoff?: HandoffClock;
  playBy?: number;
  hold?: Hold;
  wav?: Uint8Array<ArrayBuffer>;
  timer?: unknown;
  synthesis?: AbortController;
  unanswered?: boolean;
  confirmBy?: number;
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
  /** A call already offered this announcement to the held list (`holdAnnouncementsForCall`). */
  callHeld?: boolean;
}

const MAX_PENDING_JOBS = 2;
/** Background lines waiting behind the active one. The oldest is dropped first under pressure. */
const MAX_PENDING_ANNOUNCEMENTS = 3;
/** Synthesis attempts for one announcement: a transient failure retries once, before handoff only. */
const ANNOUNCEMENT_ATTEMPTS = 2;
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

export class VoiceSpeechManager {
  readonly announced = new Set<string>();
  lastAudition: VoiceSpeechState["lastAudition"] = null;
  private readonly ledger: SpeechHolds;
  private readonly jobs = new Map<string, Playback>();
  private readonly history: ReturnType<typeof playbackInterval>[] = [];
  private discardedThrough = -Infinity;
  private awaitingRestartGrant: boolean;
  private unknown = false;
  private enabled = true;
  private readonly synth: VoiceSynthesizer;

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
  /** Disable new playback and timers while the holder finishes the stop handshake. */
  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.stopAll();
      for (const item of this.items()) this.clear(item);
      this.synth.stop();
    } else if (this.held) {
      for (const item of this.items()) if (!item.unanswered) this.confirm(item);
    }
  }

  get directiveKey() { return this.items().filter(i => i.hold).map(i => i.job.id + i.job.state).join(","); }
  stopAll(purpose?: VoiceSpeechJob["purpose"]) {
    for (const { job } of this.items().reverse()) if (!purpose || job.purpose === purpose) this.stop(job.id);
  }
  get held() { return this.items().some(i => i.hold); }
  /**
   * The talk key went down while a line holds the speaker: stop that line, through the listener's
   * stop handshake, so the microphone can open for the press. Lines still waiting keep their place.
   * Returns whether any line held the speaker.
   */
  interruptForPress(): boolean {
    const holding = this.items().filter(item => item.hold);
    for (const { job } of holding) this.stop(job.id);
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
  captureConflict(time: number, grantTime?: number): "while-speaking" | "stale" | null {
    const monotonic = this.deps.now();
    const wall = (this.deps.wallNow ?? Date.now)();
    this.pruneHistory(monotonic);
    if (this.items().some(i => i.handoff && time >= playbackInterval(i.handoff, wall, monotonic).from)) return "while-speaking";
    // At millisecond precision the first captured frame and the playback confirmation
    // can share a timestamp. Only a valid capture grant issued at that boundary counts.
    // A capture granted after a line ended opened its microphone after that line stopped, so none of
    // its audio is the line, even when clock skew dates its first frame a moment earlier.
    if (this.history.some(h => (h.ambiguous || grantTime === undefined || grantTime < h.until) && time >= h.from &&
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
    return { id: job.id, kind: "audio", durationMs: job.durationMs! };
  }

  audio(id: string, instance?: string) {
    const item = this.jobs.get(id);
    if (!instance || item?.job.holder !== instance) return;
    this.checkPlaybackDeadline(item);
    if (item.job.state === "stopping") return;
    if (item.wav && !item.delivered) {
      const ready = item.announcement?.checkHandoff?.();
      if (ready === false) this.stop(id);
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
    this.jobs.set(job.id, { job, announcement });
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

  /** Recheck every announcement after a policy change: drop what is no longer eligible. */
  revalidate() {
    for (const item of this.items()) {
      const announcement = item.announcement;
      if (!announcement || item.job.state === "stopping") continue;
      announcement.refreshPolicy?.();
      // Handed-off audio cannot be rebuilt: stop it if its words no longer match policy.
      const stale = item.hold && spokenLine(announcement, item.callSign ?? null) !== item.job.text;
      if (!announcement.valid(item.delivered) || stale) {
        // Once handed off, the listener may be playing it: that is a stop, not a drop.
        if (!item.hold) item.dropped = true;
        this.stop(item.job.id);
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
    for (const item of this.items()) {
      const announcement = item.announcement;
      // A stop below can publish, and that publication holds lines too: each is offered once.
      if (!announcement || item.callHeld || !this.jobs.has(item.job.id) || item.job.state === "stopping") continue;
      item.callHeld = true;
      // A Reply's Play is the operator's own replay of a stored line: stopped, never held again.
      if (!announcement.heldLineId && item.job.purpose === "announcement") hold(announcement, !!item.delivered);
      if (!item.hold) item.dropped = true;
      this.stop(item.job.id);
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
      this.stop(item.job.id);
    }
    return true;
  }

  /** Whether open dictation holds this line back, noting when it first did. */
  private awaitDictation(item: Playback): boolean {
    if (!this.deps.dictation?.().open) return false;
    item.dictationWaitFrom ??= this.deps.now();
    return true;
  }

  /** Start the first waiting line once nothing holds playback back (a released talk key). */
  resume() {
    const first = this.jobs.values().next().value;
    if (this.enabled && !this.held && first && !first.started && first.job.state === "preparing") void this.prepare(first);
  }

  private async prepare(item: Playback) {
    const job = item.job;
    item.started = true;
    const announcement = item.announcement;
    announcement?.refreshPolicy?.();
    if (announcement && !announcement.valid()) return this.finish(item, "stopped");
    if ((announcement && this.deps.holdAnnouncements?.()) || this.awaitDictation(item)) {
      // Not started: it keeps its claim and its place, and `resume` tries again on release.
      item.started = false;
      return;
    }
    const target = this.deps.target(job.purpose, announcement?.voice);
    if (!target || (announcement && !announcement.valid())) return this.finish(item, announcement ? "stopped" : "failed");
    job.voice = target.voice;
    const deadline = this.deps.now() + VOICE_SPEECH_PREPARE_LIMIT_MS;
    if (target.voice.engine === "neural") {
      this.deps.changed();
      if (!this.jobs.has(job.id)) return;
      const expire = () => this.finish(item, "failed");
      this.arm(item, VOICE_SPEECH_PREPARE_LIMIT_MS, expire);
      for (let attempt = 1; ; attempt++) {
        if (announcement) {
          // The shared budget, for every producer: an over-budget line is dropped, never cropped.
          // The call sign is this one choke point's too, so every producer's line carries it.
          item.callSign = this.callSign(announcement);
          const line = spokenLine(announcement, item.callSign);
          if (line === null) return this.finish(item, "stopped");
          job.text = line;
        }
        item.synthesis = new AbortController();
        try {
          const audio = await this.synth.synthesize(job.text, target.voice, item.synthesis.signal);
          if (!this.jobs.has(job.id)) return;
          if (this.deps.now() >= deadline) return expire();
          delete item.synthesis;
          announcement?.refreshPolicy?.();
          // A policy change during synthesis (private mode, a newer title) rebuilds the line once.
          if (announcement && announcement.valid() && spokenLine(announcement, this.callSign(announcement)) !== job.text && attempt < ANNOUNCEMENT_ATTEMPTS) continue;
          item.wav = audio.wav;
          job.durationMs = audio.durationMs;
          break;
        } catch {
          delete item.synthesis;
          if (!this.jobs.has(job.id)) return;
          // Nothing has reached a listener yet, so a fresh announcement may try once more.
          if (announcement && attempt < ANNOUNCEMENT_ATTEMPTS && announcement.valid() && this.deps.now() < deadline) continue;
          this.finish(item, "failed");
          return;
        }
      }
    }
    this.handOff(item, deadline);
  }

  private handOff(item: Playback, deadline: number) {
    const { job, announcement } = item;
    if (this.deps.now() >= deadline) return this.finish(item, "failed");
    if ((announcement && this.deps.holdAnnouncements?.()) || this.awaitDictation(item)) {
      // The talk key went down, or dictation opened, during synthesis. Nothing was handed off: wait
      // for `resume`, which prepares again (the synthesizer's cache makes that cheap) and rechecks every policy.
      this.clear(item);
      delete item.wav;
      job.durationMs = null;
      item.started = false;
      return;
    }
    const current = this.deps.target(job.purpose, announcement?.voice);
    if (!current || !this.announced.has(current.instance) || current.voice.engine !== job.voice?.engine ||
        current.voice.id !== job.voice.id) return this.finish(item, "failed");
    if (announcement) {
      announcement.refreshPolicy?.();
      if (!announcement.valid() || spokenLine(announcement, item.callSign ?? null) !== job.text) return this.finish(item, "stopped");
      const ready = announcement.checkHandoff?.();
      if (ready === "pending") {
        // Continue at the next page without synthesizing again or extending the preparation deadline.
        this.arm(item, Math.min(100, deadline - this.deps.now()), () => this.handOff(item, deadline));
        return;
      }
      if (ready === false || (job.purpose === "announcement" && !this.deps.claims?.handOff(announcement.eventKey))) {
        return this.finish(item, "stopped");
      }
      announcement.handedOff?.();
    }
    item.hold = { jobId: job.id, instance: current.instance, purpose: job.purpose };
    if (!this.save()) {
      delete item.hold;
      return this.finish(item, "failed");
    }
    job.holder = current.instance;
    const dictation = this.deps.dictation?.();
    if (item.dictationWaitFrom !== undefined || dictation?.openCount) {
      // Never the words: only how long the line waited and what dictation was still open.
      console.warn(`[voice] speech handoff waited for dictation purpose=${job.purpose} ` +
        `waitedMs=${item.dictationWaitFrom === undefined ? 0 : this.deps.now() - item.dictationWaitFrom} ` +
        `dictationOpen=${dictation?.openCount ?? 0} draining=${dictation?.draining ?? 0}` +
        (dictation?.countdown ? " countdown=true" : "") +
        (dictation?.openCount ? " waitExpired=true" : ""));
    }
    item.handoff = this.handoffClock(false);
    job.state = "ready";
    this.armPlayback(item, VOICE_SPEECH_START_LIMIT_MS);
    this.deps.changed();
  }

  stop(id = this.live?.id, outcome: "stopped" | "timed-out" = "stopped") {
    const item = id && this.jobs.get(id);
    if (!item || item.job.state === "stopping") return;
    if (!item.hold) return this.finish(item, outcome);
    item.job.state = "stopping";
    item.onStop = outcome;
    this.confirm(item);
    this.deps.changed();
  }

  stopCard(id: string) {
    for (const { job } of this.items()) if (job.cardId === id) this.stop(job.id);
  }

  event(id: string, instance: string | undefined, type: "started" | "ended", outcome: "finished" | "stopped" | "failed" = "finished",
    capturePausePending = false) {
    const item = this.jobs.get(id);
    if (!instance || item?.job.holder !== instance) return "not_holder";
    this.checkPlaybackDeadline(item);
    if (type === "ended") return this.finish(item, item.onStop ?? outcome) ? "accepted" : "hold_unavailable";
    if (item.job.state === "stopping") return "stopping";
    if (capturePausePending) return "capture_active";
    if (item.announcement?.checkHandoff && item.wav && !item.delivered) return "audio_unfetched";
    item.delivered = true;
    if (item.job.state === "ready") {
      item.job.state = "speaking";
      this.armPlayback(item, item.job.durationMs === null ? VOICE_SPEECH_SYSTEM_LIMIT_MS : item.job.durationMs + VOICE_SPEECH_END_MARGIN_MS);
      this.deps.changed();
    }
    return "accepted";
  }

  private finish(item: Playback, state: "stopped" | "timed-out" | "failed" | "finished") {
    if (item.confirmBy !== undefined && this.deps.now() >= item.confirmBy) this.missedConfirmation(item);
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
    item.job.state = state;
    this.jobs.delete(item.job.id);
    if (item.handoff) {
      const monotonic = this.deps.now();
      const ended = (this.deps.wallNow ?? Date.now)();
      this.pruneHistory(monotonic);
      this.history.push(playbackInterval(item.handoff, ended, monotonic));
      if (!this.held) this.unknown = false;
    }
    if (item.job.purpose === "audition") this.lastAudition = { id: item.job.id, state };
    this.settle(item, item.dropped ? "dropped" : state);
    this.deps.changed();
    const next = this.jobs.values().next().value;
    if (wasFirst && this.enabled && !this.held && next?.job.state === "preparing" && !next.started) void this.prepare(next);
    return true;
  }

  private settle(item: Playback, outcome: AnnouncementOutcome) {
    if (!item.announcement?.settled || item.settled) return;
    item.settled = true;
    try { item.announcement.settled(outcome); } catch { /* A producer's bookkeeping cannot break playback. */ }
  }

  private confirm(item: Playback) {
    item.confirmBy ??= this.deps.now() + VOICE_SPEECH_CONFIRM_LIMIT_MS;
    if (!this.enabled) return;
    const remaining = item.confirmBy - this.deps.now();
    if (remaining <= 0) this.missedConfirmation(item);
    else this.arm(item, remaining, () => this.missedConfirmation(item));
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
    this.arm(item, ms, () => this.stop(item.job.id, "timed-out"));
  }
  private checkPlaybackDeadline(item: Playback) {
    if (item.playBy !== undefined && item.job.state !== "stopping" && this.deps.now() >= item.playBy) {
      this.stop(item.job.id, "timed-out");
    }
  }
  private clear(item: Playback) {
    if (item.timer !== undefined) (this.deps.clearTimer ?? clearTimeout)(item.timer as ReturnType<typeof setTimeout>);
    delete item.timer;
  }
  dispose() {
    for (const item of this.items()) {
      this.clear(item);
      item.synthesis?.abort();
      this.settle(item, item.hold ? "stopped" : "dropped");
    }
    this.jobs.clear();
    this.synth.stop();
  }
}
