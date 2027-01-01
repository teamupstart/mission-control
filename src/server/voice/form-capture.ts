import { randomUUID } from "node:crypto";
import { VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS, type VoiceFormActivity, type VoiceFormCheck, type VoiceFormCoverage } from "@shared/voice.ts";

export type FormCaptureUpdate = {
  id: string;
  onsetUs: number | undefined;
  atUs: number;
  sequence: number;
  held: boolean;
  releaseVerified: boolean;
  capability: "activity" | "final-only";
  phase: VoiceFormActivity["phase"] | "final";
  speech: "speaking" | "paused" | "ended";
  text?: string;
  /** Whether the words so far had the wake word, which `text` leaves out. Absent when none is needed. */
  wake?: FormWake;
  replacement: boolean;
};

export type FormWake = "heard" | "none";

export type FormCaptureSubscriber = (update: FormCaptureUpdate) => boolean | void;
export type FormDeadlineResult = { kind: "confirmed"; captureIds: string[] } | { kind: "unavailable" };

const unavailable = { kind: "unavailable" } as const;
const MAX_CAPTURES = 64;
const MAX_CHECKS = 4;
const CAPTURE_TIMEOUT_MS = 310_000;

function replacesWords(before: string | undefined, after: string | undefined): boolean {
  return before !== undefined && after !== undefined && before !== after &&
    !(after.startsWith(before) && /\s/u.test(after.charAt(before.length)));
}

type Capture = {
  revision?: string;
  owner: string;
  openedUs: number;
  update: FormCaptureUpdate;
  boundaryUs: number;
  speaking: boolean;
  wordsThroughUs?: number;
  wireSequence: number;
  retainUntilUs?: number;
  timer?: unknown;
  claimed?: boolean;
};
type Check = {
  owner: string;
  request: VoiceFormCheck;
  offered: boolean;
  captureIds: Set<string>;
  finish: (result: FormDeadlineResult) => void;
};

/** Private, bounded subscriber state. HTTP callers cannot subscribe or authorize a final. */
export class FormCaptures {
  private subscription?: { id: string; sinceUs: number; receive: FormCaptureSubscriber };
  private captures = new Map<string, Capture>();
  private checks = new Map<string, Check>();

  constructor(private readonly now: () => number, private readonly schedule: (fn: () => void, ms: number) => unknown,
    private readonly cancel: (timer: unknown) => void, private readonly changed: () => void) {}

  get active() { return this.subscription !== undefined; }
  get stream() { return this.subscription?.id; }

  subscribe(receive: FormCaptureSubscriber) {
    if (this.subscription) throw new Error("A form capture subscriber is already active.");
    const subscription = this.subscription = { id: randomUUID(), sinceUs: this.now(), receive };
    this.changed();
    return () => {
      if (this.subscription !== subscription) return;
      this.reset();
      this.changed();
    };
  }

  private emit(update: FormCaptureUpdate) {
    // A subscriber is optional. Its failure cannot interrupt an ordinary utterance.
    try { return this.subscription?.receive({ ...update }) === true; }
    catch { return false; }
  }

  private add(owner: string, revision: string | undefined, update: FormCaptureUpdate) {
    if (this.captures.size >= MAX_CAPTURES) {
      // Keep unseen retirements through the capture timeout, even if an
      // ordinary final arrives. A late start must not open that identity.
      const now = this.now();
      const terminal = [...this.captures.values()].find(({ update, retainUntilUs }) =>
        (update.phase === "final" || update.phase === "invalidated") && (retainUntilUs ?? 0) <= now);
      if (terminal) this.remove(terminal);
      else {
        this.reset();
        this.changed();
        return;
      }
    }
    const capture: Capture = { owner, revision, openedUs: update.atUs, update,
      boundaryUs: update.atUs, speaking: update.phase === "start", wireSequence: 0 };
    if (update.phase === "start") capture.timer = this.schedule(() => this.invalidate(capture), CAPTURE_TIMEOUT_MS);
    this.captures.set(update.id, capture);
    return capture;
  }

  private remove(capture: Capture) {
    if (capture.timer !== undefined) this.cancel(capture.timer);
    this.captures.delete(capture.update.id);
  }

  private invalidate(capture: Capture) {
    const { update } = capture;
    if (update.phase === "final" || update.phase === "invalidated") return;
    if (capture.timer !== undefined) this.cancel(capture.timer);
    capture.timer = undefined;
    capture.update = { ...update, phase: "invalidated", speech: "ended", text: undefined,
      sequence: update.sequence + 1, atUs: this.now(), replacement: false };
    for (const check of this.checks.values()) {
      if (check.captureIds.has(update.id)) check.finish(unavailable);
    }
    this.emit(capture.update);
  }

  report(owner: string, revision: string, id: string, held: boolean, sample: VoiceFormActivity, wake?: FormWake) {
    if (this.stream !== sample.stream || sample.atUs < sample.onsetUs || !this.subscription) return false;
    let capture = this.captures.get(id);
    if (sample.phase === "invalidated") {
      if (sample.onsetUs < this.subscription.sinceUs) return false;
      // A request may overtake its in-flight start. Remember the retirement
      // without publishing an event for a capture the subscriber never saw.
      if (!capture) {
        const now = this.now();
        const retired = this.add(owner, revision, { id, onsetUs: sample.onsetUs, atUs: now,
          sequence: 0, phase: "invalidated", speech: "ended", held, releaseVerified: false,
          capability: "activity", replacement: false });
        if (!retired) return false;
        retired.retainUntilUs = now + CAPTURE_TIMEOUT_MS * 1000;
        return true;
      }
      if (capture.update.phase === "final" || capture.update.phase === "invalidated") return true;
      if (sample.sequence <= capture.wireSequence) return false;
      this.invalidate(capture);
      return true;
    }
    if (!capture) {
      if (sample.phase !== "start" || sample.sequence !== 1 || sample.atUs !== sample.onsetUs ||
          sample.onsetUs < this.subscription.sinceUs) return false;
      capture = this.add(owner, revision, { id, onsetUs: sample.onsetUs, atUs: sample.atUs, sequence: 0,
        held, releaseVerified: false, capability: "activity", phase: "start", speech: "speaking", replacement: false });
      if (!capture) return false;
    }
    const previous = capture.update;
    // A final and its last tap reports can cross in flight. Acknowledge the
    // ordered tail without reopening the capture or poisoning later coverage.
    if (previous.phase === "final" && sample.sequence === capture.wireSequence + 1 &&
        (sample.phase === "pause" || sample.phase === "words")) {
      capture.wireSequence = sample.sequence;
      return true;
    }
    if (sample.sequence <= capture.wireSequence || previous.phase === "final" || previous.phase === "invalidated") return false;
    if (sample.sequence !== capture.wireSequence + 1) {
      this.invalidate(capture);
      return false;
    }
    if (sample.phase === "words" && sample.atUs <= (capture.wordsThroughUs ?? -1)) {
      capture.wireSequence = sample.sequence;
      return true;
    }
    if (sample.phase !== "words") {
      if (sample.atUs < capture.boundaryUs) return false;
      if (capture.wireSequence > 0 && (sample.phase === "start") === capture.speaking) return false;
      capture.speaking = sample.phase === "start";
      capture.boundaryUs = sample.atUs;
    } else capture.wordsThroughUs = sample.atUs;
    capture.wireSequence = sample.sequence;
    const text = sample.phase === "words" ? sample.text : previous.text;
    if (sample.phase === "words" && previous.text === text && previous.wake === wake) return true;
    capture.update = { ...previous, atUs: Math.max(sample.atUs, previous.atUs), sequence: previous.sequence + 1,
      phase: sample.phase, speech: capture.speaking ? "speaking" : "paused", text,
      ...(sample.phase === "words" && (wake || previous.wake) && { wake }),
      replacement: sample.phase === "words" && replacesWords(previous.text, text) };
    if (sample.phase === "start") {
      for (const check of this.checks.values()) {
        if (sample.atUs < check.request.deadlineUs && check.owner === owner && revision === check.request.revision) {
          check.captureIds.add(id);
        }
      }
    }
    this.emit(capture.update);
    return true;
  }

  final(owner: string, revision: string | undefined, id: string, onsetUs: number | undefined,
    text: string, held: boolean, activityCapable: boolean, wake?: FormWake) {
    if (!this.subscription) return false;
    const previous = this.captures.get(id);
    if (previous?.update.phase === "final") return previous.claimed === true;
    if (previous?.update.phase === "invalidated" && previous.update.sequence > 0) return false;
    const update: FormCaptureUpdate = { id, onsetUs, atUs: this.now(), text, ...(wake && { wake }),
      phase: "final", speech: "ended", sequence: (previous?.update.sequence ?? 0) + 1, held, releaseVerified: held,
      capability: activityCapable && previous && previous.update.sequence > 0 ? "activity" : "final-only",
      replacement: replacesWords(previous?.update.text, text) };
    const capture = previous ?? this.add(owner, revision, update);
    if (!capture) return false;
    if (capture.timer !== undefined) this.cancel(capture.timer);
    capture.timer = undefined;
    capture.update = update;
    capture.claimed = this.emit(update);
    capture.update = { ...update, text: undefined };
    return capture.claimed;
  }

  reconcile(owner: string | undefined, allowed: (revision: string | undefined, onsetUs: number | undefined) => boolean,
    checkRevision: string | undefined) {
    for (const capture of this.captures.values()) {
      if (capture.owner !== owner || !allowed(capture.revision, capture.update.onsetUs)) this.invalidate(capture);
    }
    for (const check of this.checks.values()) {
      if (check.owner !== owner || check.request.revision !== checkRevision) check.finish(unavailable);
    }
  }

  invalidateRevision(revision: string | undefined, onsetUs?: number) {
    if (!revision) return;
    for (const capture of this.captures.values()) {
      if (capture.revision === revision && (onsetUs === undefined || capture.update.onsetUs === onsetUs)) this.invalidate(capture);
    }
  }

  openCheck(owner: string, revision: string, deadlineUs: number, signal?: AbortSignal): Promise<FormDeadlineResult> {
    if (!this.subscription || signal?.aborted || this.checks.size >= MAX_CHECKS) return Promise.resolve(unavailable);
    const openedUs = this.now();
    if (!Number.isSafeInteger(deadlineUs) || deadlineUs < openedUs || deadlineUs - openedUs > 10_000_000) {
      return Promise.resolve(unavailable);
    }
    const request = { id: randomUUID(), revision, openedUs, deadlineUs };
    return new Promise(resolve => {
      const timer = this.schedule(() => finish(unavailable), Math.ceil((deadlineUs - openedUs) / 1000) + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS);
      const abort = () => finish(unavailable);
      const finish = (result: FormDeadlineResult) => {
        this.cancel(timer);
        signal?.removeEventListener("abort", abort);
        this.checks.delete(request.id);
        resolve(result);
      };
      const captureIds = new Set<string>();
      for (const [id, capture] of this.captures) {
        if (capture.owner === owner && capture.revision === revision && capture.openedUs < deadlineUs &&
            capture.update.phase !== "final" && capture.update.phase !== "invalidated") captureIds.add(id);
      }
      this.checks.set(request.id, { owner, request, offered: false, captureIds, finish });
      signal?.addEventListener("abort", abort, { once: true });
      this.changed();
    });
  }

  pending(owner: string | undefined, revision: string | undefined, offer: boolean) {
    for (const check of this.checks.values()) {
      if (!check.offered && check.owner === owner && check.request.revision === revision) {
        if (offer) check.offered = true;
        return check.request;
      }
    }
  }

  acknowledge(owner: string, current: string | undefined, report: VoiceFormCoverage) {
    const check = this.checks.get(report.id);
    if (!check?.offered || check.owner !== owner || report.stream !== this.stream) return false;
    const { revision, openedUs, deadlineUs } = check.request;
    if (report.revision !== revision || report.openedUs !== openedUs || report.deadlineUs !== deadlineUs) return false;
    const { coverage } = report;
    const now = this.now();
    if (now >= deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000) {
      check.finish(unavailable);
      return false;
    }
    if (coverage && (now < deadlineUs || coverage.fromUs > openedUs || coverage.throughUs < deadlineUs ||
        coverage.fromUs > coverage.throughUs || coverage.throughUs > now)) return false;
    check.finish(coverage && current === revision
      ? { kind: "confirmed", captureIds: [...check.captureIds] } : unavailable);
    return true;
  }

  reset() {
    for (const check of this.checks.values()) check.finish(unavailable);
    for (const capture of this.captures.values()) {
      this.invalidate(capture);
      this.remove(capture);
    }
    this.subscription = undefined;
  }
}
