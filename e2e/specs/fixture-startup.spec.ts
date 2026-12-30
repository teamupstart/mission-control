import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test as base, waitForSeededFlagsBeforePress } from "../fixtures/test.ts";

// Observe before dashboard setup, so the measurement includes fixture navigation.
const test = base.extend<{ dashboardBoots: () => number }>({
  dashboardBoots: [async ({ page }, provide) => {
    let boots = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest() && new URL(request.url()).pathname === "/") boots++;
    });
    await provide(() => boots);
  }, { auto: true }],
});

test("dashboard preference preparation starts the application and its probes once", async ({ dashboard, dashboardBoots }) => {
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await expect(dashboard.getByRole("button", { name: "Condense the Line" })).toBeVisible();
  expect(dashboardBoots(), "a discarded app boot still spends daemon probe deadlines and host CPU").toBe(1);
});

test("the readiness wait in front of a press holds until the first snapshot has arrived", async ({ page, daemon }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/events", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(daemon.baseURL);
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();

  let finished = false;
  const ready = waitForDashboardReady(page).then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(finished, "the wait returned on a drawn bar with no snapshot").toBe(false);

  release();
  await ready;
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Dispatch an agent" })).toBeVisible();
});

test("the closed-stream wait in front of a press holds until the stored flags have arrived", async ({ page, daemon }) => {
  await page.goto(daemon.baseURL);
  const frame = await page.evaluate(() => new Promise<string>((resolve, reject) => {
    const source = new EventSource("/events");
    source.onmessage = (event) => { source.close(); resolve(event.data); };
    source.onerror = () => { source.close(); reject(new Error("Missing dashboard snapshot")); };
  }));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  // One frame and then closed, so the bar never reads as live.
  await page.route("**/events", async (route) => {
    await held;
    await route.fulfill({ contentType: "text/event-stream", body: `data: ${frame}\n\n` });
  });
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  // The fixture seed turns the title bar Inbox off; it is drawn until the frame says so.
  await expect(page.getByRole("button", { name: /^Inbox, / })).toBeVisible();

  let finished = false;
  const ready = waitForSeededFlagsBeforePress(page).then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(finished, "the wait returned on a bar that had not applied the stored flags").toBe(false);

  release();
  await ready;
  await page.getByRole("button", { name: /^Settings(?:$| -)/ }).click();
  await expect(page.getByRole("tab", { name: /Telemetry/ })).toBeVisible();
});

// The first snapshot is held until the bar is drawn and then past the suite's 20s expect timeout,
// as a loaded machine can deliver it. Nothing in a test body can watch fixture setup, so the hold
// records when it let go: a fixture that hands the page over on a drawn bar gets here first, and
// one whose wait carries the expect deadline fails in setup.
const LATE_SNAPSHOT_MS = 22_000;
const withHeldSnapshot = base.extend<{ snapshot: { released: boolean } }>({
  snapshot: [async ({ page }, provide) => {
    const snapshot = { released: false };
    await page.route("**/events", async (route) => {
      await page.getByRole("button", { name: "Dispatch", exact: true }).waitFor();
      await new Promise((resolve) => setTimeout(resolve, LATE_SNAPSHOT_MS));
      snapshot.released = true;
      await route.continue();
    });
    await provide(snapshot);
  }, { auto: true }],
});

withHeldSnapshot.describe("a late first snapshot", () => {
  // A seed of the spec's own, for which the fixture once handed over on a drawn bar.
  withHeldSnapshot.use({ daemonEnv: { MISSION_FEATURE_FLAGS_SEED: JSON.stringify({
    overrides: { copilot: false, voice: false, achievements: false, "inbox-title-bar": false },
  }) } });

  withHeldSnapshot("the dashboard fixture withholds the page until the first snapshot has settled the top bar", async ({ dashboard, snapshot }) => {
    expect(snapshot.released, "handed over while the first snapshot was still held").toBe(true);
    // This seed turns the title bar Inbox off; it is drawn until the snapshot says so.
    expect(await dashboard.getByRole("button", { name: /^Inbox, / }).count()).toBe(0);
    await dashboard.getByRole("button", { name: "Dispatch", exact: true }).click();
    await expect(dashboard.getByRole("dialog", { name: "Dispatch an agent" })).toBeVisible();
  });
});
