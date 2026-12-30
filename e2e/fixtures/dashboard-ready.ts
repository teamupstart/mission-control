import { expect, type Page } from "@playwright/test";

/** A known Keep awake state is delivered by the initial SSE snapshot, after mount effects have
 * installed shortcuts and shell listeners. Waiting on it also avoids editing placeholder state. */
function readySignal(page: Page) {
  return page.getByRole("button", {
    name: /^Keep awake - (?!Mission Control is reconnecting|state unknown)/,
  });
}

/** Navigation completion is not application readiness: the bootstrap imports React asynchronously. */
export async function expectDashboardReady(page: Page, options?: { timeout: number }): Promise<void> {
  await expect(readySignal(page)).toBeVisible(options);
}

/**
 * The same readiness, for the wait in front of a press. A press has no deadline of its own, only
 * the test's, so the wait ahead of it has none either: a first snapshot that is merely late on a
 * loaded machine must not fail a test that would otherwise pass.
 */
export async function waitForDashboardReady(page: Page): Promise<void> {
  await readySignal(page).waitFor();
}
