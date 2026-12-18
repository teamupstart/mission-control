import { randomUUID } from "node:crypto";
import type { ConversationFinish, ConversationInterruption, ConversationPlayback } from "@shared/voice.ts";

export function speechCaptureKey(owner: string | undefined, revision: string | undefined, onsetUs: number): string {
  return JSON.stringify([owner, revision, onsetUs]);
}

interface Permit {
  job: string;
  part: number;
  grant: string;
  issuedUs: number;
  leadInUs?: number;
  fetchedUs?: number;
  // The next part may be offered while the last audible part is still the source of an onset.
  physical?: ConversationPlayback;
  firstCaptureUs?: number;
  canAdvance?: boolean;
}

interface Phrase {
  onsetUs: number;
  lastCheckUs: number;
  check?: AbortController;
  stoppedUs?: number;
  overlapJob?: string;
  startedUs?: number;
  expiry: NodeJS.Timeout;
}

/** A call owns one microphone. The ledger still requires every previous capture to pause
 * before a player can get this separate grant for a continuous playback job. Never restored on restart. */
export class ConversationCapture {
  private permit?: Permit;
  private tail?: { job: string; grant: string; startedUs: number; finishedUs: number };
  private throughUs = 0;
  private readonly phrases = new Map<number, Phrase>();

  constructor(readonly generation: string, readonly listener: string, readonly scope: string,
    private readonly expired: () => void = () => {}) {}

  dispose() {
    this.permit = undefined;
    this.tail = undefined;
    for (const onset of this.phrases.keys()) this.take(onset);
  }

  offer(job: string, part: number, now: number, leadInUs?: number) {
    const previous = this.permit;
    if (previous?.job === job && previous.canAdvance && part === previous.part + 1) {
      previous.part = part;
      previous.issuedUs = now;
      previous.fetchedUs = undefined;
      previous.canAdvance = false;
    }
    if (this.permit?.job !== job || this.permit.part !== part) {
      this.dispose();
      this.permit = { job, part, grant: randomUUID(), issuedUs: now, leadInUs };
    }
    const { grant } = this.permit;
    return { job, part, grant };
  }

  owns(job: string) { return this.permit?.job === job; }

  betweenParts() {
    if (!this.permit?.canAdvance) return;
    const { job, part, grant } = this.permit;
    return { job, part, grant };
  }

  fetched(job: string, part: number, now: number) {
    const permit = this.permit;
    if (permit?.job === job && permit.part === part) permit.fetchedUs ??= now;
  }

  partEnded(job: string, part: number, receipt?: { finished: ConversationFinish; now: number; pending: boolean }) {
    if (receipt && (receipt.finished.part !== part || !this.validFinish(receipt.finished, receipt.now))) return;
    const permit = receipt ? this.verifyPlayback(job, receipt.finished, receipt.now, receipt.pending) : this.permit;
    if (permit?.job !== job || permit.part !== part || permit.physical?.part !== part) return;
    permit.canAdvance = true;
    return permit.physical.startedUs;
  }

  private matches(job: string, event: ConversationPlayback) {
    const permit = this.permit;
    return permit?.job === job && permit.grant === event.grant && this.generation === event.generation ? permit : undefined;
  }

  start(job: string, event: ConversationPlayback, now: number) {
    const permit = this.matches(job, event);
    if (!permit || permit.part !== event.part || event.startedUs < permit.issuedUs || event.startedUs > now ||
        (permit.physical?.part === event.part && event.startedUs !== permit.physical.startedUs)) return false;
    // Only the listener that fetched the first part under this grant can carry
    // the tap's bounded lead-in across the first physical start.
    permit.firstCaptureUs ??= event.part === 1 && permit.fetchedUs !== undefined && permit.fetchedUs <= event.startedUs
      ? Math.max(permit.leadInUs ?? permit.issuedUs, event.startedUs - 500_000) : event.startedUs;
    permit.physical = event;
    return true;
  }

  private verifyPlayback(job: string, event: ConversationPlayback | undefined, now: number, recoverStart: boolean) {
    // A part or job completion can overtake the start POST. Only recover a physical
    // start after the current owner fetched this exact part under the same permit.
    const permit = event && this.matches(job, event);
    const fetched = permit?.fetchedUs;
    const valid = !recoverStart || (event && fetched !== undefined && event.startedUs >= fetched && this.start(job, event, now));
    if (!valid || !event || permit?.physical?.part !== event.part || permit.physical.startedUs !== event.startedUs) return;
    return permit;
  }

  private validFinish(event: ConversationFinish, now: number) {
    return event.finishedUs >= event.startedUs && event.finishedUs <= now && now - event.finishedUs <= 2_000_000;
  }

  // Only a terminal receipt consumes the permit after the durable speaker hold is released.
  private takePlayback(job: string, event: ConversationPlayback | undefined, now: number, recoverStart: boolean) {
    if (!this.owns(job)) return;
    const permit = this.verifyPlayback(job, event, now, recoverStart);
    this.permit = undefined;
    return permit;
  }

  stopped(job: string, event: ConversationInterruption | undefined, now: number, recoverStart = false) {
    const permit = this.takePlayback(job, event, now, recoverStart);
    if (!event || permit?.firstCaptureUs === undefined ||
        event.onsetUs < permit.firstCaptureUs || event.onsetUs > event.stoppedUs || event.stoppedUs < event.startedUs ||
        event.stoppedUs - event.onsetUs > 500_000 || event.stoppedUs > now ||
        now - event.stoppedUs > 2_000_000) return false;
    if (!this.begin(event.onsetUs, event.stoppedUs, job, permit.firstCaptureUs)) return false;
    // The first phrase belongs to the stop receipt. The tap can hear another
    // turn before the daemon has issued the resumed capture directive.
    this.tail = { job, grant: permit.grant, startedUs: event.stoppedUs, finishedUs: event.stoppedUs };
    return true;
  }

  // Confirmation can lag the last audible frame by up to the detector's lead-in.
  finished(job: string, event: ConversationFinish, now: number, recoverStart = false) {
    const permit = this.takePlayback(job, event, now, recoverStart);
    if (permit?.firstCaptureUs === undefined || permit.part !== event.part || !this.validFinish(event, now)) return false;
    this.tail = { job, grant: permit.grant, startedUs: permit.firstCaptureUs, finishedUs: event.finishedUs };
    return true;
  }

  automatic(grant: string, onsetUs: number, issuedUs: number, now: number) {
    if (onsetUs > now) return false;
    const tail = this.tail;
    // One overlap may predate silence. After silence the same tap remains valid
    // through grant issuance, including lead-in captured before the directive.
    if (tail?.grant === grant && onsetUs >= tail.startedUs && tail.finishedUs - onsetUs <= 500_000 &&
        onsetUs <= Math.max(issuedUs, tail.finishedUs + 500_000) && now - tail.finishedUs <= 2_000_000) {
      if (!this.begin(onsetUs, Math.max(onsetUs, tail.finishedUs), tail.job, tail.startedUs)) return false;
      tail.startedUs = tail.finishedUs;
      return true;
    }
    this.tail = undefined;
    return onsetUs >= issuedUs && this.begin(onsetUs);
  }

  begin(onsetUs: number, stoppedUs?: number, overlapJob?: string, startedUs?: number) {
    if (onsetUs <= this.throughUs || this.phrases.size >= 4) return false;
    this.throughUs = onsetUs;
    // A lost final must not block the speaker past maximum capture + silence + upload.
    const expiry = setTimeout(() => {
      this.take(onsetUs);
      this.expired();
    }, 365_000).unref();
    this.phrases.set(onsetUs, { onsetUs, lastCheckUs: 0, stoppedUs, overlapJob, startedUs, expiry });
    return true;
  }

  get open() { return this.phrases.size > 0; }

  check(onsetUs: number, lastVoiceUs: number) {
    const phrase = this.phrases.get(onsetUs);
    if (!phrase || lastVoiceUs <= phrase.lastCheckUs || lastVoiceUs < onsetUs) return;
    phrase.check?.abort();
    phrase.lastCheckUs = lastVoiceUs;
    phrase.check = new AbortController();
    return phrase.check.signal;
  }

  take(onsetUs: number) {
    const phrase = this.phrases.get(onsetUs);
    this.phrases.delete(onsetUs);
    clearTimeout(phrase?.expiry);
    phrase?.check?.abort();
    return phrase;
  }
}
