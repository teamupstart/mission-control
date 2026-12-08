import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";
import { assertElectronGuiLaunchAllowed } from "../../test/helpers/electron-gui.ts";
import type { Session } from "../../src/shared/types.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { test, expect } from "../fixtures/test.ts";

test.use({ daemonEnv: { MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });
test.skip(process.platform !== "darwin" && !process.env.DISPLAY, "requires an Electron GUI");

function launchTimedDesktop(daemon: DaemonHandle, duration: string) {
  assertElectronGuiLaunchAllowed();
  const { MISSION_DEV_SERVER_URL: _dev, ...env } = daemon.desktopLaunchConfig().env;
  return electron.launch({
    args: [".", `--user-data-dir=${join(daemon.home, "electron-profile")}`],
    env: { ...env, MISSION_LIVE_DURATION: duration },
  });
}

test("the desktop quits after a timed drain lets the active turn finish", async ({ daemon, request }) => {
  const url = (path: string) => `${daemon.baseURL}${path}`;
  const installed = await request.post(url("/api/setup/install"), { data: { id: "pi-integration" } });
  expect(installed.ok(), await installed.text()).toBe(true);
  const runtime = await request.put(url("/api/harnesses/config"), { data: { sessionRuntime: { pi: "sdk" } } });
  expect(runtime.ok(), await runtime.text()).toBe(true);
  const flag = await request.put(url("/api/feature-flags"), {
    data: { kind: "flag", id: "live-duration", enabled: true },
  });
  expect(flag.ok(), await flag.text()).toBe(true);
  const layout = await request.put(url("/api/ui/config"), { data: { layout: "console" } });
  expect(layout.ok(), await layout.text()).toBe(true);
  await daemon.shutdown();

  const liveDurationSeconds = 45;
  const app = await launchTimedDesktop(daemon, `${liveDurationSeconds}s`);
  const child = app.process();
  const daemonLog = join(daemon.home, "daemon.log");
  try {
    // Admit the turn as soon as the daemon listens, independently of the renderer's first paint.
    await expect.poll(async () => {
      const health = await fetch(url("/api/health")).catch(() => null);
      return health?.ok ? (await health.json()).liveRun : undefined;
    }, { timeout: 60_000 }).toBe("live");
    const task = await request.post(url("/api/tasks"), { data: {
      repoRoot: daemon.repo, title: "Finish before quitting", intent: "PI_BLOCK", kind: "ship", agent: "pi", workflowId: null,
    } });
    expect(task.ok(), await task.text()).toBe(true);
    let active: Session | undefined;
    await expect.poll(async () => {
      const sessions = await request.get(url("/api/sessions"));
      expect(sessions.ok()).toBe(true);
      [active] = await sessions.json() as Session[];
      return active?.paneDialog?.requestId;
    }).toBeTruthy();
    const page = await app.firstWindow();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const answer = page.getByRole("textbox", { name: "Custom answer for Blocking extension question" });
    await expect(answer).toBeVisible();
    expect(active?.transcriptPath).toBeTruthy();
    await expect.poll(async () => {
      const health = await request.get(url("/api/health"));
      return (await health.json()).liveRun;
    }, { timeout: (liveDurationSeconds + 5) * 1000 }).toBe("draining");

    await expect(answer).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await page.screenshot({ path: test.info().outputPath("active-turn-during-desktop-drain.png") });
    }
    await answer.fill("Finish normally");
    await page.getByRole("button", { name: "Submit custom answer" }).click();

    await expect.poll(() => readFile(daemonLog, "utf8")).toContain("shutdown finished");
    const transcript = await readFile(active!.transcriptPath!, "utf8");
    expect(transcript).toContain("pi answered:");
    await expect.poll(() => child.exitCode, { message: "Electron must exit after the daemon finishes shutting down" }).toBe(0);
    await expect.poll(() => page.isClosed()).toBe(true);
  } finally {
    await test.info().attach("desktop-daemon.log", { path: daemonLog, contentType: "text/plain" }).catch(() => {});
    await app.close();
  }
});

test("the desktop reports a refused timed run and leaves its daemon stopped", async ({ daemon }) => {
  await daemon.shutdown();
  const app = await launchTimedDesktop(daemon, "45s");
  const daemonLog = join(daemon.home, "daemon.log");
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("heading", { name: "Timed live run could not start" })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("alert")).toContainText("MISSION_LIVE_DURATION");
    await expect(page.getByRole("alert")).toContainText("Timed live runs");
    await expect(page.getByRole("link", { name: "Retry now" })).toHaveCount(0);
    await expect.poll(() => readFile(daemonLog, "utf8")).toContain("mission-control-daemon stopped");
    const log = await readFile(daemonLog, "utf8");
    expect(log).toContain("Enable the Timed live runs preview");
    expect(log).not.toContain("restarting");
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await page.screenshot({ path: test.info().outputPath("desktop-timed-start-refused.png") });
    }
  } finally {
    await test.info().attach("desktop-daemon.log", { path: daemonLog, contentType: "text/plain" }).catch(() => {});
    await app.close();
  }
});
