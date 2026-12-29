// The timeout changes the explanation, not the daemon's opportunity to become ready.
export const WINDOW_STARTUP_TIMEOUT_MS = 60_000;
export type StartupScreen = "starting" | "slow" | "error" | "live-duration-refused";

/** The daemon's own account of why it cannot start (`database-startup-failure.ts`). */
export interface StartupProblem { title: string; description: string }

interface WindowStartupPort {
  now(): number;
  show(screen: StartupScreen | StartupProblem, signal: AbortSignal): Promise<void>;
  /** Read while the daemon is not ready. `since` leaves out what an earlier run reported. */
  problem?(since: number): StartupProblem | null;
  ready(signal: AbortSignal): Promise<boolean>;
  load(signal: AbortSignal): Promise<void>;
  pause(signal: AbortSignal): Promise<void>;
  loaded(): void;
  log(error: unknown): void;
}

/** One initial navigation owner per window, including Retry and teardown. */
export class WindowStartup {
  private attempt: AbortController | null = null;
  private finished = false;
  private stopped = false;

  constructor(private readonly port: WindowStartupPort) {}

  async start(): Promise<void> {
    if (this.finished || this.stopped) return;
    this.attempt?.abort();
    const attempt = new AbortController();
    this.attempt = attempt;
    try {
      await this.run(attempt.signal);
    } catch (error) {
      if (!attempt.signal.aborted) this.port.log(error);
    }
  }

  stop(): void {
    this.stopped = true;
    this.attempt?.abort();
  }

  async fail(screen: "live-duration-refused"): Promise<void> {
    if (this.stopped) return;
    this.stop();
    const attempt = new AbortController();
    this.attempt = attempt;
    try {
      await this.show(screen, attempt.signal);
    } catch (error) {
      if (!attempt.signal.aborted) this.port.log(error);
    }
  }

  private async show(screen: StartupScreen | StartupProblem, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.port.show(screen, signal);
        return;
      } catch (error) {
        if (signal.aborted) return;
        this.port.log(error);
        await this.port.pause(signal);
      }
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    const began = this.port.now();
    let explained = false;
    let shown = null as StartupProblem | null;
    await this.show("starting", signal);
    while (!signal.aborted) {
      const ready = await this.port.ready(signal);
      if (signal.aborted) return;
      if (ready) {
        try {
          await this.port.load(signal);
        } catch (error) {
          if (signal.aborted) return;
          this.port.log(error);
          await this.show("error", signal);
          // The reason is no longer on screen, so the same one reported again must be drawn again.
          shown = null;
          explained = true;
          if (!signal.aborted) await this.port.pause(signal);
          continue;
        }
        if (signal.aborted) return;
        this.finished = true;
        this.port.loaded();
        return;
      }
      // The daemon retries on its own and withdraws its report once it gets past the problem, so
      // the page follows it both ways. Unchanged text is not redrawn: that would drop focus.
      const problem = this.port.problem?.(began) ?? null;
      if (problem?.title !== shown?.title || problem?.description !== shown?.description) {
        shown = problem;
        await this.show(problem ?? "starting", signal);
        explained = false;
      }
      if (!shown && !explained && this.port.now() - began >= WINDOW_STARTUP_TIMEOUT_MS) {
        await this.show("slow", signal);
        explained = true;
      }
      if (!signal.aborted) await this.port.pause(signal);
    }
  }
}
