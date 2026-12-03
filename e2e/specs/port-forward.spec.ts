import { forward } from "../fixtures/port-forward.ts";
import { test, expect } from "../fixtures/test.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";

test("the development dashboard boots through its diagnostic entry", async ({ page, daemon }) => {
  const dev = await startDevDashboard(daemon);
  try {
    await page.goto(`${dev.origin}/#/fleet`);
    // The diagnostic bootstrap finishes navigation before Vite's cold module graph loads.
    // Use the same bounded development-startup budget as the StrictMode tour check.
    await expectDashboardReady(page, { timeout: 90_000 });
    await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  } finally {
    await page.goto("about:blank");
    dev.stop();
  }
});

// The reveal is a delayed CSS animation, so `animationstart` fires exactly when the hint paints.
function recordStartupHint() {
  addEventListener("animationstart", (event) => {
    if (event.animationName === "startup-pending-reveal") (window as { startupHintShown?: boolean }).startupHintShown = true;
  }, true);
}
const startupHintShown = () => (window as { startupHintShown?: boolean }).startupHintShown === true;

test("a blocked entry script leaves actionable HTML instead of an empty root", async ({ page, daemon }) => {
  await page.addInitScript(recordStartupHint);
  await page.route("**/assets/app-*.js", (route) => route.abort());
  await page.goto(daemon.baseURL);
  const heading = page.getByRole("heading", { name: "Loading Mission Control" });
  // Held back for two seconds so a start that is merely in progress shows nothing.
  expect(await heading.isVisible()).toBe(false);
  await expect(heading).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Console and Network");
  expect(await page.evaluate(startupHintShown)).toBe(true);
});

// When the hint painted and when the app replaced the placeholder, on the page's own clock.
function recordStartupTimeline() {
  const timeline = { hintAt: null as number | null, mountedAt: null as number | null };
  (window as { startupTimeline?: typeof timeline }).startupTimeline = timeline;
  addEventListener("animationstart", (event) => {
    if (event.animationName === "startup-pending-reveal") timeline.hintAt ??= performance.now();
  }, true);
  new MutationObserver((_records, observer) => {
    if (timeline.mountedAt !== null || !document.getElementById("root")) return;
    if (document.querySelector(".startup-pending")) return;
    timeline.mountedAt = performance.now();
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
}
const STARTUP_REVEAL_DELAY_MS = 2_000;

test("a healthy load never paints the troubleshooting hint", async ({ page, daemon }) => {
  await page.addInitScript(recordStartupTimeline);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  // Past the reveal delay: had the placeholder survived this long, the animation would have started.
  await page.waitForFunction((delay) => performance.now() > delay + 500, STARTUP_REVEAL_DELAY_MS);
  const { hintAt, mountedAt } = await page.evaluate(() =>
    (window as { startupTimeline?: { hintAt: number | null; mountedAt: number | null } }).startupTimeline!);
  expect(mountedAt).not.toBeNull();
  // The hint belongs to a start that is genuinely taking long. A loaded CI runner can take
  // longer than the delay to mount, and then the hint is right to show, but only until the
  // app replaces it. Mounted inside the delay, it must never have painted at all.
  if (mountedAt! < STARTUP_REVEAL_DELAY_MS) expect(hintAt).toBeNull();
  else if (hintAt !== null) expect(hintAt).toBeLessThanOrEqual(mountedAt!);
  await expect(page.getByRole("heading", { name: "Loading Mission Control" })).toHaveCount(0);
});

test("a slow but healthy start shows the hint only until the app replaces it", async ({ page, daemon }) => {
  await page.addInitScript(recordStartupTimeline);
  // Held past the reveal delay, the way a loaded machine can hold the bundle.
  await page.route("**/assets/app-*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, STARTUP_REVEAL_DELAY_MS + 1_000));
    await route.continue();
  });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  const { hintAt, mountedAt } = await page.evaluate(() =>
    (window as { startupTimeline?: { hintAt: number | null; mountedAt: number | null } }).startupTimeline!);
  expect(hintAt).not.toBeNull();
  expect(mountedAt).not.toBeNull();
  expect(hintAt!).toBeLessThanOrEqual(mountedAt!);
  await expect(page.getByRole("heading", { name: "Loading Mission Control" })).toHaveCount(0);
});

test("a failed application chunk displays a startup diagnostic", async ({ page, daemon }) => {
  await page.route("**/assets/main-*.js", (route) => route.abort());
  await page.goto(daemon.baseURL);
  await expect(page.getByRole("alert")).toContainText("dashboard JavaScript could not load or initialize");
});

test("an exception during module initialization displays a startup diagnostic", async ({ page, daemon }) => {
  await page.addInitScript(() => Object.defineProperty(window, "missionDesktop", {
    get() { throw new Error("fixture private initialization detail"); },
  }));
  await page.goto(daemon.baseURL);
  await expect(page.getByRole("alert")).toContainText("dashboard JavaScript could not load or initialize");
  await expect(page.getByRole("alert")).not.toContainText("fixture private");
});

test("an uncaught React effect error leaves recovery instructions", async ({ page, daemon }) => {
  await page.addInitScript(() => {
    const original = window.addEventListener;
    window.addEventListener = function (...args: Parameters<typeof original>) {
      if (args[0] === "keydown") throw new Error("fixture private effect detail");
      return original.apply(this, args);
    };
  });
  const reported = page.waitForRequest((request) => request.url().endsWith("/api/telemetry/ingress")
    && (request.postData() ?? "").includes("mission.renderer.error"));
  await page.goto(daemon.baseURL);
  await expect(page.getByRole("alert")).toContainText("unexpected rendering error");
  await expect(page.getByRole("alert")).not.toContainText("fixture private");
  expect((await reported).postData()).not.toContain("fixture private");
});

for (const host of ["localhost", "127.0.0.1"]) {
  test(`built dashboard and SSE use one forwarded port on ${host}`, async ({ page, daemon }) => {
    const tunnel = await forward(daemon.baseURL);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const origin = `http://${host}:${tunnel.port}`;
    try {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      const snapshot = new Promise<void>((resolve) => cdp.on("Network.eventSourceMessageReceived", (event) => {
        if (JSON.parse(event.data).type === "snapshot") resolve();
      }));
      const events = page.waitForResponse((response) => response.url() === `${origin}/events`);
      await page.goto(`${origin}/#/fleet`);
      await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
      expect((await events).status()).toBe(200);
      await snapshot;
      await cdp.detach();
      expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
      // A browser POST has the forwarded Origin, not the daemon's listening port.
      const status = await page.evaluate(async () => (await fetch("/api/ui/config", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ showToursOnStartup: false }),
      })).status);
      expect(status).toBe(200);
      expect(errors).toEqual([]);
    } finally {
      await page.goto("about:blank");
      await tunnel.stop();
    }
  });
}
