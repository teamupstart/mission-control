import type { Page } from "@playwright/test";
import { expect, test, waitForSeededFlags } from "../fixtures/test.ts";

/**
 * What is at stake: `GET /api/attention/snoozes` is answered 404 by the daemon while
 * `inbox-title-bar` is off. Until the stream's first message the dashboard resolves every flag from
 * its registry stage, where the flag is default-on, so a dashboard that read the snoozes at mount
 * asked a daemon that had it switched off and logged "Failed to load resource ... 404" on every
 * load. The read now waits for the daemon's flag snapshot, so an install that turned the flag off
 * never asks, and one that left it on asks once the snapshot says so.
 *
 * Both specs navigate with the bare `page`, not `dashboard`, so the listeners are in place before
 * the first request of the load.
 */

const SNOOZES = /\/api\/attention\/snoozes$/;

function watch(page: Page): { snoozeResponses: number[]; errors: string[] } {
  const watched = { snoozeResponses: [] as number[], errors: [] as string[] };
  page.on("response", (response) => {
    if (response.request().method() === "GET" && SNOOZES.test(new URL(response.url()).pathname)) {
      watched.snoozeResponses.push(response.status());
    }
  });
  page.on("console", (message) => { if (message.type() === "error") watched.errors.push(message.text()); });
  return watched;
}

test.describe("with inbox-title-bar stored off", () => {
  test("the dashboard never asks the daemon for snoozes and logs no 404", async ({ page, daemon }) => {
    const watched = watch(page);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
    // The Inbox mark leaving is the proof that the daemon's stored off has been applied. Before this
    // line the dashboard still resolves the flag as on.
    await waitForSeededFlags(page);
    // Nothing is left in flight that could still answer: the request would have been sent at mount.
    await page.waitForLoadState("networkidle");
    expect(watched.snoozeResponses).toEqual([]);
    expect(watched.errors).toEqual([]);
  });
});

test.describe("with inbox-title-bar on, as shipped", () => {
  test.use({ shippedFlagDefaults: true });

  test("the dashboard reads the snoozes once the flag snapshot is applied", async ({ page, daemon }) => {
    const watched = watch(page);
    const read = page.waitForResponse((response) =>
      response.request().method() === "GET" && SNOOZES.test(new URL(response.url()).pathname));
    await page.goto(`${daemon.baseURL}/#/fleet`);
    expect((await read).status()).toBe(200);
    await expect(page.getByRole("button", { name: /^Inbox, / })).toBeVisible();
    expect(watched.snoozeResponses.every((status) => status === 200)).toBe(true);
    expect(watched.errors).toEqual([]);
  });
});
