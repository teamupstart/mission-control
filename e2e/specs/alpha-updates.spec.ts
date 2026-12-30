import { binaryOffer, binaryStaged } from "../../test/helpers/binary-update.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { UpdateController, ALPHA_RECHECK_MS } from "../../src/main/updater.ts";
import { readUpdatePreferences, writeUpdatePreferences } from "../../src/main/update-preferences.ts";
import { binaryEnrollmentChoice } from "../../src/shared/binary-enrollment.ts";
import type { UpdateSnapshot } from "../../src/shared/update.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";

test("alpha opt-in persists and automatic and manual checks offer exact main commits through the install flow", async ({ dashboard, daemon }) => {
  const preferences = join(daemon.home, "update-preferences.json");
  let head = "b".repeat(40);
  let installedCommit = "a".repeat(40);
  let stagedCommit: string | null = null;
  let acceptedCommit: string | null = null;
  let now = Date.now();
  let mainQueries = 0;
  const controller = new UpdateController({
    launchPreflight: async () => {},
    packaged: true, arch: "arm64", currentVersion: () => "1.2.3", currentCommit: () => installedCommit,
    readSnoozes: () => ({}), writeSnoozes: () => {},
    readAlpha: () => readUpdatePreferences(preferences).alpha,
    writeAlpha: (alpha) => { writeUpdatePreferences(preferences, { alpha }); },
    installSnapshot: () => ({ receipt: { schema: 1, repo: "teamupstart/mission-control", sourceClone: daemon.home, appPath: join(daemon.home, "fixture.app"), installedVersion: "1.2.3", installedCommit, releaseTag: "v1.2.3", installedAt: "2026-09-14T00:00:00.000Z" }, problem: null }),
    latestRelease: async () => ({ binary: binaryOffer(), tagName: "v1.2.4", name: "1.2.4", body: "Stable release improvements.", publishedAt: "2026-09-14T00:00:00Z", isDraft: false, isPrerelease: false }),
    latestMainCommit: async () => { mainQueries++; return { sha: head, message: "New main improvements.", committedAt: "2026-09-14T00:00:00Z" }; },
    binaryForCommit: async commit => binaryOffer(commit, "alpha", "1.2.3"),
    stage: async (request) => {
      stagedCommit = request.targetTag;
      return binaryStaged(request, join(daemon.home, "staged.app"), "fixture");
    },
    stagedBundleIdentity: () => ({ version: "1.2.3", revision: "fixture", commit: stagedCommit }),
    handoff: async ({ targetTag }) => { acceptedCommit = targetTag; },
    requestQuit: () => {},
    helperSource: () => "", stateDirectory: () => daemon.home, readOutcome: () => null, clearOutcome: () => false,
    now: () => now, random: () => 0, log: () => {},
    dialogs: { available: async () => "defer", upToDate: async () => {}, preparing: async () => {}, ready: async () => "defer", applying: async () => {}, error: async () => {}, outcome: async () => {} },
  });
  await controller.start();
  await dashboard.exposeFunction("alphaUpdateCommand", async (command: string, alpha?: boolean) => {
    if (command === "alpha") controller.setAlpha(alpha!);
    if (command === "check") await controller.check(true);
    if (command === "apply") await controller.apply();
    if (command === "install") await controller.install();
    if (command === "defer") controller.defer();
    return controller.getSnapshot();
  });
  const home = "/Users/operator";
  const bundle = join(home, "Applications", "Agent Mission Control.app");
  const enrollment = binaryEnrollmentChoice({ bundle, home, managedPath: bundle });
  await dashboard.addInitScript((enrollment) => {
    let snapshot: UpdateSnapshot | null = null;
    const listeners = new Set<(value: UpdateSnapshot) => void>();
    const publish = (next: UpdateSnapshot) => { snapshot = next; for (const listener of listeners) listener(next); };
    Object.defineProperty(window, "pushAlphaSnapshot", { value: publish });
    const command = async (name: string, alpha?: boolean) => {
      const value = await (window as unknown as { alphaUpdateCommand(name: string, alpha?: boolean): Promise<UpdateSnapshot> }).alphaUpdateCommand(name, alpha);
      publish(value);
      return value;
    };
    Object.defineProperty(window, "missionDesktop", { value: {
      isDesktop: true, version: async () => "1.2.3", onOpenSettings: () => () => {},
      binaryInstallation: { getState: async () => enrollment },
      updates: {
        getState: async () => snapshot ?? command("state"), setAlpha: (alpha: boolean) => command("alpha", alpha),
        check: () => command("check"), apply: () => command("apply"), install: () => command("install"), defer: () => command("defer"),
        onState: (listener: (value: UpdateSnapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      },
    } });
  }, enrollment);
  const unsubscribe = controller.subscribe((snapshot) => {
    void dashboard.evaluate((value) => {
      (window as unknown as { pushAlphaSnapshot?(value: UpdateSnapshot): void }).pushAlphaSnapshot?.(value);
    }, snapshot).catch(() => {});
  });
  const capture = async (name: string, keepHover = false) => {
    if (process.env.MC_E2E_EVIDENCE !== "1") return;
    const dir = join(process.cwd(), "e2e/.artifacts/alpha-updates");
    await mkdir(dir, { recursive: true });
    if (!keepHover) await dashboard.mouse.move(1, 1);
    await dashboard.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
  };
  try {
    await dashboard.reload();
    await waitForDashboardReady(dashboard);
    await dashboard.getByRole("button", { name: "Settings" }).click();
    await dashboard.getByRole("tab", { name: "Setup" }).click();
    await expect(dashboard.getByRole("tabpanel", { name: "Setup" })).toContainText("This installation");
    const panel = dashboard.getByRole("region", { name: "Application updates" });
    const alpha = dashboard.getByRole("checkbox", { name: "Alpha updates" });
    const setup = dashboard.getByRole("navigation", { name: "Setup families" });
    await expect(alpha).not.toBeChecked();
    await expect(alpha).toBeEnabled();
    await expect(panel).toContainText(bundle);
    expect((await alpha.boundingBox())!.y).toBeLessThan((await setup.boundingBox())!.y);
    expect((await panel.boundingBox())!.y).toBeGreaterThan((await setup.boundingBox())!.y);
    await expect(panel.getByText(bundle, { exact: false })).toHaveCSS("font-size", "11.5px");
    await expect(panel).toContainText("Managed installation.");
    await expect(panel).not.toContainText("use the signed installer for recovery");
    await capture("default-off");
    await alpha.hover();
    await expect(dashboard.locator(".tooltip")).toContainText("Track unreleased main commits instead of stable releases.");
    await capture("alpha-tooltip", true);
    await panel.getByRole("button", { name: "Check for updates" }).hover();
    await expect(dashboard.locator(".tooltip")).toHaveText("Check for a newer stable release now.");
    await panel.getByRole("button", { name: "Check for updates" }).click();
    const banner = dashboard.getByRole("status", { name: "Mission Control update" });
    await expect(banner).toContainText("Mission Control 1.2.4 is available");
    expect(mainQueries).toBe(0);
    await alpha.click();
    await expect(alpha).toBeChecked();
    await expect(banner).toContainText("alpha bbbbbbb is available");
    await expect(banner).toContainText("Stable release v1.2.4 is also available");
    await panel.getByRole("button", { name: "Check for updates" }).hover();
    await expect(dashboard.locator(".tooltip")).toHaveText("Check for new main commits now.");
    await capture("alpha-check-tooltip", true);
    expect(readUpdatePreferences(preferences).alpha).toBe(true);
    await capture("alpha-offer");
    await dashboard.reload();
    await expect(dashboard.getByRole("checkbox", { name: "Alpha updates" })).toBeChecked();
    await banner.getByRole("button", { name: "Later" }).click();
    head = "c".repeat(40);
    now += ALPHA_RECHECK_MS;
    controller.onActivate();
    await expect(banner).toContainText("alpha ccccccc is available");
    await capture("next-main-commit");
    installedCommit = head;
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await expect(panel).toContainText("You are running the latest main commit.");
    head = "d".repeat(40);
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await expect(banner).toContainText("alpha ddddddd is available");
    await alpha.click();
    await expect(alpha).not.toBeChecked();
    await expect(banner).toContainText("Mission Control 1.2.4 is available");
    expect(readUpdatePreferences(preferences).alpha).toBe(false);
    await alpha.click();
    await expect(alpha).toBeChecked();
    await expect(banner).toContainText("alpha ddddddd is available");
    head = "e".repeat(40);
    await banner.getByRole("button", { name: "Update Now" }).click();
    await expect(banner).toContainText("alpha ddddddd is ready to install");
    expect(stagedCommit).toBe("d".repeat(40));
    await expect(alpha).toBeDisabled();
    await capture("ready-pinned-commit");
    await banner.getByRole("button", { name: "Restart and Install" }).click();
    await expect.poll(() => acceptedCommit).toBe("d".repeat(40));
    await expect(banner).toContainText("Installing Mission Control alpha ddddddd");
  } finally {
    unsubscribe();
    controller.stop();
  }
});

test("Setup keeps rejected alpha changes beside the checkbox and rejected update checks in the footer", async ({ dashboard }) => {
  await dashboard.addInitScript(() => {
    const snapshot: UpdateSnapshot = {
      phase: "idle", alpha: false, currentVersion: "1.2.3", lastCheckedAt: null, lastOutcome: null,
    };
    Object.defineProperty(window, "missionDesktop", { value: {
      isDesktop: true, version: async () => "1.2.3", onOpenSettings: () => () => {},
      updates: {
        getState: async () => snapshot,
        setAlpha: async () => { throw new Error("Could not save alpha preference"); },
        check: async () => { throw new Error("Could not start update check"); },
        onState: () => () => {},
      },
    } });
  });
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  await dashboard.getByRole("button", { name: "Settings" }).click();
  await dashboard.getByRole("tab", { name: "Setup" }).click();
  const tab = dashboard.getByRole("tabpanel", { name: "Setup" });
  const alpha = tab.getByRole("checkbox", { name: "Alpha updates" });
  const setup = tab.getByRole("navigation", { name: "Setup families" });
  const footer = tab.getByRole("region", { name: "Application updates" });

  await alpha.click();
  const alphaAlert = tab.getByRole("alert").filter({ hasText: "Could not save alpha preference" });
  await expect(alphaAlert).toBeVisible();
  await expect(alpha).not.toBeChecked();
  expect((await alphaAlert.boundingBox())!.y).toBeGreaterThan((await alpha.boundingBox())!.y);
  expect((await alphaAlert.boundingBox())!.y).toBeLessThan((await setup.boundingBox())!.y);
  await expect(footer.getByRole("alert")).toHaveCount(0);

  await footer.getByRole("button", { name: "Check for updates" }).click();
  await expect(footer.getByRole("alert")).toHaveText("Could not start update check");
  await expect(alphaAlert).toBeVisible();
});

test("the browser settings remain usable without a desktop update bridge", async ({ dashboard }) => {
  await dashboard.getByRole("button", { name: "Settings" }).click();
  await dashboard.getByRole("tab", { name: "Setup" }).click();
  await expect(dashboard.getByRole("tab", { name: "Setup" })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByRole("navigation", { name: "Setup families" })).toBeVisible();
  await expect(dashboard.getByRole("checkbox", { name: "Alpha updates" })).toHaveCount(0);
  await expect(dashboard.getByRole("region", { name: "Application updates" })).toHaveCount(0);
});
