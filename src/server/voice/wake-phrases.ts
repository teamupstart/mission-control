import type { VoiceUtterance } from "@shared/voice-routing.ts";
import { ONSET_TRANSIT_MS } from "./host-clock.ts";

/** As many phrases as the live transcript remembers. A listener rarely has more than two unfinished. */
const MAX_PHRASES = 100;

/** A phrase with the wake word and no message yet, kept for the phrase that may follow a short breath. */
export interface KeptPhrase {
  /** Everything said so far, wake word included. A continuation is added to it. */
  utterance: VoiceUtterance;
  /** Where that speech began on the listener's clock: its first sample, and its first sound. */
  startUs: number;
  onsetUs: number;
  /** What followed the wake word: nothing, or an agent's name. */
  lead: string;
  /** The text field that holds those words, and the capture they were typed under. The rest replaces them there. */
  field?: TypedPhrase;
}

export interface TypedPhrase {
  windowId: string;
  target: string;
  capture: string;
}

interface Pause extends KeptPhrase {
  /** The capture it was heard in. A continuation comes from the same one. */
  grant: string | undefined;
  /** The onset of the last phrase in it. Only a later one continues it. */
  afterUs: number;
  /** The last onset that still continues it. */
  deadlineUs: number;
  /** Ends it as if nothing had followed. */
  finish: () => Promise<unknown>;
  /** Forgets it: its capture is over, so any words it left in a text field go. */
  discard: () => void;
  /** The phrase that started in time, until its words arrive. */
  next?: { phrase: string; onsetUs: number; ownWord?: true };
  timer?: unknown;
}

interface Ports {
  nowUs(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Whether the listener still records under this grant. */
  capturing(grant: string | undefined): boolean;
}

/** One message said in two breaths, on the first breath's clock. The second phrase names it. */
export function joinPhrases(first: KeptPhrase, next: VoiceUtterance, nextStartUs: number): VoiceUtterance {
  const laterMs = (nextStartUs - first.startUs) / 1000;
  return { ...next, capturedAt: first.utterance.capturedAt, text: `${first.utterance.text} ${next.text}`,
    words: [...first.utterance.words,
      ...next.words.map(word => ({ ...word, startMs: word.startMs + laterMs, endMs: word.endMs + laterMs }))] };
}

/**
 * Which unfinished phrases have had the wake word. Any other phrase is undecided. A phrase is named by
 * its listener, its capture grant without the timing suffix, and its speech start, so a countdown that
 * retimes the listener mid-phrase does not lose it. An open phrase stays open until it finishes: a
 * later decode can lose the word again, and a long phrase stops reporting its first words.
 *
 * It also keeps at most one finished phrase that had the word and no message yet. While a message counts
 * down the listener ends a phrase after half a second, so “Houston”, a breath, “Steve, check the build”
 * arrives as two. The phrase that starts before the operator's own End-of-speech delay is over continues it.
 */
export class WakePhrases {
  /** The words after the wake word, as last heard, by phrase. */
  private readonly phrases = new Map<string, string>();
  /** The onsets of phrases that have not finished. One can start before the phrase ahead of it is transcribed. */
  private readonly starts = new Map<string, number>();
  private pause?: Pause;
  /** The first breath of recent joined messages, by the second phrase's id: a refused post is retried whole. */
  private readonly joined = new Map<string, KeptPhrase>();
  /** The ids of kept phrases. Their retries do nothing. */
  private readonly keptIds = new Set<string>();

  constructor(private readonly ports: Ports) {}

  open(phrase: string, words: string): void {
    this.phrases.delete(phrase);
    this.phrases.set(phrase, words);
    if (this.phrases.size > MAX_PHRASES) this.phrases.delete(this.phrases.keys().next().value!);
  }

  /** The words after the wake word so far, or undefined while the phrase is undecided. */
  words(phrase: string): string | undefined {
    return this.phrases.get(phrase);
  }

  /** A phrase began. It is open at once when it continues the kept one. */
  start(phrase: string, onsetUs: number): void {
    this.starts.set(phrase, onsetUs);
    if (this.starts.size > MAX_PHRASES) this.starts.delete(this.starts.keys().next().value!);
    if (this.pause && !this.pause.next) this.settle(this.pause);
  }

  finish(phrase: string): void {
    this.phrases.delete(phrase);
    this.starts.delete(phrase);
    // It ended with no words, as a cough does. The kept phrase waits on for whatever time it has left.
    if (this.pause?.next?.phrase === phrase) {
      this.pause.next = undefined;
      this.settle(this.pause);
    }
  }

  /**
   * Keep a finished phrase until `deadlineUs`. False when nothing can follow it any more, so the caller
   * finishes it itself.
   */
  keep(kept: Omit<Pause, "next" | "timer">): boolean {
    this.drop();
    if (!this.ports.capturing(kept.grant)) return false;
    const pause: Pause = { ...kept };
    if (!this.follow(pause) && this.remainingMs(pause) <= 0) return false;
    this.pause = pause;
    this.keptIds.add(kept.utterance.id);
    if (this.keptIds.size > MAX_PHRASES) this.keptIds.delete(this.keptIds.values().next().value!);
    if (!pause.next) this.arm(pause);
    return true;
  }

  /** Whether this utterance was kept, so a retry of it is a duplicate. */
  wasKept(id: string): boolean {
    return this.keptIds.has(id);
  }

  /** The kept phrase that `phrase` continues, while it is being spoken. `ownWord`: it was heard to have the wake word itself. */
  continues(phrase: string, ownWord = false): KeptPhrase | undefined {
    const next = this.pause?.next;
    if (next?.phrase !== phrase) return;
    if (ownWord) next.ownWord = true;
    return next.ownWord ? undefined : this.pause;
  }

  /** The same for a form report, whose own detector can place the onset slightly apart. */
  continuesNear(grant: string | undefined, onsetUs: number, toleranceUs: number): KeptPhrase | undefined {
    const next = this.pause?.next;
    return next && !next.ownWord && this.pause!.grant === grant && Math.abs(next.onsetUs - onsetUs) < toleranceUs ? this.pause : undefined;
  }

  /** The words of a phrase arrived: give up the kept phrase it continues. A retry of the same post gets it again. */
  take(phrase: string, onsetUs: number, id: string): KeptPhrase | undefined {
    const again = this.joined.get(id);
    if (again) return again;
    // A listener that reports no speech start still continues the phrase.
    if (this.pause && !this.starts.has(phrase)) this.start(phrase, onsetUs);
    const pause = this.pause;
    if (pause?.next?.phrase !== phrase) return;
    this.drop();
    this.joined.set(id, pause);
    if (this.joined.size > MAX_PHRASES) this.joined.delete(this.joined.keys().next().value!);
    return pause;
  }

  /** The phrase had the wake word itself: end the kept one as if time had run out, and join nothing. */
  async standAlone(kept: KeptPhrase, id: string): Promise<void> {
    this.joined.delete(id);
    await (kept as Pause).finish();
  }

  /** Forget the kept phrase, with no trace, once its capture is over. One already continued waits for those words. */
  captureChanged(): void {
    if (this.pause && !this.pause.next && !this.ports.capturing(this.pause.grant)) this.discard(this.pause);
  }

  clear(): void {
    if (this.pause) this.discard(this.pause);
    this.phrases.clear();
    this.starts.clear();
    this.joined.clear();
  }

  private drop(): void {
    if (this.pause?.timer !== undefined) this.ports.clearTimer(this.pause.timer);
    this.pause = undefined;
  }

  private discard(pause: Pause): void {
    this.drop();
    pause.discard();
  }

  /** Bind the earliest unfinished phrase that started in time, and open it. */
  private follow(pause: Pause): boolean {
    let next: Pause["next"];
    for (const [phrase, onsetUs] of this.starts) {
      if (onsetUs > pause.afterUs && onsetUs <= pause.deadlineUs && (!next || onsetUs < next.onsetUs)) next = { phrase, onsetUs };
    }
    if (!next) return false;
    pause.next = next;
    if (pause.timer !== undefined) this.ports.clearTimer(pause.timer);
    pause.timer = undefined;
    if (!this.phrases.has(next.phrase)) this.open(next.phrase, "");
    return true;
  }

  private settle(pause: Pause): void {
    // Only speech from its own capture continues it.
    if (!this.ports.capturing(pause.grant)) return this.discard(pause);
    if (this.follow(pause)) return;
    // Speech that began too late ends the wait at once.
    const late = [...this.starts.values()].some(onsetUs => onsetUs > pause.deadlineUs);
    if (late || this.remainingMs(pause) <= 0) this.expire(pause);
    else this.arm(pause);
  }

  /** The start of speech takes a moment to be reported, as it does for a countdown. */
  private remainingMs(pause: Pause): number {
    return (pause.deadlineUs - this.ports.nowUs()) / 1000 + ONSET_TRANSIT_MS;
  }

  private arm(pause: Pause): void {
    if (pause.timer !== undefined) this.ports.clearTimer(pause.timer);
    pause.timer = this.ports.setTimer(() => { if (this.pause === pause && !pause.next) this.expire(pause); }, Math.ceil(this.remainingMs(pause)));
  }

  private expire(pause: Pause): void {
    if (!this.ports.capturing(pause.grant)) return this.discard(pause);
    this.drop();
    pause.finish().catch(error => { console.warn("[voice] could not finish a phrase kept after the wake word:", error instanceof Error ? error.name : "unknown"); });
  }
}
