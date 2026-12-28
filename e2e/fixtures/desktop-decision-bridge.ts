import type { Page } from "@playwright/test";
import type { DaemonHandle } from "./daemon.ts";
import { withDaemonDb } from "./daemon-db.ts";

/**
 * Make a plain browser page look like the desktop app to the dashboard: the bridge exists, claims
 * its capability and arms every workflow-decision click it is asked to, recording each one. The
 * daemon behind it is whatever the fixture started, so a standalone fixture daemon reports that it
 * cannot confirm a click, as the background service does. Reloads the page so the dashboard sees
 * the bridge when it loads: it reads the capability once, at startup.
 *
 * `armOnlyDuringClick` makes the stub arm the way the real preload does (`src/preload/index.ts`,
 * `authorizeControlClick`): only while a trusted click is being dispatched, and refuse otherwise.
 * Without it the stub arms whatever asks, which is what lets a spoken send reach the daemon here
 * although it can never do so in the desktop app, where nothing is a click.
 */
export async function pretendToBeTheDesktopApp(page: Page, options: { armOnlyDuringClick?: boolean } = {}): Promise<void> {
  await page.addInitScript((strict: boolean) => {
    const armed: unknown[] = [];
    (window as unknown as { __armedDecisions: unknown[] }).__armedDecisions = armed;
    let click: MouseEvent | null = null;
    window.addEventListener("click", (event) => { click = event; }, true);
    Object.defineProperty(window, "missionDesktop", {
      configurable: true,
      value: {
        // The shell subscribes at startup and expects a way to stop listening.
        onOpenSettings: () => () => undefined,
        claimSessionControlAuthorization: () => "e2e-capability",
        authorizeWorkflowDecision: (_capability: string, input: unknown) => {
          const clickInProgress = (click as MouseEvent | null)?.isTrusted === true
            && (click as MouseEvent).eventPhase !== Event.NONE;
          if (strict && !clickInProgress) return false;
          armed.push(input);
          return true;
        },
      },
    });
  }, options.armOnlyDuringClick === true);
  await page.reload();
}

/** How many workflow-decision clicks the stub bridge has armed on this page. */
export const armedClicks = (page: Page) =>
  page.evaluate(() => (window as unknown as { __armedDecisions: unknown[] }).__armedDecisions.length);

/**
 * Whether the daemon stored this answer as a verified workflow decision. Read from its own database:
 * the review API never returns the flag, so asserting on the API's answer would pass whatever was stored.
 */
export function storedDecisionVerified(daemon: Pick<DaemonHandle, "home">, reviewId: string): boolean {
  const row = withDaemonDb(daemon, (db) =>
    db.prepare("SELECT workflow_decision_verified AS verified FROM reviews WHERE id = ?").get(reviewId)) as
    { verified: number } | undefined;
  if (!row) throw new Error(`no review ${reviewId} in the daemon's database`);
  return row.verified === 1;
}
