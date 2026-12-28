// Bounded active-dictation wait credit and effective freshness/outcome expiry.
//
// One shared owner used by `VoiceSpeechManager`, `InboxAnnouncer`, `direct-answer-playback.ts`,
// and `ReplyManager` (`voice-replies.ts`) so queued spoken replies and their `outcome_deadline`
// timers do not expire at 2 minutes while waiting behind a 2-5 minute push-to-talk hold, yet
// remain strictly bounded by `dictationWaitMs()` and never stretch non-dictation waits.

export class DictationFreshness {
  private creditedMs = 0;
  private pausedSinceMs?: number;
  private maxCreditMs: number;
  private monotonicNow?: () => number;
  private readonly listeners = new Set<(creditedMs: number) => void>();

  constructor(maxCreditMs = 0, monotonicNow?: () => number) {
    this.maxCreditMs = Math.max(0, maxCreditMs);
    this.monotonicNow = monotonicNow;
  }

  /** Bind the monotonic clock used to project live active-dictation wait between sync edges. */
  attachClock(monotonicNow: () => number): void {
    this.monotonicNow = monotonicNow;
  }

  /** Total active-dictation time credited so far, strictly bounded by `maxCreditMs`. */
  creditMs(nowMs = this.monotonicNow?.()): number {
    if (this.pausedSinceMs === undefined || nowMs === undefined) return this.creditedMs;
    const elapsed = Math.max(0, nowMs - this.pausedSinceMs);
    return Math.min(this.maxCreditMs, this.creditedMs + elapsed);
  }

  /**
   * Synchronize active-dictation pause state at monotonic time `nowMs` under the current
   * `maxCreditMs` bound (`dictationWaitMs()`). Returns the updated total credited milliseconds.
   */
  sync(active: boolean, nowMs: number, maxCreditMs: number): number {
    this.maxCreditMs = Math.max(this.maxCreditMs, Math.max(0, maxCreditMs));
    const before = this.creditedMs;
    if (this.pausedSinceMs !== undefined) {
      const elapsed = Math.max(0, nowMs - this.pausedSinceMs);
      this.creditedMs = Math.min(this.maxCreditMs, this.creditedMs + elapsed);
      this.pausedSinceMs = active ? nowMs : undefined;
    } else if (active) {
      this.pausedSinceMs = nowMs;
    }
    if (this.creditedMs > before) {
      for (const listener of Array.from(this.listeners)) {
        try { listener(this.creditedMs); }
        catch (error) {
          // A consumer's deadline bookkeeping must not break playback; log content-free diagnostics only.
          console.warn("[voice] dictation freshness listener failed:", error instanceof Error ? error.name : "unknown");
        }
      }
    }
    return this.creditedMs;
  }

  /** Effective expiry timestamp (`baseDeadlineMs + bounded credit`). */
  effectiveDeadline(baseDeadlineMs: number, monotonicNowMs?: number): number {
    return baseDeadlineMs + this.creditMs(monotonicNowMs);
  }

  /** Whether `nowMs` is still before the effective expiry (`baseDeadlineMs + bounded credit`). */
  isFresh(nowMs: number, baseDeadlineMs: number, monotonicNowMs?: number): boolean {
    return nowMs < this.effectiveDeadline(baseDeadlineMs, monotonicNowMs);
  }

  /** Subscribe to monotonic increases in credited active-dictation wait time. */
  onCredit(listener: (creditedMs: number) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
