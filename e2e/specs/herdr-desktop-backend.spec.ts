import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";

test.skip(process.platform !== "darwin", "Herdr Desktop is supported on macOS only");

/**
 * Herdr Desktop against the fake `herdr-app` and `hc` core in `fake-herdr-desktop.cjs`. The
 * fixture starts the core inside the daemon's disposable home, so nothing here can reach a Herdr
 * Desktop installed on the machine running the suite.
 */
const TASK = "Exercise Herdr Desktop from Mission Control";
const ROW = "dependency-herdr-app";
const CLOSED_WINDOW = { MC_E2E_HERDR_DESKTOP: "1", MC_E2E_HERDR_DESKTOP_WINDOW: "closed" };

type Params = Record<string, unknown>;
type DesktopRecord =
  | { source: "app"; argv: string[]; code: number }
  | { source: "core"; method: string; params: Params };

async function previewOn(page: Page, daemon: DaemonHandle): Promise<void> {
  const put = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "herdr-desktop", enabled: true },
  });
  expect(put.ok()).toBe(true);
}

function records(daemon: DaemonHandle): DesktopRecord[] {
  try {
    return readFileSync(join(daemon.recordDir, "herdr-desktop.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as DesktopRecord];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Every `herdr-app do <command>` the daemon ran, with the JSON object it passed. */
function appDo(daemon: DaemonHandle, command: string): Array<{ params: Params; code: number }> {
  return records(daemon).flatMap((entry) =>
    entry.source === "app" && entry.argv[0] === "do" && entry.argv[1] === command
      ? [{ params: JSON.parse(entry.argv[2] ?? "{}") as Params, code: entry.code }]
      : []);
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/** Select the dispatched session and choose Herdr Desktop from its Terminal menu. */
async function chooseHerdrDesktop(page: Page, daemon: DaemonHandle) {
  await dispatch(page, daemon);
  const row = page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row")
    .filter({ hasText: TASK });
  // The first SDK turn moves the row from Working to Idle; clicking after that keeps it mounted.
  await expect(row).toHaveClass(/\btone-idle\b/);
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  const card = page.locator(".console-detail");
  await card.locator(".conv-launch").getByRole("button", { name: "Terminal", exact: true }).click();
  const menu = card.getByRole("menu", { name: "Open a shell in the worktree with" });
  await menu.getByRole("menuitem").filter({ hasText: "Herdr Desktop" }).click();
  return card;
}

test.describe("Herdr Desktop window closed, core running", () => {
  test.use({ daemonEnv: CLOSED_WINDOW });

  test("Setup opens the window and the row turns ready", async ({ dashboard: page, daemon }) => {
    await previewOn(page, daemon);
    await page.goto(`${daemon.baseURL}/#/settings/setup`);
    await openSetupFamily(page, "terminals");
    const row = setupRow(page, ROW);

    await expectRowStatus(page, ROW, "Needs setup");
    await expect(row).toContainText("Herdr Desktop is installed but not open.");
    expect(records(daemon).filter((entry) => entry.source === "app" && entry.argv.length === 0)).toEqual([]);

    const opened = page.waitForResponse((response) =>
      response.url().endsWith("/api/setup/service") && response.request().method() === "POST");
    await row.getByRole("button", { name: "Open Herdr Desktop" }).click();
    const response = await opened;
    expect(response.request().postDataJSON()).toEqual({ service: "herdr-app-open" });
    expect(await response.json()).toMatchObject({
      ok: true,
      service: "herdr-app-open",
      outcome: "started",
      detail: "Herdr Desktop is open, and herdr-core is answering.",
    });

    await expectRowStatus(page, ROW, "Ready");
    await expect(row).toContainText("herdr-core 0.1.23");
    await expect(row.getByRole("button", { name: "Open Herdr Desktop" })).toHaveCount(0);
    // A bare `herdr-app` is what opens the window, and the window then answers `ls`.
    expect(records(daemon).filter((entry) => entry.source === "app" && entry.argv.length === 0)).toHaveLength(1);
    expect(records(daemon).some((entry) => entry.source === "app" && entry.argv[0] === "ls" && entry.code === 0)).toBe(true);
  });

  test("a launch into the closed window says so and creates no space", async ({ dashboard: page, daemon }) => {
    await previewOn(page, daemon);
    const card = await chooseHerdrDesktop(page, daemon);

    await expect(card.locator(".launch-flash.is-error")).toHaveText(
      "Herdr Desktop is not open. Open it from Settings > Setup, then try again.",
    );
    await expect(card.locator(".launch-flash:not(.is-error)")).toHaveCount(0);

    // The launch is retried once under a fresh name, so assert that every attempt was refused
    // rather than a count, and that the core never saw a terminal or a close.
    const attempts = appDo(daemon, "space.new");
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.every((attempt) => attempt.code === 1)).toBe(true);
    expect(appDo(daemon, "space.close")).toEqual([]);
    expect(records(daemon).filter((entry) => entry.source === "core" && entry.method === "terminal.get")).toEqual([]);
  });
});

test.describe("Herdr Desktop window open", () => {
  test.use({ daemonEnv: { MC_E2E_HERDR_DESKTOP: "1" } });

  test("a shell launches as one space in the session's folder", async ({ dashboard: page, daemon }) => {
    await previewOn(page, daemon);
    const card = await chooseHerdrDesktop(page, daemon);

    await expect(card.locator(".launch-flash")).toHaveText("Opened in Herdr Desktop");
    await expect(card.locator(".launch-flash.is-error")).toHaveCount(0);

    // Dispatch may author in a managed worktree, so the folder is the session's own cwd.
    const sessions = await (await page.request.get(`${daemon.baseURL}/api/sessions`)).json() as Array<{
      runtime: string;
      cwd: string | null;
    }>;
    const source = sessions.find((session) => session.runtime === "sdk");
    expect(source?.cwd).toBeTruthy();

    const created = appDo(daemon, "space.new");
    expect(created).toHaveLength(1);
    expect(created[0]!.code).toBe(0);
    expect(created[0]!.params.folder).toBe(source!.cwd);
    expect(created[0]!.params.focus).toBe(true);
    expect(appDo(daemon, "space.close")).toEqual([]);

    // The launch counts as started only after the core reports the new terminal and its program.
    expect(records(daemon).some((entry) => entry.source === "core" && entry.method === "terminal.get")).toBe(true);
  });
});
