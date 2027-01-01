/**
 * Whether a plugin's page still answers. Pure, so the times can be tested without waiting.
 *
 * It counts time the dashboard itself was running, one tick at a time. After the computer sleeps,
 * or while a browser slows a hidden tab's timers, a page that never had a chance to answer is not
 * called stuck.
 */

export const PLUGIN_READY_MS = 10_000;
export const PLUGIN_ANSWER_MS = 15_000;
/** How often an answering page is asked again. */
export const PLUGIN_PING_EVERY_MS = 2_000;
export const PLUGIN_TICK_MS = 500;
/** A page that has owed an answer this long when it is left behind is treated as stuck. */
export const PLUGIN_LEFT_STUCK_MS = 3_000;

/** `stopped` is said once, when the page is first late. */
export type HealthStep = "wait" | "ping" | "stopped";

export class FrameHealth {
  private ready = false;
  /** The ping still unanswered, or null. */
  private asked: number | null = null;
  private nextPing = 0;
  /** Counted time since the page loaded, last answered, or was last asked, whichever is current. */
  private elapsed = 0;
  private lastTick: number;
  private stopped = false;

  constructor(now: number) {
    this.lastTick = now;
  }

  onReady(): void {
    this.ready = true;
    this.stopped = false;
    this.elapsed = 0;
  }

  /** True when this answer came after the page was called stopped. */
  onPong(id: number): boolean {
    if (id !== this.asked) return false;
    const late = this.stopped;
    this.asked = null;
    this.stopped = false;
    this.elapsed = 0;
    return late;
  }

  /** It is not to be waited for any longer, whatever it answers. */
  fail(): void {
    this.stopped = true;
  }

  /** The ping to send after a tick that said `ping`. */
  get ping(): number | null {
    return this.asked;
  }

  tick(now: number): HealthStep {
    this.elapsed += Math.min(Math.max(0, now - this.lastTick), 2 * PLUGIN_TICK_MS);
    this.lastTick = now;
    if (this.stopped) return "wait";
    if (!this.ready || this.asked !== null) {
      if (this.elapsed < (this.ready ? PLUGIN_ANSWER_MS : PLUGIN_READY_MS)) return "wait";
      this.stopped = true;
      return "stopped";
    }
    if (this.elapsed < PLUGIN_PING_EVERY_MS) return "wait";
    this.asked = this.nextPing++;
    this.elapsed = 0;
    return "ping";
  }

  /** It owes an answer and has for a while, though perhaps not yet long enough to say so on screen. */
  get suspect(): boolean {
    return this.stopped || ((!this.ready || this.asked !== null) && this.elapsed >= PLUGIN_LEFT_STUCK_MS);
  }
}
