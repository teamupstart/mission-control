// What `scripts/test-modv2-paint.ts` reads off a painted Claude Code screen, kept free of tmux and
// the `claude` CLI so `test/modv2-paint-screen.test.ts` can check it with canned screens.

/** The banner card's top border, which spans the AbovePrompt band and so gives its width. */
export function bannerTop(screen: string[]): string | undefined {
  return screen.find((line) => line.startsWith("╭") && line.includes("╮"));
}

/** The band's width, from the banner card Claude Code painted across it. */
export function bandWidth(screen: string[]): number {
  const top = bannerTop(screen);
  if (!top) throw new Error("no banner card was painted, so the band's width is unknown");
  // Box-drawing characters are one UTF-16 unit and one column each.
  return top.slice(0, top.indexOf("╮") + 1).length;
}

/**
 * A screen is ready to check once the banner (which `bandWidth` measures) and the row's last button
 * have both painted, and it is the same as the capture before it. Either can paint first while
 * Claude Code starts, so waiting on the row alone could hand back a screen with no banner yet.
 */
export function screenReady(screen: string, previous: string, lastButton: string): boolean {
  return screen === previous && screen.includes(lastButton) && bannerTop(screen.split("\n")) !== undefined;
}

/**
 * After a `/clear`: the banner painted again, neither the row's line nor its last button anywhere on
 * the screen, and the screen the same as the capture before it.
 */
export function rowCleared(screen: string, previous: string, lineText: string, lastButton: string): boolean {
  return screen === previous && !screen.includes(lineText) && !screen.includes(lastButton) && bannerTop(screen.split("\n")) !== undefined;
}

export interface WaitForPaint {
  capture: () => string;
  lastButton: string;
  deadlineMs: number;
  pause: () => Promise<unknown>;
  now?: () => number;
}

/** Captures until `screenReady`, or throws with the last screen once the deadline passes. */
export async function waitForPaint({ capture, lastButton, deadlineMs, pause, now = Date.now }: WaitForPaint): Promise<string[]> {
  const deadline = now() + deadlineMs;
  let last = "";
  while (now() < deadline) {
    await pause();
    const screen = capture();
    if (screenReady(screen, last, lastButton)) return screen.split("\n");
    last = screen;
  }
  const missing = bannerTop(last.split("\n")) === undefined ? "the banner" : "the row";
  throw new Error(`${missing} did not paint within ${deadlineMs / 1000} s. The screen was:\n${last}`);
}

export interface WaitForScreen {
  capture: () => string;
  ready: (screen: string, previous: string) => boolean;
  what: string;
  deadlineMs: number;
  pause: () => Promise<unknown>;
  now?: () => number;
}

/** Captures until `ready`, or throws naming `what` with the last screen once the deadline passes. */
export async function waitForScreen({ capture, ready, what, deadlineMs, pause, now = Date.now }: WaitForScreen): Promise<string[]> {
  const deadline = now() + deadlineMs;
  let last = "";
  while (now() < deadline) {
    await pause();
    const screen = capture();
    if (ready(screen, last)) return screen.split("\n");
    last = screen;
  }
  throw new Error(`${what} within ${deadlineMs / 1000} s. The screen was:\n${last}`);
}
